// Materials with colours, and stock levels.
// A base material (say "Picot elastic 8mm") can have colour variants ("Picot elastic 8mm, skin", "…, black"). Stock is held and
// bought per colour; the base adds its colours up. Every material, base or colour, can have:
//   MSL           minimum stock: never go below it (shown red),
//   reorder level buy when stock plus what is coming (on order, or received and on quality hold) falls to it (shown amber),
//   reorder qty   how much to buy then, rounded up to whole purchase packs.
import type { Ctx } from '../core/command.js';
import { govern, label, fieldsOf, type Meta } from '../core/governance.js';
import type { Db } from '../db/pool.js';
import { assertCan, can } from '../core/permissions.js';
import { audit } from '../core/audit.js';
import { badRequest, invalidState, notFound, staleVersion } from '../core/errors.js';
import { itemUnits, toPacks } from './master-data.js';
import { getColours } from './catalog.js';

const ANY = { anySite: true } as const;
type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

async function stockOf(db: Db, itemId: string) {
  return Number((await db.query(`SELECT COALESCE(sum(qty),0)::float AS q FROM stock_ledger WHERE item_id=$1 AND status IN ('ACCEPTED','HOLD')`, [itemId])).rows[0].q);
}
/** A base material has colour variants under it. */
export async function isBase(db: Db, itemId: string) { return !!(await db.query('SELECT 1 FROM item WHERE parent_id=$1 AND colour_code IS NOT NULL LIMIT 1', [itemId])).rowCount; }

/**
 * Give a material colour variants, one per colour from the Colours master. Each is a material of its own (code BASE-COLOUR,
 * name "Base, colour") with the base's type, unit, attributes, HSN, GST and conversions, and the base's approval.
 * A material that holds stock itself cannot become a base: its stock would have no colour.
 */
async function addColoursNow(ctx: Ctx, i: { itemId: string; colours: string[] }) {
  await assertCan(ctx.db, ctx.actor.id, 'item.create', ANY);
  const b = (await ctx.db.query('SELECT * FROM item WHERE id=$1 FOR UPDATE', [i.itemId])).rows[0];
  if (!b) throw notFound('Material');
  if (b.colour_code) throw badRequest(`${b.code} is itself a colour of another material. Add colours to its base`);
  if (b.kind === 'FG') throw badRequest('Finished goods get their colours on the Finished goods screen');
  if (!['active', 'draft'].includes(b.status)) throw invalidState(`${b.code} is ${b.status}`);
  if (await stockOf(ctx.db, b.id) > 0) throw invalidState(`${b.code} holds stock itself. Use it up or adjust it out before splitting it into colours`);
  const codes = [...new Set((i.colours ?? []).map((c) => c.trim().toUpperCase()).filter(Boolean))];
  if (!codes.length) throw badRequest('Pick at least one colour');
  const known = new Map((await getColours(ctx.db, codes)).map((c) => [c.code, c]));
  const made: string[] = [];
  for (const c of codes) {
    const col = known.get(c);
    if (!col) throw badRequest(`Colour ${c} is not in the Colours master`);
    if (col.status !== 'active') throw badRequest(`Colour ${c} (${col.name}) is switched off`);
    if ((await ctx.db.query('SELECT 1 FROM item WHERE parent_id=$1 AND colour_code=$2', [b.id, c])).rowCount) continue;
    const code = `${b.code}-${c}`;
    if ((await ctx.db.query('SELECT 1 FROM item WHERE code=$1', [code])).rowCount) throw badRequest(`The code ${code} is already used`);
    await ctx.db.query(
      `INSERT INTO item(code,name,kind,stock_unit,tracking,status,parent_id,colour_code,attributes,material_type_id,description,hsn_code,gst_rate,created_by,approved_by,purchase_factor,purchase_factor_src,alt_factor,purchase_pack)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)`,
      [code, `${b.name}, ${col.name.toLowerCase()}`, b.kind, b.stock_unit, b.tracking, b.status, b.id, c, JSON.stringify({ ...(b.attributes ?? {}), colour: col.name }), b.material_type_id,
       b.description, b.hsn_code, b.gst_rate, ctx.actor.id, b.approved_by, b.purchase_factor, b.purchase_factor_src, b.alt_factor, b.purchase_pack]);
    made.push(code);
  }
  await audit(ctx, { action: 'item.colours', entityType: 'item', entityId: b.id, after: { made } });
  return { made };
}

/** Put a material you already have under a base as one of its colours (to group materials that were set up colour by colour). */
async function attachColourNow(ctx: Ctx, i: { itemId: string; baseId: string; colour: string }) {
  await assertCan(ctx.db, ctx.actor.id, 'item.edit', ANY);
  const it = (await ctx.db.query('SELECT * FROM item WHERE id=$1 FOR UPDATE', [i.itemId])).rows[0];
  const b = (await ctx.db.query('SELECT * FROM item WHERE id=$1 FOR UPDATE', [i.baseId])).rows[0];
  if (!it || !b) throw notFound('Material');
  if (it.id === b.id) throw badRequest('A material cannot be a colour of itself');
  if (it.colour_code) throw badRequest(`${it.code} is already a colour of another material`);
  if (await isBase(ctx.db, it.id)) throw badRequest(`${it.code} has colours of its own`);
  if (b.colour_code) throw badRequest(`${b.code} is a colour, not a base material`);
  if (it.material_type_id !== b.material_type_id || it.stock_unit !== b.stock_unit) throw badRequest(`${it.code} and ${b.code} must be the same type and unit`);
  if (await stockOf(ctx.db, b.id) > 0) throw invalidState(`${b.code} holds stock itself, so it cannot become a base`);
  const c = (i.colour ?? '').trim().toUpperCase();
  const col = (await getColours(ctx.db, [c]))[0]; if (!col) throw badRequest(`Colour ${c || '(empty)'} is not in the Colours master`);
  if ((await ctx.db.query('SELECT code FROM item WHERE parent_id=$1 AND colour_code=$2', [b.id, c])).rowCount) throw badRequest(`${b.code} already has a ${col.name} colour`);
  const r = (await ctx.db.query(`UPDATE item SET parent_id=$2, colour_code=$3, attributes = attributes || jsonb_build_object('colour', $4::text), version=version+1 WHERE id=$1 RETURNING *`, [it.id, b.id, c, col.name])).rows[0];
  await audit(ctx, { action: 'item.attach_colour', entityType: 'item', entityId: it.id, after: { base: b.code, colour: c } });
  return r;
}

const LEVEL = /^\d{1,12}(\.\d{1,4})?$/;
/** Set MSL, reorder level and reorder quantity of a material (base or colour). Blank clears one. */
async function setStockLevelsNow(ctx: Ctx, i: { itemId: string; expectedVersion: number; minStock?: string | null; reorderLevel?: string | null; reorderQty?: string | null }) {
  await assertCan(ctx.db, ctx.actor.id, 'item.edit', ANY);
  const it = (await ctx.db.query('SELECT * FROM item WHERE id=$1 FOR UPDATE', [i.itemId])).rows[0];
  if (!it) throw notFound('Material');
  if (it.version !== i.expectedVersion) throw staleVersion(i.expectedVersion, it.version);
  const v = (x: string | null | undefined, cur: unknown, what: string, pos = false) => {
    if (x === undefined) return cur == null ? null : String(cur);
    const s = (x ?? '').trim(); if (!s) return null;
    if (!LEVEL.test(s) || (pos && Number(s) <= 0)) throw badRequest(`${what}: ${pos ? 'above zero' : 'zero or more'}, up to 4 decimals`);
    return s;
  };
  const min = v(i.minStock, it.min_stock, 'MSL'), rl = v(i.reorderLevel, it.reorder_level, 'Reorder level'), rq = v(i.reorderQty, it.reorder_qty, 'Reorder quantity', true);
  if (min != null && rl != null && Number(rl) < Number(min)) throw badRequest(`The reorder level (${rl}) is below the MSL (${min}). Reorder before stock reaches the minimum`);
  const changed = (min == null ? null : Number(min)) !== (it.min_stock == null ? null : Number(it.min_stock));
  const r = (await ctx.db.query(`UPDATE item SET min_stock=$2, reorder_level=$3, reorder_qty=$4, version=version+1${changed ? ', msl_prev=min_stock, msl_revised_on=CURRENT_DATE' : ''} WHERE id=$1 RETURNING *`, [it.id, min, rl, rq])).rows[0];
  await audit(ctx, { action: 'item.levels', entityType: 'item', entityId: it.id, before: { msl: it.min_stock, reorder: it.reorder_level, qty: it.reorder_qty }, after: { msl: min, reorder: rl, qty: rq } });
  // a colour's MSL changed: the material's MSL is all its colours added up (its reorder level is lifted if it would fall below)
  if (changed && it.colour_code && it.parent_id) {
    const p = (await ctx.db.query(`SELECT b.id, b.min_stock, b.reorder_level::float AS rl, (SELECT sum(c.min_stock) FROM item c WHERE c.parent_id=b.id AND c.colour_code IS NOT NULL)::float AS total
       FROM item b WHERE b.id=$1 FOR UPDATE`, [it.parent_id])).rows[0];
    if (p && (p.total ?? null) !== (p.min_stock == null ? null : Number(p.min_stock))) {
      await ctx.db.query(`UPDATE item SET msl_prev=min_stock, msl_revised_on=CURRENT_DATE, min_stock=$2, reorder_level=CASE WHEN reorder_level IS NOT NULL AND $2::numeric > reorder_level THEN $2::numeric ELSE reorder_level END, version=version+1 WHERE id=$1`, [p.id, p.total]);
      await audit(ctx, { action: 'item.levels', entityType: 'item', entityId: p.id, before: { msl: p.min_stock }, after: { msl: p.total }, reason: 'Colours added up' });
    }
  }
  return r;
}

/** How much to buy: the reorder quantity, or else enough to get back above the reorder level (or MSL), in whole packs. */
function suggest(y: Row, stock: number, onOrder: number, step: number | null) {
  if (y.rq) return +toPacks(y.rq, step).toFixed(4);
  const target = y.rl ?? y.msl; if (target == null) return null;
  const q = toPacks(Math.max(target - stock - onOrder, 0), step);
  return +(q > 0 ? q : (step ?? 0)).toFixed(4) || null;
}
export type LevelStatus = 'below_msl' | 'reorder' | 'ok' | 'unset';
export const statusOf = (stock: number, onOrder: number, msl: number | null, rl: number | null): LevelStatus =>
  msl != null && stock < msl ? 'below_msl' : rl != null && stock + onOrder <= rl ? 'reorder' : msl == null && rl == null ? 'unset' : 'ok';

/**
 * Stock against levels for every material: colours on their own, and each base with its colours added up.
 * on order = still to come on approved or released purchase orders. Suggested buy = reorder qty in whole packs.
 */
export async function stockLevels(db: Db, userId: string) {
  if (!(await can(db, userId, 'item.view', ANY))) return null;
  const items = (await db.query(
    `SELECT i.id, i.code, i.name, i.kind, i.status, i.stock_unit AS unit, i.parent_id, i.colour_code, i.min_stock::float AS msl, i.reorder_level::float AS rl, i.reorder_qty::float AS rq, i.material_type_id, i.msl_prev::float AS msl_prev, i.msl_revised_on::text AS msl_revised_on,
            COALESCE((SELECT sum(qty) FROM stock_ledger s WHERE s.item_id=i.id AND s.status='ACCEPTED'),0)::float AS stock,
            COALESCE((SELECT sum(qty) FROM stock_ledger s WHERE s.item_id=i.id AND s.status='HOLD'),0)::float AS hold,
            COALESCE((SELECT sum(l.qty - l.received_qty) FROM po_line l JOIN purchase_order p ON p.id=l.po_id WHERE l.item_id=i.id AND p.status IN ('approved','released','acknowledged','partial_receipt')),0)::float AS on_order
       FROM item i WHERE i.kind <> 'FG' ORDER BY i.code`)).rows as Row[];
  const units = await itemUnits(db, items.map((x) => x.id));
  const kids = new Map<string, Row[]>(); for (const x of items) if (x.colour_code && x.parent_id) kids.set(x.parent_id, [...(kids.get(x.parent_id) ?? []), x]);
  return items.filter((x) => !x.colour_code).map((x) => {
    const cs = kids.get(x.id) ?? [];
    // stock = usable (passed quality); coming = on order + received and still on quality hold
    const row = (y: Row, stock: number, hold: number, onOrder: number) => {
      const status = statusOf(stock, onOrder + hold, y.msl, y.rl);
      const step = units.get(y.id)?.step ?? null;
      return { id: y.id as string, code: y.code as string, name: y.name as string, colour: y.colour_code as string | null, status, unit: y.unit as string, stock, hold, on_order: onOrder, msl: y.msl as number | null, reorder_level: y.rl as number | null, reorder_qty: y.rq as number | null, msl_prev: y.msl_prev as number | null, msl_revised_on: y.msl_revised_on as string | null, version: 0,
        buy: status === 'below_msl' || status === 'reorder' ? suggest(y, stock, onOrder + hold, step) : null };
    };
    const colours = cs.map((c) => row(c, c.stock, c.hold, c.on_order));
    const total = row(x, x.stock + cs.reduce((a, c) => a + c.stock, 0), x.hold + cs.reduce((a, c) => a + c.hold, 0), x.on_order + cs.reduce((a, c) => a + c.on_order, 0));
    return { ...total, kind: x.kind as string, type_id: x.material_type_id as string | null, item_status: x.status as string, base: cs.length > 0, colours };
  });
}

// ── owner approval: these master commands wait for the owner (see core/governance.ts) ──
export const addColours = govern('item.colours', addColoursNow, async (ctx: Ctx, i: { itemId: string; colours: string[] }): Promise<Meta> => ({ entityType: 'item', entityId: i.itemId, summary: `Split ${await label(ctx.db, 'item', i.itemId)} into colours ${i.colours.join(', ')}` }));
export const attachColour = govern('item.attach_colour', attachColourNow, async (ctx: Ctx, i: { itemId: string; baseId: string; colour: string }): Promise<Meta> => ({ entityType: 'item', entityId: i.itemId, summary: `Make ${await label(ctx.db, 'item', i.itemId)} the ${i.colour} colour of ${await label(ctx.db, 'item', i.baseId)}` }));
export const setStockLevels = govern('item.levels', setStockLevelsNow, async (ctx: Ctx, i: { itemId: string; expectedVersion: number; minStock?: string | null; reorderLevel?: string | null; reorderQty?: string | null }): Promise<Meta> => ({ entityType: 'item', entityId: i.itemId, summary: `Stock levels of ${await label(ctx.db, 'item', i.itemId)}: MSL ${i.minStock || '–'}, reorder at ${i.reorderLevel || '–'}, qty ${i.reorderQty || '–'}`, when: (await ctx.db.query('SELECT status FROM item WHERE id=$1', [i.itemId])).rows[0]?.status !== 'draft' }));

// ── MSL for a whole material type, and for finished goods ──
const sumSql = (where: string) => `COALESCE((SELECT sum(s.qty) FROM stock_ledger s JOIN item x ON x.id=s.item_id WHERE ${where} AND s.status='ACCEPTED'),0)::float AS stock,
  COALESCE((SELECT sum(s.qty) FROM stock_ledger s JOIN item x ON x.id=s.item_id WHERE ${where} AND s.status='HOLD'),0)::float AS hold,
  COALESCE((SELECT sum(l.qty - l.received_qty) FROM po_line l JOIN purchase_order p ON p.id=l.po_id JOIN item x ON x.id=l.item_id WHERE ${where} AND p.status IN ('approved','released','acknowledged','partial_receipt')),0)::float AS on_order`;
const levelRow = (y: Row) => {
  const status = statusOf(y.stock, y.on_order + y.hold, y.msl, y.rl);
  return { ...y, status, buy: status === 'below_msl' || status === 'reorder' ? suggest(y, y.stock, y.on_order + y.hold, null) : null };
};

/** Each material type: all its materials and their colours added up, against the type's own MSL and reorder level. */
export async function typeLevels(db: Db, userId: string) {
  if (!(await can(db, userId, 'item.view', ANY))) return null;
  const rows = (await db.query(`SELECT t.id, t.code, t.name, t.kind, t.default_unit AS unit, t.min_stock::float AS msl, t.reorder_level::float AS rl, t.reorder_qty::float AS rq,
      (SELECT count(*) FROM item i WHERE i.material_type_id=t.id AND i.colour_code IS NULL)::int AS n_materials, (SELECT count(*) FROM item i WHERE i.material_type_id=t.id AND i.colour_code IS NOT NULL)::int AS n_colours,
      ${sumSql('x.material_type_id=t.id')}
    FROM material_type t WHERE t.kind <> 'FG' AND t.status='active' ORDER BY t.kind, t.name`)).rows as Row[];
  return rows.map(levelRow);
}
async function setTypeLevelsNow(ctx: Ctx, i: { typeId: string; minStock?: string | null; reorderLevel?: string | null; reorderQty?: string | null }) {
  await assertCan(ctx.db, ctx.actor.id, 'mtype.manage', ANY);
  const t = (await ctx.db.query('SELECT * FROM material_type WHERE id=$1 FOR UPDATE', [i.typeId])).rows[0]; if (!t) throw notFound('Material type');
  const v = (x: string | null | undefined, what: string, pos = false) => { const s = (x ?? '').trim(); if (!s) return null; if (!LEVEL.test(s) || (pos && Number(s) <= 0)) throw badRequest(`${what}: ${pos ? 'above zero' : 'zero or more'}, up to 4 decimals`); return s; };
  const min = v(i.minStock, 'MSL'), rl = v(i.reorderLevel, 'Reorder level'), rq = v(i.reorderQty, 'Reorder quantity', true);
  if (min != null && rl != null && Number(rl) < Number(min)) throw badRequest(`The reorder level (${rl}) is below the MSL (${min})`);
  const r = (await ctx.db.query('UPDATE material_type SET min_stock=$2, reorder_level=$3, reorder_qty=$4 WHERE id=$1 RETURNING *', [t.id, min, rl, rq])).rows[0];
  await audit(ctx, { action: 'mtype.levels', entityType: 'material_type', entityId: t.id, before: { msl: t.min_stock, reorder: t.reorder_level, qty: t.reorder_qty }, after: { msl: min, reorder: rl, qty: rq } });
  return r;
}
export const setTypeLevels = govern('mtype.levels', setTypeLevelsNow, async (ctx: Ctx, i: { typeId: string; minStock?: string | null; reorderLevel?: string | null; reorderQty?: string | null }): Promise<Meta> =>
  ({ entityType: 'material_type', entityId: i.typeId, summary: `Stock levels of type ${await label(ctx.db, 'material_type', i.typeId)}: MSL ${i.minStock || '–'}, reorder at ${i.reorderLevel || '–'}, qty ${i.reorderQty || '–'}` }));

/** Finished goods: every SKU of every article with its own MSL, and each article's SKUs added up. "Coming" = still to finish on open production orders. */
/**
 * The two seasons of the year: April–September and October–March. For each, the last one that has ended, as [from, to) dates,
 * and which one is coming (the one today falls in, judged by last year's figures).
 */
export function seasons(today: string) {
  const y = Number(today.slice(0, 4)), m = Number(today.slice(5, 7));
  const summerY = m >= 10 ? y : y - 1;                    // Apr–Sep that has ended
  const winterY = m >= 4 ? y - 1 : y - 2;                 // Oct (winterY) – Mar (winterY+1) that has ended
  return {
    summer: { from: `${summerY}-04-01`, to: `${summerY}-10-01`, label: `Apr–Sep ${summerY}` },
    winter: { from: `${winterY}-10-01`, to: `${winterY + 1}-04-01`, label: `Oct ${winterY} – Mar ${winterY + 1}` },
    coming: (m >= 4 && m <= 9 ? 'summer' : 'winter') as 'summer' | 'winter',
  };
}

export async function fgLevels(db: Db, userId: string) {
  if (!(await can(db, userId, 'item.view', ANY))) return null;
  const today = (await db.query('SELECT CURRENT_DATE::text AS d')).rows[0].d as string;
  const se = seasons(today);
  const lead = Number((await db.query('SELECT lead_days FROM plan_setting')).rows[0]?.lead_days ?? 21);
  const ord = (a: string, b: string) => `COALESCE((SELECT sum(sl.qty) FROM so_line sl JOIN sales_order so ON so.id=sl.so_id WHERE sl.item_id=i.id AND so.status <> 'cancelled' AND so.created_at >= ${a}::date AND so.created_at < ${b}::date),0)::float`;
  const sold = (a: string, b: string) => `COALESCE((SELECT sum(dl.qty) FROM dispatch_line dl JOIN dispatch dp ON dp.id=dl.dispatch_id JOIN so_line sl ON sl.id=dl.so_line_id WHERE sl.item_id=i.id AND dp.dispatched_at >= ${a}::date AND dp.dispatched_at < ${b}::date),0)::float`;
  const rows = (await db.query(`SELECT ${ord('$1', '$2')} AS ord_s, ${sold('$1', '$2')} AS sale_s, ${ord('$3', '$4')} AS ord_w, ${sold('$3', '$4')} AS sale_w, i.msl_prev::float AS msl_prev, i.msl_revised_on::text AS msl_revised_on, i.id, i.code, i.name, i.stock_unit AS unit, i.version, i.status AS item_status, i.min_stock::float AS msl, i.reorder_level::float AS rl, i.reorder_qty::float AS rq,
      s.id AS style_id, s.code AS style_code, s.name AS style_name, k.size, k.colour_code AS colour, k.cup, COALESCE(co.name, k.colour_code) AS colour_name,
      s.brand_id, s.category_id, b.name AS brand, pc.name AS category, s.sizes AS style_sizes, s.cups AS style_cups,
      -- sold: dispatched in the last 6 months; pending: ordered by customers and not yet dispatched
      COALESCE((SELECT sum(dl.qty) FROM dispatch_line dl JOIN dispatch dp ON dp.id=dl.dispatch_id JOIN so_line sl ON sl.id=dl.so_line_id WHERE sl.item_id=i.id AND dp.dispatched_at >= now() - interval '6 months'),0)::float AS sold6,
      COALESCE((SELECT sum(sl.qty - sl.dispatched_qty) FROM so_line sl JOIN sales_order so ON so.id=sl.so_id WHERE sl.item_id=i.id AND so.status IN ('approval_pending','confirmed','part_dispatched')),0)::float AS pending,
      COALESCE((SELECT sum(qty) FROM stock_ledger l WHERE l.item_id=i.id AND l.status='ACCEPTED'),0)::float AS stock,
      COALESCE((SELECT sum(qty) FROM stock_ledger l WHERE l.item_id=i.id AND l.status='HOLD'),0)::float AS hold, 0::float AS on_order
    FROM sku k JOIN item i ON i.id=k.item_id JOIN product_style s ON s.id=k.style_id LEFT JOIN brand b ON b.id=s.brand_id LEFT JOIN product_category pc ON pc.id=s.category_id
    LEFT JOIN colour co ON co.code=k.colour_code ORDER BY s.code, k.colour_code, k.cup, k.size`, [se.summer.from, se.summer.to, se.winter.from, se.winter.to])).rows as Row[];
  // suggested MSL: what sells in the time it takes to make more (the plan's lead time), at last year's pace for the season coming up
  for (const r of rows) {
    const coming = se.coming === 'summer' ? r.sale_s : r.sale_w, other = se.coming === 'summer' ? r.sale_w : r.sale_s;
    const perMonth = (coming || other) / 6;
    r.suggested = perMonth > 0 ? Math.ceil(perMonth * lead / 30) : null;
  }
  const styles = new Map<string, Row[]>(); for (const r of rows) styles.set(r.style_id, [...(styles.get(r.style_id) ?? []), levelRow(r)]);
  return [...styles.values()].map((skus) => {
    const add = (k: string) => skus.reduce((a, x) => a + (x[k] ?? 0), 0);
    const has = (k: string) => skus.some((x) => x[k] != null);
    const total = levelRow({ stock: add('stock'), hold: add('hold'), on_order: 0, msl: has('msl') ? add('msl') : null, rl: has('rl') ? add('rl') : null, rq: has('rq') ? add('rq') : null });
    const f = skus[0]; const uniq = (k: string) => [...new Set(skus.map((x) => x[k]).filter((x) => x !== '' && x != null))];
    return { style_id: f.style_id, code: f.style_code, name: f.style_name, unit: f.unit, brand_id: f.brand_id, category_id: f.category_id, brand: f.brand, category: f.category,
      colours: uniq('colour_name'), cups: uniq('cup'), sizes: (f.style_sizes as string[] | null)?.length ? f.style_sizes : uniq('size'),
      avg_sale: Math.round(add('sold6') / 6), pending: add('pending'), ...total, skus };
  }).map((a) => Object.assign(a, { seasons: se, lead }));
}
