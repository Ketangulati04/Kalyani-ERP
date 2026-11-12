// Costing of an article: the full BOM priced from vendor rates (purchase rates, and job-work charges for sub-contracted lines),
// plus direct and indirect expenses, then our price (WSP) and the distributor's and retailer's margins up to the consumer price.
// Every expense or margin is a percentage or an amount per piece.
import type { Ctx } from '../core/command.js';
import type { Db } from '../db/pool.js';
import { assertCan, can } from '../core/permissions.js';
import { audit } from '../core/audit.js';
import { badRequest, notFound, staleVersion } from '../core/errors.js';
import { applies, lineQty, jobInput, stageOf } from './bom.js';

const ANY = { anySite: true } as const;
type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const r2 = (n: number) => Math.round(n * 100) / 100;
const r4 = (n: number) => Math.round(n * 10000) / 10000;

export type Charge = { name: string; kind: 'pct' | 'amount'; value: number };
export type Margin = { kind: 'pct' | 'amount'; value: number };
export type Sheet = { direct: Charge[]; indirect: Charge[]; distributor: Margin; retailer: Margin; notes?: string | null };
const EMPTY: Sheet = { direct: [], indirect: [], distributor: { kind: 'pct', value: 0 }, retailer: { kind: 'pct', value: 0 }, notes: null };
/** A percentage of the base, or an amount per piece. */
const charge = (c: { kind: string; value: number }, base: number) => (c.kind === 'pct' ? (base * Number(c.value)) / 100 : Number(c.value));

/** Cheapest purchase rate in force today for each item (a colour without its own uses its base material's). */
async function purchaseRates(db: Db, ids: string[]) {
  if (!ids.length) return new Map<string, { rate: number; vendor: string; from: string }>();
  const r = await db.query(`SELECT DISTINCT ON (x.id) x.id AS item_id, r.rate::float AS rate, p.name AS vendor, r.effective_from::text AS from_date FROM item x JOIN rate r ON r.item_id IN (x.id, x.parent_id) JOIN partner p ON p.id=r.partner_id
      WHERE x.id = ANY($1::uuid[]) AND r.kind='purchase' AND r.status IN ('approved','superseded') AND r.effective_from <= CURRENT_DATE AND (r.effective_to IS NULL OR r.effective_to >= CURRENT_DATE)
      ORDER BY x.id, (r.item_id = x.id) DESC, r.rate`, [ids]);
  return new Map(r.rows.map((x) => [x.item_id as string, { rate: x.rate as number, vendor: x.vendor as string, from: x.from_date as string }]));
}
/** Cheapest job-work charge in force for a process on an item (per unit of the item sent). */
async function jobRate(db: Db, itemIds: string[], process: string | null) {
  const r = (await db.query(`SELECT r.rate::float AS rate, p.name AS vendor FROM rate r JOIN partner p ON p.id=r.partner_id JOIN item x ON x.id = ANY($1::uuid[])
      WHERE r.item_id IN (x.id, x.parent_id) AND r.kind='job' AND ($2::text IS NULL OR lower(r.process)=lower($2)) AND r.status IN ('approved','superseded')
        AND r.effective_from <= CURRENT_DATE AND (r.effective_to IS NULL OR r.effective_to >= CURRENT_DATE) ORDER BY r.rate LIMIT 1`, [itemIds, process])).rows[0];
  return r ? { rate: r.rate as number, vendor: r.vendor as string } : null;
}

/** Articles that can be costed (not combos), with brand and category for the filters. */
export async function costingArticles(db: Db, userId: string) {
  if (!(await can(db, userId, 'costing.view', ANY))) return null;
  return (await db.query(`SELECT s.id, s.code, s.name, s.brand_id, s.category_id, b.name AS brand, c.name AS category, (SELECT version FROM bom x WHERE x.style_id=s.id AND x.status='active') AS active_version,
      EXISTS (SELECT 1 FROM article_costing a WHERE a.style_id=s.id) AS has_sheet
    FROM product_style s LEFT JOIN brand b ON b.id=s.brand_id LEFT JOIN product_category c ON c.id=s.category_id WHERE s.combo_of IS NULL ORDER BY s.code`)).rows;
}

/** The costing of one article for one SKU (size and colour decide the BOM quantities), and the cost of every SKU. */
export async function getCosting(db: Db, userId: string, i: { styleId: string; skuId?: string; bomId?: string; draft?: Sheet | null }) {
  if (!(await can(db, userId, 'costing.view', ANY))) return null;
  const s = (await db.query(`SELECT s.*, b.name AS brand, c.name AS category_name FROM product_style s LEFT JOIN brand b ON b.id=s.brand_id LEFT JOIN product_category c ON c.id=s.category_id WHERE s.id=$1`, [i.styleId])).rows[0];
  if (!s) throw notFound('Article');
  const boms = (await db.query(`SELECT id, version, status FROM bom WHERE style_id=$1 ORDER BY version DESC`, [s.id])).rows;
  const bom = (i.bomId && boms.find((b) => b.id === i.bomId)) || boms.find((b) => b.status === 'active') || boms[0] || null;
  const skus = (await db.query(`SELECT id, code, size, colour_code, cup FROM sku WHERE style_id=$1 ORDER BY colour_code, cup, code`, [s.id])).rows;
  const sku = skus.find((k) => k.id === i.skuId) ?? skus[0] ?? null;
  const sheetRow = (await db.query('SELECT * FROM article_costing WHERE style_id=$1', [s.id])).rows[0];
  const sheet: Sheet = i.draft ? i.draft : sheetRow ? { direct: sheetRow.direct, indirect: sheetRow.indirect, distributor: sheetRow.distributor, retailer: sheetRow.retailer, notes: sheetRow.notes } : EMPTY;
  const lines = bom ? (await db.query(`SELECT l.*, i.code, i.name, i.stock_unit, ji.code AS input_code, ji.name AS input_name, ji.stock_unit AS input_unit FROM bom_line l JOIN item i ON i.id=l.item_id LEFT JOIN item ji ON ji.id=l.job_input_item_id
      WHERE l.bom_id=$1 ORDER BY array_position(ARRAY['CUTTING','STITCHING','PACKING'], l.stage), l.line_no`, [bom.id])).rows as Row[] : [];
  const pr = await purchaseRates(db, lines.flatMap((l) => [l.item_id, ...(l.job_input_item_id ? [l.job_input_item_id] : [])]));
  const jobs = new Map<string, { rate: number; vendor: string } | null>();
  for (const l of lines.filter((x) => x.job_work)) jobs.set(l.id, await jobRate(db, [l.job_input_item_id, l.item_id], l.job_process ?? null));
  /** Material cost of one piece of a SKU, line by line. */
  const costFor = (k: Row | null) => lines.filter((l) => !k || applies(l as never, k.size, k.colour_code, k.cup)).map((l) => {
    const q = lineQty(l as never, k?.size ?? ''); const stage = l.stage ?? stageOf(l.section);
    if (l.job_work && l.job_input_item_id) {
      const inQty = jobInput(q.gross, Number(l.job_loss_pct)); const buy = pr.get(l.job_input_item_id) ?? null; const job = jobs.get(l.id) ?? null;
      const cost = buy ? inQty * buy.rate + (job ? inQty * job.rate : 0) : null;
      return { stage, code: l.code, name: l.name, unit: l.unit, net: q.net, waste: Number(l.wastage_pct), gross: q.gross, job: { process: l.job_process, input_code: l.input_code, input_qty: inQty, loss: Number(l.job_loss_pct), input_rate: buy?.rate ?? null, job_rate: job?.rate ?? null, job_vendor: job?.vendor ?? null },
        rate: buy?.rate ?? null, vendor: buy?.vendor ?? null, cost: cost == null ? null : r2(cost), priced: !!buy };
    }
    const p = pr.get(l.item_id) ?? null;
    return { stage, code: l.code, name: l.name, unit: l.unit, net: q.net, waste: Number(l.wastage_pct), gross: q.gross, job: null, rate: p?.rate ?? null, vendor: p?.vendor ?? null, cost: p ? r2(q.gross * p.rate) : null, priced: !!p };
  });
  const bomLines = costFor(sku);
  const work = (material: number) => {
    const direct = sheet.direct.map((c) => ({ ...c, amount: r2(charge(c, material)) })); const D = direct.reduce((a, c) => a + c.amount, 0);
    const prime = material + D;
    const indirect = sheet.indirect.map((c) => ({ ...c, amount: r2(charge(c, prime)) })); const I = indirect.reduce((a, c) => a + c.amount, 0);
    const total = prime + I; const wsp = s.rate != null ? Number(s.rate) : null;
    const dist = wsp != null ? r2(charge(sheet.distributor, wsp)) : null; const distPrice = wsp != null ? wsp + dist! : null;
    const ret = distPrice != null ? r2(charge(sheet.retailer, distPrice)) : null; const retailPrice = distPrice != null ? distPrice + ret! : null;
    const gst = s.gst_rate != null ? Number(s.gst_rate) : 0; const consumer = retailPrice != null ? r2(retailPrice * (1 + gst / 100)) : null; const mrp = s.mrp != null ? Number(s.mrp) : null;
    return { material: r2(material), direct, direct_total: r2(D), prime: r2(prime), indirect, indirect_total: r2(I), total: r2(total), wsp,
      our_margin: wsp != null ? r2(wsp - total) : null, our_margin_pct: wsp ? r2(((wsp - total) / wsp) * 100) : null,
      distributor: dist, distributor_price: distPrice != null ? r2(distPrice) : null, retailer: ret, retail_price: retailPrice != null ? r2(retailPrice) : null,
      gst, consumer_price: consumer, mrp, mrp_gap: consumer != null && mrp != null ? r2(mrp - consumer) : null };
  };
  const material = bomLines.reduce((a, l) => a + (l.cost ?? 0), 0);
  const perSku = skus.map((k) => { const c = costFor(k); const m = c.reduce((a, l) => a + (l.cost ?? 0), 0); const w = work(m); return { id: k.id, code: k.code, size: k.size, colour: k.colour_code, cup: k.cup, material: w.material, total: w.total, our_margin: w.our_margin, unpriced: c.filter((l) => !l.priced).length }; });
  return { style: { id: s.id, code: s.code, name: s.name, brand: s.brand, category: s.category_name, rate: s.rate, mrp: s.mrp, gst_rate: s.gst_rate }, boms, bom, skus, sku, lines: bomLines,
    unpriced: bomLines.filter((l) => !l.priced).length, sheet, sheet_version: sheetRow?.version ?? 0, updated: sheetRow ? { at: sheetRow.updated_at, by: sheetRow.updated_by } : null, calc: work(material), per_sku: perSku,
    manage: await can(db, userId, 'costing.manage', ANY) };
}

/** Save the expenses and margins of an article's costing sheet. */
export async function saveCosting(ctx: Ctx, i: Sheet & { styleId: string; expectedVersion: number }) {
  await assertCan(ctx.db, ctx.actor.id, 'costing.manage', ANY);
  if (!(await ctx.db.query('SELECT 1 FROM product_style WHERE id=$1', [i.styleId])).rowCount) throw notFound('Article');
  const cur = (await ctx.db.query('SELECT * FROM article_costing WHERE style_id=$1 FOR UPDATE', [i.styleId])).rows[0];
  if ((cur?.version ?? 0) !== i.expectedVersion) throw staleVersion(i.expectedVersion, cur?.version ?? 0);
  const okKind = (k: string, at: string) => { if (!['pct', 'amount'].includes(k)) throw badRequest(`${at}: % or ₹ amount`); };
  const okVal = (v: unknown, k: string, at: string) => { const n = Number(v); if (!Number.isFinite(n) || n < 0 || (k === 'pct' && n > 500) || n > 1e7) throw badRequest(`${at}: ${k === 'pct' ? '0 to 500 %' : 'an amount, 0 or more'}`); return r4(n); };
  const list = (xs: Charge[], what: string) => (xs ?? []).filter((c) => c.name?.trim() || Number(c.value)).map((c, n) => {
    const at = `${what} ${n + 1}`; if (!c.name?.trim()) throw badRequest(`${at}: give it a name`); okKind(c.kind, at);
    return { name: c.name.trim().slice(0, 60), kind: c.kind, value: okVal(c.value, c.kind, at) };
  });
  const direct = list(i.direct, 'Direct expense'), indirect = list(i.indirect, 'Indirect expense');
  if (direct.length + indirect.length > 40) throw badRequest('Up to 40 expenses');
  okKind(i.distributor.kind, 'Distributor margin'); okKind(i.retailer.kind, 'Retailer margin');
  const distributor = { kind: i.distributor.kind, value: okVal(i.distributor.value, i.distributor.kind, 'Distributor margin') };
  const retailer = { kind: i.retailer.kind, value: okVal(i.retailer.value, i.retailer.kind, 'Retailer margin') };
  const r = (await ctx.db.query(`INSERT INTO article_costing(style_id, direct, indirect, distributor, retailer, notes, updated_by) VALUES ($1,$2,$3,$4,$5,$6,$7)
      ON CONFLICT (style_id) DO UPDATE SET direct=EXCLUDED.direct, indirect=EXCLUDED.indirect, distributor=EXCLUDED.distributor, retailer=EXCLUDED.retailer, notes=EXCLUDED.notes, updated_by=EXCLUDED.updated_by, updated_at=now(), version=article_costing.version+1 RETURNING *`,
    [i.styleId, JSON.stringify(direct), JSON.stringify(indirect), JSON.stringify(distributor), JSON.stringify(retailer), i.notes?.trim() || null, ctx.actor.id])).rows[0];
  await audit(ctx, { action: 'costing.save', entityType: 'product_style', entityId: i.styleId, before: cur ? { direct: cur.direct, indirect: cur.indirect, distributor: cur.distributor, retailer: cur.retailer } : null, after: { direct, indirect, distributor, retailer } });
  return r;
}
