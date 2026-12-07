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
/** choices: the rate picked for a material (key = item id, or "job:" + input item id for a job-work charge); waste: waste % changed for costing (key = item id). */
export type Sheet = { direct: Charge[]; indirect: Charge[]; distributor: Margin; retailer: Margin; notes?: string | null; choices?: Record<string, string>; waste?: Record<string, number> };
const EMPTY: Sheet = { direct: [], indirect: [], distributor: { kind: 'pct', value: 0 }, retailer: { kind: 'pct', value: 0 }, notes: null, choices: {}, waste: {} };
/** A percentage of the base, or an amount per piece. */
const charge = (c: { kind: string; value: number }, base: number) => (c.kind === 'pct' ? (base * Number(c.value)) / 100 : Number(c.value));

/** Every rate in force today for these items (a colour also gets its base material's), cheapest first. */
async function ratesInForce(db: Db, ids: string[], kind: 'purchase' | 'job') {
  if (!ids.length) return new Map<string, Row[]>();
  // what we bought from that vendor in the last 12 months: ordered on approved orders, and received (the item itself, or for a base material, any of its colours)
  const r = await db.query(`SELECT x.id AS item_id, r.id, r.rate::float AS rate, r.unit, r.process, r.min_qty::float AS min_qty, r.effective_from::text AS from_date, r.quote_ref, p.name AS vendor, (r.item_id <> x.id) AS from_base,
      COALESCE((SELECT sum(l.qty) FROM po_line l JOIN purchase_order o ON o.id=l.po_id WHERE o.partner_id=r.partner_id AND (l.item_id=x.id OR l.item_id IN (SELECT c.id FROM item c WHERE c.parent_id=x.id))
        AND o.status NOT IN ('draft','approval_pending','cancelled') AND o.created_at >= now() - interval '1 year'),0)::float AS bought_qty,
      COALESCE((SELECT sum(l.received_qty) FROM po_line l JOIN purchase_order o ON o.id=l.po_id WHERE o.partner_id=r.partner_id AND (l.item_id=x.id OR l.item_id IN (SELECT c.id FROM item c WHERE c.parent_id=x.id))
        AND o.status NOT IN ('draft','cancelled') AND o.created_at >= now() - interval '1 year'),0)::float AS received_qty,
      (SELECT stock_unit FROM item WHERE id=x.id) AS stock_unit
      FROM item x JOIN rate r ON r.item_id IN (x.id, x.parent_id) JOIN partner p ON p.id=r.partner_id
      WHERE x.id = ANY($1::uuid[]) AND r.kind=$2 AND r.status IN ('approved','superseded') AND r.effective_from <= CURRENT_DATE AND (r.effective_to IS NULL OR r.effective_to >= CURRENT_DATE)
      ORDER BY x.id, r.rate, (r.item_id = x.id) DESC`, [ids, kind]);
  const m = new Map<string, Row[]>(); for (const x of r.rows) m.set(x.item_id, [...(m.get(x.item_id) ?? []), x]); return m;
}
/** The rate used: the one picked for costing if it is still in force, else the cheapest. */
const pickRate = (list: Row[] | undefined, chosen?: string) => (list?.length ? list.find((x) => x.id === chosen) ?? list[0] : null);

/** Articles that can be costed (not combos), with brand and category for the filters. */
export async function costingArticles(db: Db, userId: string) {
  if (!(await can(db, userId, 'costing.view', ANY))) return null;
  return (await db.query(`SELECT s.id, s.code, s.name, s.brand_id, s.category_id, b.name AS brand, c.name AS category, (SELECT version FROM bom x WHERE x.style_id=s.id AND x.status='active') AS active_version,
      EXISTS (SELECT 1 FROM article_costing a WHERE a.style_id=s.id) AS has_sheet
    FROM product_style s LEFT JOIN brand b ON b.id=s.brand_id LEFT JOIN product_category c ON c.id=s.category_id WHERE s.combo_of IS NULL ORDER BY s.code`)).rows;
}

/** The costing of one article: the BOM averaged over every size (of one colour, or of all), priced from the rate picked or the cheapest, with expenses and margins. */
export async function getCosting(db: Db, userId: string, i: { styleId: string; colour?: string; bomId?: string; draft?: Sheet | null }) {
  if (!(await can(db, userId, 'costing.view', ANY))) return null;
  const s = (await db.query(`SELECT s.*, b.name AS brand, c.name AS category_name FROM product_style s LEFT JOIN brand b ON b.id=s.brand_id LEFT JOIN product_category c ON c.id=s.category_id WHERE s.id=$1`, [i.styleId])).rows[0];
  if (!s) throw notFound('Article');
  const boms = (await db.query(`SELECT id, version, status FROM bom WHERE style_id=$1 ORDER BY version DESC`, [s.id])).rows;
  const bom = (i.bomId && boms.find((b) => b.id === i.bomId)) || boms.find((b) => b.status === 'active') || boms[0] || null;
  const allSkus = (await db.query(`SELECT id, code, size, colour_code, cup FROM sku WHERE style_id=$1 ORDER BY colour_code, cup, code`, [s.id])).rows;
  const colours = (s.colours as { code: string; name: string }[]).filter((c) => allSkus.some((k) => k.colour_code === c.code));
  const colour = i.colour && colours.some((c) => c.code === i.colour) ? i.colour : '';
  const skus = allSkus.filter((k) => !colour || k.colour_code === colour);
  const sheetRow = (await db.query('SELECT * FROM article_costing WHERE style_id=$1', [s.id])).rows[0];
  const saved: Sheet = sheetRow ? { direct: sheetRow.direct, indirect: sheetRow.indirect, distributor: sheetRow.distributor, retailer: sheetRow.retailer, notes: sheetRow.notes, choices: sheetRow.choices ?? {}, waste: sheetRow.waste ?? {} } : EMPTY;
  const sheet: Sheet = i.draft ? { ...saved, ...i.draft, choices: i.draft.choices ?? saved.choices, waste: i.draft.waste ?? saved.waste } : saved;
  const choices = sheet.choices ?? {}; const wasteOf = sheet.waste ?? {};
  const lines = bom ? (await db.query(`SELECT l.*, i.code, i.name, i.stock_unit, ji.code AS input_code, ji.name AS input_name, ji.stock_unit AS input_unit FROM bom_line l JOIN item i ON i.id=l.item_id LEFT JOIN item ji ON ji.id=l.job_input_item_id
      WHERE l.bom_id=$1 ORDER BY array_position(ARRAY['CUTTING','STITCHING','PACKING'], l.stage), l.line_no`, [bom.id])).rows as Row[] : [];
  const buyIds = lines.map((l) => (l.job_work && l.job_input_item_id ? l.job_input_item_id : l.item_id));
  const purchase = await ratesInForce(db, buyIds, 'purchase');
  const jobAll = await ratesInForce(db, lines.filter((l) => l.job_work).flatMap((l) => [l.job_input_item_id, l.item_id]), 'job');
  const jobList = (l: Row) => [...(jobAll.get(l.job_input_item_id) ?? []), ...(jobAll.get(l.item_id) ?? [])].filter((x) => !l.job_process || (x.process ?? '').toLowerCase() === String(l.job_process).toLowerCase()).sort((a, b) => a.rate - b.rate);
  /** Gross quantity of a line for one SKU, with the waste % used for costing. */
  const grossFor = (l: Row, k: Row, waste: number) => { if (!applies(l as never, k.size, k.colour_code, k.cup)) return { net: 0, gross: 0 }; const q = lineQty({ ...l, wastage_pct: String(waste) } as never, k.size); return q; };
  const n = Math.max(skus.length, 1);
  const out = lines.map((l) => {
    const waste = wasteOf[l.item_id] != null ? Number(wasteOf[l.item_id]) : Number(l.wastage_pct);
    const per = skus.map((k) => grossFor(l, k, waste));
    const net = r4(per.reduce((a, q) => a + q.net, 0) / n), gross = r4(per.reduce((a, q) => a + q.gross, 0) / n);
    const stage = l.stage ?? stageOf(l.section);
    const base = { item_id: l.item_id, stage, code: l.code, name: l.name, unit: l.unit, net, gross, waste, bom_waste: Number(l.wastage_pct), waste_changed: wasteOf[l.item_id] != null, used_by: per.filter((q) => q.gross > 0).length, of_skus: skus.length };
    if (l.job_work && l.job_input_item_id) {
      const inQty = jobInput(gross, Number(l.job_loss_pct)); const opts = purchase.get(l.job_input_item_id) ?? []; const buy = pickRate(opts, choices[l.job_input_item_id]);
      const jOpts = jobList(l); const job = pickRate(jOpts, choices['job:' + l.job_input_item_id]);
      const cost = buy ? inQty * buy.rate + (job ? inQty * job.rate : 0) : null;
      return { ...base, buy_item: l.job_input_item_id, rate: buy?.rate ?? null, rate_id: buy?.id ?? null, vendor: buy?.vendor ?? null, options: opts, cost: cost == null ? null : r2(cost), priced: !!buy,
        job: { process: l.job_process, input_code: l.input_code, input_qty: r4(inQty), loss: Number(l.job_loss_pct), job_rate: job?.rate ?? null, job_rate_id: job?.id ?? null, job_vendor: job?.vendor ?? null, job_options: jOpts } };
    }
    const opts = purchase.get(l.item_id) ?? []; const p = pickRate(opts, choices[l.item_id]);
    return { ...base, buy_item: l.item_id, rate: p?.rate ?? null, rate_id: p?.id ?? null, vendor: p?.vendor ?? null, options: opts, cost: p ? r2(gross * p.rate) : null, priced: !!p, job: null };
  });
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
  const material = out.reduce((a, l) => a + (l.cost ?? 0), 0);
  // MRP is kept per piece on the article; every colour sells at it, so the average over the colours is the article's MRP
  const mrp = s.mrp != null ? Number(s.mrp) : null;
  return { style: { id: s.id, code: s.code, name: s.name, brand: s.brand, category: s.category_name, rate: s.rate, mrp: s.mrp, gst_rate: s.gst_rate }, colours, colour, sizes: [...new Set(skus.map((k) => k.size))],
    avg_mrp: mrp, avg_wsp: s.rate != null ? Number(s.rate) : null, boms, bom, n_skus: skus.length, lines: out, unpriced: out.filter((l) => !l.priced && l.gross > 0).length,
    sheet, sheet_version: sheetRow?.version ?? 0, updated: sheetRow ? { at: sheetRow.updated_at, by: sheetRow.updated_by } : null, calc: work(material), manage: await can(db, userId, 'costing.manage', ANY) };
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
  const choices: Record<string, string> = {};
  for (const [k, v] of Object.entries(i.choices ?? {})) { if (!/^(job:)?[0-9a-f-]{36}$/.test(k) || !/^[0-9a-f-]{36}$/.test(String(v))) throw badRequest('A picked price is not valid'); choices[k] = String(v); }
  const waste: Record<string, number> = {};
  for (const [k, v] of Object.entries(i.waste ?? {})) { if (!/^[0-9a-f-]{36}$/.test(k)) throw badRequest('A waste % is not valid'); const n = Number(v); if (!(n >= 0 && n <= 100)) throw badRequest('Waste: 0 to 100 %'); waste[k] = r4(n); }
  const r = (await ctx.db.query(`INSERT INTO article_costing(style_id, direct, indirect, distributor, retailer, notes, updated_by, choices, waste) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
      ON CONFLICT (style_id) DO UPDATE SET direct=EXCLUDED.direct, indirect=EXCLUDED.indirect, distributor=EXCLUDED.distributor, retailer=EXCLUDED.retailer, notes=EXCLUDED.notes, choices=EXCLUDED.choices, waste=EXCLUDED.waste, updated_by=EXCLUDED.updated_by, updated_at=now(), version=article_costing.version+1 RETURNING *`,
    [i.styleId, JSON.stringify(direct), JSON.stringify(indirect), JSON.stringify(distributor), JSON.stringify(retailer), i.notes?.trim() || null, ctx.actor.id, JSON.stringify(choices), JSON.stringify(waste)])).rows[0];
  await audit(ctx, { action: 'costing.save', entityType: 'product_style', entityId: i.styleId, before: cur ? { direct: cur.direct, indirect: cur.indirect, distributor: cur.distributor, retailer: cur.retailer } : null, after: { direct, indirect, distributor, retailer } });
  return r;
}
