// Fabric averages for the Fabric BOM: a test cut for a new article (width, GSM, fabric used, pieces of each size, efficiency) gives the
// average fabric per piece; once production runs, the live average comes from the cutting orders (fabric issued ÷ pieces cut).
import type { Ctx } from '../core/command.js';
import type { Db } from '../db/pool.js';
import { assertCan } from '../core/permissions.js';
import { audit } from '../core/audit.js';
import { badRequest, notFound } from '../core/errors.js';

const ANY = { anySite: true } as const;
const r4 = (n: number) => Math.round(n * 10000) / 10000;
/** Metres ↔ kilos of a fabric of this width (cm) and GSM: 1 m weighs width(m) × GSM ÷ 1000 kg. */
export function convert(qty: number, from: string, to: string, widthCm: number, gsm: number) {
  if (from === to) return qty;
  const kgPerM = (widthCm / 100) * gsm / 1000;
  if (from === 'M' && to === 'KG') return qty * kgPerM;
  if (from === 'KG' && to === 'M') return qty / kgPerM;
  throw badRequest(`Fabric used is in ${from} but the fabric is counted in ${to}`);
}
/** Average per piece from a test: gross = fabric used ÷ pieces; net = gross × efficiency; waste % makes net back up to gross. */
export function testAverage(i: { usedQty: number; usedUnit: string; unit: string; widthCm: number; gsm: number; sizes: Record<string, number>; efficiencyPct: number }) {
  const pieces = Object.values(i.sizes).reduce((a, n) => a + (Number(n) || 0), 0);
  if (!(pieces > 0)) throw badRequest('Enter how many pieces of each size the test gave');
  if (!(i.efficiencyPct > 0 && i.efficiencyPct <= 100)) throw badRequest('Efficiency: above 0, up to 100 %');
  const used = convert(i.usedQty, i.usedUnit, i.unit, i.widthCm, i.gsm);
  const gross = used / pieces, net = gross * i.efficiencyPct / 100;
  return { pieces, used: r4(used), gross: r4(gross), net: r4(net), wastePct: Math.round((100 / i.efficiencyPct - 1) * 10000) / 100 };
}

export async function saveFabricTest(ctx: Ctx, i: { styleId: string; colour: string; cup?: string; itemId: string; widthCm: number; gsm: number; usedQty: number; usedUnit: string; sizes: Record<string, number>; efficiencyPct: number }) {
  await assertCan(ctx.db, ctx.actor.id, 'bom.create', ANY);
  const it = (await ctx.db.query('SELECT stock_unit FROM item WHERE id=$1', [i.itemId])).rows[0]; if (!it) throw notFound('Fabric');
  if (!(i.widthCm > 0) || !(i.gsm > 0)) throw badRequest('Enter the width (cm) and GSM of the test fabric');
  if (!(i.usedQty > 0)) throw badRequest('Enter how much fabric the test used');
  const a = testAverage({ ...i, unit: it.stock_unit });
  const r = (await ctx.db.query(`INSERT INTO fabric_test(style_id, colour_code, cup, item_id, width_cm, gsm, used_qty, used_unit, sizes, efficiency_pct, pieces, avg_gross, avg_net, unit, created_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING *`, [i.styleId, i.colour, i.cup ?? '', i.itemId, i.widthCm, i.gsm, i.usedQty, i.usedUnit, JSON.stringify(i.sizes), i.efficiencyPct, a.pieces, a.gross, a.net, it.stock_unit, ctx.actor.id])).rows[0];
  await audit(ctx, { action: 'bom.fabric_test', entityType: 'product_style', entityId: i.styleId, after: { colour: i.colour, cup: i.cup ?? '', ...a } });
  return { ...r, ...a };
}

/** The latest test of each colour · cup · fabric of an article. */
export async function latestTests(db: Db, styleId: string) {
  return (await db.query(`SELECT DISTINCT ON (colour_code, cup, item_id) colour_code, cup, item_id, width_cm::float, gsm::float, used_qty::float, used_unit, sizes, efficiency_pct::float, pieces, avg_gross::float, avg_net::float, unit, created_at
    FROM fabric_test WHERE style_id=$1 ORDER BY colour_code, cup, item_id, created_at DESC`, [styleId])).rows as { colour_code: string; cup: string; item_id: string; width_cm: number; gsm: number; used_qty: number; used_unit: string; sizes: Record<string, number>; efficiency_pct: number; pieces: number; avg_gross: number; avg_net: number; unit: string; created_at: string }[];
}

/**
 * Live averages from completed cutting orders of an article, per colour: fabric issued for that colour ÷ pieces of that colour cut.
 * Each order's width and GSM are those recorded on the rolls issued (at quality check), else the fabric's own.
 */
export async function liveAverages(db: Db, styleId: string) {
  const issues = (await db.query(`SELECT w.id AS wo_id, w.number, w.completed_at::date::text AS day, x.colour, i.code, i.stock_unit AS unit, sum(x.qty)::float AS used,
      avg(COALESCE((l.attributes->'qc'->>'width_cm')::numeric, (l.attributes->>'width')::numeric, (i.attributes->>'width')::numeric))::float AS width,
      avg(COALESCE((l.attributes->'qc'->>'gsm')::numeric, (l.attributes->>'gsm')::numeric, (i.attributes->>'gsm')::numeric))::float AS gsm
    FROM work_order w JOIN work_order_issue x ON x.wo_id=w.id JOIN item i ON i.id=x.item_id JOIN lot l ON l.id=x.lot_id
    WHERE w.style_id=$1 AND w.kind='cut' AND w.status='completed' AND i.kind='FABRIC' GROUP BY 1,2,3,4,5,6 ORDER BY 3, 2`, [styleId])).rows;
  const cut = (await db.query(`SELECT l.wo_id, k.colour_code AS colour, sum(l.actual_qty)::float AS pieces FROM work_order_line l JOIN sku k ON k.id=l.sku_id JOIN work_order w ON w.id=l.wo_id
    WHERE w.style_id=$1 AND w.kind='cut' AND w.status='completed' AND l.role='sku' GROUP BY 1,2`, [styleId])).rows;
  const pcs = (wo: string, colour: string | null) => cut.filter((c) => c.wo_id === wo && (!colour || c.colour === colour)).reduce((a, c) => a + c.pieces, 0);
  type Order = { number: string; day: string; code: string; width: number | null; gsm: number | null; pieces: number; used: number; avg: number };
  const out = new Map<string, { colour: string; unit: string; used: number; pieces: number; avg: number; orders: Order[] }>();
  for (const r of issues) {
    for (const colour of r.colour ? [r.colour] : [...new Set(cut.filter((c) => c.wo_id === r.wo_id).map((c) => c.colour as string))]) {
      const p = pcs(r.wo_id, colour); if (!p) continue;
      const used = r.colour ? r.used : r.used * p / pcs(r.wo_id, null);          // fabric issued for all colours is shared out by pieces
      const e = out.get(colour) ?? { colour, unit: r.unit as string, used: 0, pieces: 0, avg: 0, orders: [] as Order[] }; out.set(colour, e);
      e.used += used; e.pieces += p; e.orders.push({ number: r.number, day: r.day, code: r.code, width: r.width == null ? null : Math.round(r.width * 10) / 10, gsm: r.gsm == null ? null : Math.round(r.gsm), pieces: p, used: r4(used), avg: r4(used / p) });
    }
  }
  for (const e of out.values()) { e.avg = e.pieces ? r4(e.used / e.pieces) : 0; e.used = r4(e.used); }
  return out;
}
