// Combo packs. Garments are made colour by colour, but some are sold as a combo of several colours of one article
// (for example a 3-pack of briefs: 1 black + 1 white + 1 navy). A combo is an article of its own (code, name, rate, MRP,
// barcodes) whose parent is the article it is made from. Each combo SKU (one per size, and cup for bras) has children:
// the parent's SKUs of the same size and cup, in the colours and quantities the combo holds.
// Making combos takes the children out of stock and puts the combo into stock, in one balanced movement.
import type { Ctx } from '../core/command.js';
import { govern, label, fieldsOf, type Meta } from '../core/governance.js';
import type { Db } from '../db/pool.js';
import { assertCan, visibleSites } from '../core/permissions.js';
import { audit } from '../core/audit.js';
import { nextNumber } from '../core/numbering.js';
import { badRequest, conflict, invalidState, notFound } from '../core/errors.js';
import { qGt, qSub } from '../core/qty.js';
import { availability, postMovement, type Leg } from './inventory.js';
import * as bom from './bom.js';
import { assertCanProduce } from './lifecycle.js';

const ANY = { anySite: true } as const;
/** The colour code every combo SKU carries: a combo is a mix of colours. */
export const MIX = 'MIX';
export type ComboLine = { colour: string; qty: number };
type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

function checkLines(lines: ComboLine[], parentColours: string[]) {
  if (!lines?.length) throw badRequest('Say how many pieces of each colour go in the combo');
  const seen = new Set<string>();
  for (const l of lines) {
    const c = (l.colour ?? '').trim().toUpperCase();
    if (!parentColours.includes(c)) throw badRequest(`Colour ${c || '(empty)'} is not one of the parent article's colours`);
    if (seen.has(c)) throw badRequest(`Colour ${c} is listed twice`); seen.add(c);
    if (!Number.isInteger(l.qty) || l.qty < 1 || l.qty > 50) throw badRequest(`${c}: pieces must be a whole number from 1 to 50`);
  }
  if (lines.reduce((a, l) => a + l.qty, 0) < 2) throw badRequest('A combo holds at least 2 pieces');
}
const clean = (lines: ComboLine[]) => lines.map((l) => ({ colour: l.colour.trim().toUpperCase(), qty: l.qty }));

/**
 * Make a combo of an article. Brand, category, HSN, commodity and GST come from the parent. Sizes and cups default to all of the
 * parent's. Its combo SKUs and their barcodes are made straight away.
 */
async function createComboNow(ctx: Ctx, i: { parentId: string; code: string; name: string; lines: ComboLine[]; sizes?: string[]; cups?: string[]; packing?: string; rate?: string | null; mrp?: string | null; launchedOn?: string | null; description?: string }) {
  await assertCan(ctx.db, ctx.actor.id, 'article.edit', ANY);
  const p = (await ctx.db.query('SELECT * FROM product_style WHERE id=$1', [i.parentId])).rows[0];
  if (!p) throw notFound('Parent article');
  if (p.combo_of) throw badRequest(`${p.code} is itself a combo. Make the combo from the article it is made of`);
  if (p.status === 'disable') throw invalidState(`${p.code} is disabled`);
  const lines = clean(i.lines ?? []);
  checkLines(lines, (p.colours as { code: string }[]).map((c) => c.code));
  const pieces = lines.reduce((a, l) => a + l.qty, 0);
  const sizes = i.sizes?.length ? i.sizes : p.sizes as string[];
  const bad = sizes.find((z) => !(p.sizes as string[]).includes(z)); if (bad) throw badRequest(`Size ${bad} is not on ${p.code}`);
  const pcups = p.cups as string[];
  const cups = i.cups?.length ? i.cups.map((c) => c.toUpperCase()) : pcups;
  const badCup = cups.find((c) => !pcups.includes(c)); if (badCup) throw badRequest(`Cup ${badCup} is not on ${p.code}`);
  const s = await bom.createStyle(ctx, {
    code: i.code, name: i.name, brandId: p.brand_id, categoryId: p.category_id, commodity: p.commodity, hsnCode: p.hsn_code ?? undefined, gstRate: p.gst_rate ?? undefined,
    description: i.description, colours: lines.map((l) => l.colour), cups, sizes: (p.sizes as string[]).filter((z) => sizes.includes(z)),
    packing: i.packing ?? 'Single piece', launchedOn: i.launchedOn ?? null,
    // left blank, the combo's rate and MRP are the parent's per piece × pieces in one combo
    rate: i.rate || (p.rate ? (Number(p.rate) * pieces).toFixed(2) : null), mrp: i.mrp || (p.mrp ? (Number(p.mrp) * pieces).toFixed(2) : null),
  });
  await ctx.db.query('UPDATE product_style SET combo_of=$2 WHERE id=$1', [s.id, p.id]);
  for (const l of lines) await ctx.db.query('INSERT INTO combo_line(style_id, colour_code, qty) VALUES ($1,$2,$3)', [s.id, l.colour, l.qty]);
  await audit(ctx, { action: 'combo.create', entityType: 'product_style', entityId: s.id, after: { code: s.code, parent: p.code, lines } });
  const made = await bom.createSkus(ctx, { styleId: s.id });
  return { ...s, combo_of: p.id, skus: made.created, barcodes: made.barcodes };
}

/** Change what goes in a combo. Allowed until the first combos have been packed, so packed stock always matches its contents. */
async function setComboLinesNow(ctx: Ctx, i: { styleId: string; lines: ComboLine[] }) {
  await assertCan(ctx.db, ctx.actor.id, 'article.edit', ANY);
  const s = (await ctx.db.query('SELECT * FROM product_style WHERE id=$1 FOR UPDATE', [i.styleId])).rows[0];
  if (!s?.combo_of) throw notFound('Combo');
  if ((await ctx.db.query('SELECT 1 FROM combo_run r JOIN sku k ON k.id=r.sku_id WHERE k.style_id=$1 LIMIT 1', [s.id])).rowCount) throw invalidState('Combos of this kind have already been packed. Make a new combo article for different contents');
  const p = (await ctx.db.query('SELECT colours FROM product_style WHERE id=$1', [s.combo_of])).rows[0];
  const lines = clean(i.lines ?? []);
  checkLines(lines, (p.colours as { code: string }[]).map((c) => c.code));
  const before = (await ctx.db.query('SELECT colour_code AS colour, qty FROM combo_line WHERE style_id=$1 ORDER BY colour_code', [s.id])).rows;
  await ctx.db.query('DELETE FROM combo_line WHERE style_id=$1', [s.id]);
  for (const l of lines) await ctx.db.query('INSERT INTO combo_line(style_id, colour_code, qty) VALUES ($1,$2,$3)', [s.id, l.colour, l.qty]);
  const names = await bom.colourNames(ctx.db, lines.map((l) => l.colour));
  await ctx.db.query('UPDATE product_style SET colours=$2, version=version+1 WHERE id=$1', [s.id, JSON.stringify(lines.map((l) => ({ code: l.colour, name: names.get(l.colour) ?? l.colour })))]);
  await audit(ctx, { action: 'combo.lines', entityType: 'product_style', entityId: s.id, before, after: lines });
  return { lines };
}

/** The children of every SKU of a combo: which parent SKU, how many per combo. */
async function children(db: Db, styleId: string) {
  return (await db.query(
    `SELECT k.id AS combo_sku_id, k.code AS combo_sku, k.size, k.cup, cl.colour_code, cl.qty, ck.id AS sku_id, ck.code AS sku, ck.item_id
       FROM sku k JOIN product_style s ON s.id=k.style_id JOIN combo_line cl ON cl.style_id=s.id
       LEFT JOIN sku ck ON ck.style_id=s.combo_of AND ck.colour_code=cl.colour_code AND ck.cup=k.cup AND ck.size=k.size
      WHERE k.style_id=$1 ORDER BY k.code, cl.colour_code`, [styleId])).rows as Row[];
}

/** Free accepted stock of one item at one site, oldest lot first. */
async function freeLots(db: Db, siteId: string, itemId: string) {
  const lots = (await db.query('SELECT id, site_id, item_id, label FROM lot WHERE item_id=$1 AND site_id=$2 ORDER BY created_at, label', [itemId, siteId])).rows;
  const out: { lot: Row; free: number }[] = [];
  for (const l of lots) { const a = await availability(db, l.id); if (qGt(a.available, '0')) out.push({ lot: l, free: Number(a.available) }); }
  return out;
}

/** A combo, its parent, contents and, for each combo SKU, its children with their free stock and how many combos could be packed now. */
export async function getCombo(db: Db, userId: string, styleId: string, siteId?: string) {
  await assertCan(db, userId, 'bom.view', ANY);
  const s = (await db.query('SELECT s.*, p.code AS parent_code, p.name AS parent_name FROM product_style s JOIN product_style p ON p.id=s.combo_of WHERE s.id=$1', [styleId])).rows[0];
  if (!s) throw notFound('Combo');
  const lines = (await db.query('SELECT colour_code AS colour, qty FROM combo_line WHERE style_id=$1 ORDER BY colour_code', [styleId])).rows as ComboLine[];
  const sites = await visibleSites(db, userId, 'inventory.view');
  const site = siteId ?? (sites?.[0] ?? (await db.query('SELECT id FROM site ORDER BY code LIMIT 1')).rows[0]?.id);
  const free = new Map<string, number>();
  const freeOf = async (itemId: string) => { if (!free.has(itemId)) free.set(itemId, site && (sites === null || sites.includes(site)) ? (await freeLots(db, site, itemId)).reduce((a, x) => a + x.free, 0) : 0); return free.get(itemId)!; };
  const bySku = new Map<string, { sku: string; size: string; cup: string; parts: { colour: string; qty: number; sku: string | null; free: number }[]; canMake: number; inStock: number; itemId: string; monthly: string | null }>();
  for (const c of await children(db, styleId)) {
    const e = bySku.get(c.combo_sku_id) ?? { sku: c.combo_sku as string, size: c.size as string, cup: c.cup as string, parts: [] as { colour: string; qty: number; sku: string | null; free: number }[], canMake: Infinity, inStock: 0, itemId: '', monthly: null as string | null };
    const f = c.item_id ? await freeOf(c.item_id) : 0;
    e.parts.push({ colour: c.colour_code, qty: c.qty, sku: c.sku, free: f });
    e.canMake = Math.min(e.canMake, c.sku ? Math.floor(f / c.qty) : 0);
    bySku.set(c.combo_sku_id, e);
  }
  for (const [id, e] of bySku) {
    const item = (await db.query('SELECT item_id FROM sku WHERE id=$1', [id])).rows[0].item_id as string;
    e.itemId = item; e.monthly = (await db.query('SELECT monthly_demand::text AS m FROM item_plan WHERE item_id=$1', [item])).rows[0]?.m ?? null;
    e.inStock = await freeOf(item); if (!Number.isFinite(e.canMake)) e.canMake = 0;
  }
  const runs = (await db.query(
    `SELECT r.number, r.qty, r.made_at, k.code AS sku, u.display_name AS who FROM combo_run r JOIN sku k ON k.id=r.sku_id LEFT JOIN app_user u ON u.id=r.made_by
      WHERE k.style_id=$1 ORDER BY r.made_at DESC LIMIT 20`, [styleId])).rows;
  const order = (k: { size: string; cup: string }) => ((s.cups as string[]).indexOf(k.cup) + 1) * 100 + (s.sizes as string[]).indexOf(k.size);
  return { combo: s, lines, siteId: site as string | undefined, skus: [...bySku].map(([id, e]) => ({ id, ...e })).sort((a, b) => order(a) - order(b)), runs };
}

/**
 * Pack combos: take qty × each child out of free accepted stock (oldest lots first) and put qty combos into a new lot in the store.
 * All in one movement, so the ledger stays balanced and nothing is half done if stock runs short.
 */
export async function makeCombos(ctx: Ctx, i: { siteId: string; comboSkuId: string; qty: number }) {
  await assertCan(ctx.db, ctx.actor.id, 'combo.make', { siteId: i.siteId });
  if (!Number.isInteger(i.qty) || i.qty < 1 || i.qty > 100000) throw badRequest('How many combos: a whole number from 1');
  const k = (await ctx.db.query('SELECT k.*, s.code AS style_code, s.status, s.combo_of FROM sku k JOIN product_style s ON s.id=k.style_id WHERE k.id=$1', [i.comboSkuId])).rows[0];
  if (!k?.combo_of) throw notFound('Combo SKU');
  if (k.status === 'disable') throw invalidState(`${k.style_code} is disabled`);
  const parts = (await children(ctx.db, k.style_id)).filter((c) => c.combo_sku_id === k.id);
  if (!parts.length) throw invalidState('This combo has no contents');
  await assertCanProduce(ctx.db, parts.map((c) => c.sku_id).filter(Boolean) as string[], 'PACKING');
  const legs: Leg[] = []; const used: { sku: string; qty: number }[] = []; const short: string[] = [];
  for (const c of parts) {
    if (!c.sku_id) { short.push(`${c.colour_code} ${c.size}: the parent has no such SKU`); continue; }
    let need = c.qty * i.qty; const want = need;
    for (const { lot, free } of await freeLots(ctx.db, i.siteId, c.item_id)) {
      if (need <= 0) break;
      const take = Math.min(free, need);
      const buckets = (await ctx.db.query(`SELECT sl.location_id, SUM(sl.qty)::text AS q FROM stock_ledger sl JOIN location loc ON loc.id=sl.location_id WHERE sl.lot_id=$1 AND sl.status='ACCEPTED' AND loc.kind IN ('RECEIVING','STORE','RACK','FLOOR') GROUP BY sl.location_id HAVING SUM(sl.qty) > 0 ORDER BY SUM(sl.qty) DESC`, [lot.id])).rows;
      let left = take;
      for (const b of buckets) {
        if (left <= 0) break;
        const t = Math.min(Number(b.q), left);
        legs.push({ siteId: i.siteId, lotId: lot.id, itemId: c.item_id, locationId: b.location_id, status: 'ACCEPTED', qty: qSub('0', t.toFixed(4)), unit: 'PC' });
        left -= t;
      }
      need -= take - left;
    }
    if (need > 0) short.push(`${c.sku}: needs ${want}, only ${want - need} free`);
    else used.push({ sku: c.sku, qty: want });
  }
  if (short.length) throw conflict('INSUFFICIENT_STOCK', `Not enough stock to pack ${i.qty}: ${short.join('; ')}`, { short });
  const loc = (await ctx.db.query(`SELECT id FROM location WHERE site_id=$1 AND kind='STORE' ORDER BY code LIMIT 1`, [i.siteId])).rows[0];
  if (!loc) throw invalidState('This site has no store location to put the combos in');
  const number = await nextNumber(ctx, i.siteId, 'CMB');
  const lot = (await ctx.db.query(`INSERT INTO lot(site_id, item_id, label, attributes) VALUES ($1,$2,$3,$4) RETURNING id`,
    [i.siteId, k.item_id, `${number}/${k.code}`, JSON.stringify({ combo: number, parts: used })])).rows[0];
  legs.push({ siteId: i.siteId, lotId: lot.id, itemId: k.item_id, locationId: loc.id, status: 'ACCEPTED', qty: i.qty.toFixed(4), unit: 'PC' });
  const movementId = await postMovement(ctx, { type: 'COMBO_PACK', sourceType: 'combo_run', sourceId: lot.id, legs });
  const r = (await ctx.db.query(`INSERT INTO combo_run(site_id, number, sku_id, qty, lot_id, location_id, movement_id, made_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
    [i.siteId, number, k.id, i.qty, lot.id, loc.id, movementId, ctx.actor.id])).rows[0];
  await audit(ctx, { action: 'combo.make', entityType: 'sku', entityId: k.id, after: { number, combo: k.code, qty: i.qty, used } });
  return { ...r, sku: k.code, used };
}

// ── owner approval: these master commands wait for the owner (see core/governance.ts) ──
export const createCombo = govern('combo.create', createComboNow, async (ctx: Ctx, i: { parentId: string; code: string; name: string; lines: ComboLine[]; sizes?: string[]; cups?: string[]; packing?: string; rate?: string | null; mrp?: string | null; launchedOn?: string | null; description?: string }): Promise<Meta> => ({ entityType: 'product_style', summary: `New combo ${i.code?.toUpperCase()} · ${i.name} of ${await label(ctx.db, 'product_style', i.parentId)}` }));
export const setComboLines = govern('combo.lines', setComboLinesNow, async (ctx: Ctx, i: { styleId: string; lines: ComboLine[] }): Promise<Meta> => ({ entityType: 'product_style', entityId: i.styleId, summary: `Change what goes in combo ${await label(ctx.db, 'product_style', i.styleId)}` }));

/** Change a combo: its contents (until packed), name, prices, packing, status and sizes; new sizes get their combo SKUs. One change. */
async function saveComboNow(ctx: Ctx, i: { styleId: string; lines?: ComboLine[]; name?: string; packing?: string; rate?: string | null; mrp?: string | null; launchedOn?: string | null; sizes?: string[]; status?: 'active' | 'disable' }) {
  if (i.lines) await setComboLines(ctx, { styleId: i.styleId, lines: i.lines });
  const cur = (await ctx.db.query('SELECT version, sizes FROM product_style WHERE id=$1', [i.styleId])).rows[0]; if (!cur) throw notFound('Combo');
  const keep = cur.sizes as string[]; const all = [...keep, ...(i.sizes ?? []).filter((z) => !keep.includes(z))];
  const s = await bom.updateStyle(ctx, { styleId: i.styleId, expectedVersion: cur.version, name: i.name, packing: i.packing, rate: i.rate, mrp: i.mrp, launchedOn: i.launchedOn, sizes: all, status: i.status });
  if (s.status !== 'disable') await bom.createSkus(ctx, { styleId: i.styleId });
  return s;
}
export const saveCombo = govern('combo.update', saveComboNow, async (ctx: Ctx, i: Parameters<typeof saveComboNow>[1]): Promise<Meta> => ({ entityType: 'product_style', entityId: i.styleId, summary: `Change combo ${await label(ctx.db, 'product_style', i.styleId)}: ${fieldsOf(i)}` }));
