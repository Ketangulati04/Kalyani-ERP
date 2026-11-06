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
  const r = (await ctx.db.query('UPDATE item SET min_stock=$2, reorder_level=$3, reorder_qty=$4, version=version+1 WHERE id=$1 RETURNING *', [it.id, min, rl, rq])).rows[0];
  await audit(ctx, { action: 'item.levels', entityType: 'item', entityId: it.id, before: { msl: it.min_stock, reorder: it.reorder_level, qty: it.reorder_qty }, after: { msl: min, reorder: rl, qty: rq } });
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
    `SELECT i.id, i.code, i.name, i.kind, i.status, i.stock_unit AS unit, i.parent_id, i.colour_code, i.min_stock::float AS msl, i.reorder_level::float AS rl, i.reorder_qty::float AS rq, i.material_type_id,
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
      return { id: y.id as string, code: y.code as string, name: y.name as string, colour: y.colour_code as string | null, status, unit: y.unit as string, stock, hold, on_order: onOrder, msl: y.msl as number | null, reorder_level: y.rl as number | null, reorder_qty: y.rq as number | null,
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
