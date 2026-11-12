import type { Ctx } from '../core/command.js';
import { govern, label, fieldsOf, type Meta } from '../core/governance.js';
import type { Db } from '../db/pool.js';
import { assertCan, assertIndependent, can } from '../core/permissions.js';
import { audit, emit } from '../core/audit.js';
import { badRequest, invalidState, notFound, staleVersion } from '../core/errors.js';
import { lineAmount, qAdd } from '../core/qty.js';

const ANY = { anySite: true } as const; // master data is company-level

// ───────────────────────── M02 Items & variants ─────────────────────────

export async function createItem(ctx: Ctx, i: {
  code: string; name: string; kind: string; stockUnit: string; tracking?: string; parentId?: string | null; attributes?: object;
}) {
  await assertCan(ctx.db, ctx.actor.id, 'item.create', ANY);
  if (!(await ctx.db.query('SELECT 1 FROM unit WHERE code=$1', [i.stockUnit])).rowCount) throw badRequest(`Unknown unit ${i.stockUnit}`);
  if (i.parentId && !(await ctx.db.query('SELECT 1 FROM item WHERE id=$1', [i.parentId])).rowCount) throw notFound('Parent style');
  const r = await ctx.db.query(
    `INSERT INTO item(code, name, kind, stock_unit, tracking, parent_id, attributes, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
    [i.code, i.name, i.kind, i.stockUnit, i.tracking ?? 'LOT', i.parentId ?? null, JSON.stringify(i.attributes ?? {}), ctx.actor.id]);
  await audit(ctx, { action: 'item.create', entityType: 'item', entityId: r.rows[0].id, after: r.rows[0] });
  return r.rows[0];
}

async function loadItem(db: Db, id: string, expectedVersion?: number) {
  const it = (await db.query('SELECT * FROM item WHERE id=$1 FOR UPDATE', [id])).rows[0];
  if (!it) throw notFound('Item');
  if (expectedVersion !== undefined && it.version !== expectedVersion) throw staleVersion(expectedVersion, it.version);
  return it;
}

export async function submitItem(ctx: Ctx, i: { itemId: string; expectedVersion: number }) {
  await assertCan(ctx.db, ctx.actor.id, 'item.submit', ANY);
  const it = await loadItem(ctx.db, i.itemId, i.expectedVersion);
  if (it.status !== 'draft') throw invalidState(`Item is ${it.status}; only drafts can be submitted`);
  const r = await ctx.db.query(`UPDATE item SET status='submitted', version=version+1 WHERE id=$1 RETURNING *`, [i.itemId]);
  await audit(ctx, { action: 'item.submit', entityType: 'item', entityId: i.itemId, before: { status: it.status }, after: { status: 'submitted' } });
  return r.rows[0];
}

async function approveItemNow(ctx: Ctx, i: { itemId: string; expectedVersion: number }) {
  await assertCan(ctx.db, ctx.actor.id, 'item.approve', ANY);
  const it = await loadItem(ctx.db, i.itemId, i.expectedVersion);
  if (it.status !== 'submitted') throw invalidState(`Item is ${it.status}; only submitted items can be approved`);
  assertIndependent(ctx.actor.id, it.created_by, 'item');
  const r = await ctx.db.query(`UPDATE item SET status='active', approved_by=$2, version=version+1 WHERE id=$1 RETURNING *`, [i.itemId, ctx.actor.id]);
  await audit(ctx, { action: 'item.approve', entityType: 'item', entityId: i.itemId, before: { status: it.status }, after: { status: 'active' } });
  await emit(ctx, { type: 'item.released', entityType: 'item', entityId: i.itemId, version: r.rows[0].version, payload: { code: it.code } });
  return r.rows[0];
}

// ───────────────────────── M03 Partners ─────────────────────────

export async function createPartner(ctx: Ctx, i: {
  code: string; name: string; isVendor?: boolean; isSubcontractor?: boolean; isCustomer?: boolean; gstin?: string; bankAccount?: string;
}) {
  await assertCan(ctx.db, ctx.actor.id, 'partner.create', ANY);
  const dup = await ctx.db.query(`SELECT code FROM partner WHERE lower(name)=lower($1) OR ($2::text IS NOT NULL AND gstin=$2)`, [i.name, i.gstin ?? null]);
  if (dup.rowCount) throw badRequest(`Possible duplicate partner: ${dup.rows[0].code}`);
  const r = await ctx.db.query(
    `INSERT INTO partner(code, name, is_vendor, is_subcontractor, is_customer, gstin, bank_account, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id, code, name, status, version`,
    [i.code, i.name, !!i.isVendor, !!i.isSubcontractor, !!i.isCustomer, i.gstin ?? null, i.bankAccount ?? null, ctx.actor.id]);
  await audit(ctx, { action: 'partner.create', entityType: 'partner', entityId: r.rows[0].id, after: { ...r.rows[0] } });
  return r.rows[0];
}

async function loadPartner(db: Db, id: string, expectedVersion?: number) {
  const p = (await db.query('SELECT * FROM partner WHERE id=$1 FOR UPDATE', [id])).rows[0];
  if (!p) throw notFound('Partner');
  if (expectedVersion !== undefined && p.version !== expectedVersion) throw staleVersion(expectedVersion, p.version);
  return p;
}

export async function submitPartner(ctx: Ctx, i: { partnerId: string; expectedVersion: number }) {
  await assertCan(ctx.db, ctx.actor.id, 'partner.submit', ANY);
  const p = await loadPartner(ctx.db, i.partnerId, i.expectedVersion);
  if (p.status !== 'draft') throw invalidState(`Partner is ${p.status}`);
  const r = await ctx.db.query(`UPDATE partner SET status='verification', version=version+1 WHERE id=$1 RETURNING id, status, version`, [i.partnerId]);
  await audit(ctx, { action: 'partner.submit', entityType: 'partner', entityId: i.partnerId, before: { status: p.status }, after: { status: 'verification' } });
  return r.rows[0];
}

/** Finance independently verifies bank details (blueprint M03 step 03). */
export async function verifyPartnerBank(ctx: Ctx, i: { partnerId: string; expectedVersion: number }) {
  await assertCan(ctx.db, ctx.actor.id, 'partner.bank.approve', ANY);
  const p = await loadPartner(ctx.db, i.partnerId, i.expectedVersion);
  if (p.status !== 'verification') throw invalidState(`Partner is ${p.status}; bank verification happens in 'verification'`);
  assertIndependent(ctx.actor.id, p.created_by, 'partner');
  const r = await ctx.db.query(`UPDATE partner SET bank_verified_by=$2, version=version+1 WHERE id=$1 RETURNING id, status, version`, [i.partnerId, ctx.actor.id]);
  await audit(ctx, { action: 'partner.bank.verify', entityType: 'partner', entityId: i.partnerId });
  return r.rows[0];
}

async function approvePartnerNow(ctx: Ctx, i: { partnerId: string; expectedVersion: number }) {
  await assertCan(ctx.db, ctx.actor.id, 'partner.trade.approve', ANY);
  const p = await loadPartner(ctx.db, i.partnerId, i.expectedVersion);
  if (p.status !== 'verification') throw invalidState(`Partner is ${p.status}`);
  assertIndependent(ctx.actor.id, p.created_by, 'partner');
  if (p.bank_account && !p.bank_verified_by) throw invalidState('Bank details must be verified by finance before activation');
  const r = await ctx.db.query(`UPDATE partner SET status='active', approved_by=$2, version=version+1 WHERE id=$1 RETURNING id, status, version`, [i.partnerId, ctx.actor.id]);
  await audit(ctx, { action: 'partner.approve', entityType: 'partner', entityId: i.partnerId, before: { status: p.status }, after: { status: 'active' } });
  await emit(ctx, { type: 'partner.activated', entityType: 'partner', entityId: i.partnerId, version: r.rows[0].version, payload: { code: p.code } });
  return r.rows[0];
}

/** Bank fields are masked unless the viewer holds partner.bank.view. */
export async function getPartner(db: Db, userId: string, partnerId: string) {
  if (!(await can(db, userId, 'partner.view', ANY))) throw notFound('Partner');
  const p = (await db.query('SELECT * FROM partner WHERE id=$1', [partnerId])).rows[0];
  if (!p) throw notFound('Partner');
  if (!(await can(db, userId, 'partner.bank.view', ANY))) p.bank_account = p.bank_account ? '••••' + String(p.bank_account).slice(-4) : null;
  return p;
}

// ───────────────────────── M04 Rates ─────────────────────────

/**
 * Propose a rate. kind 'purchase' (default): a purchase vendor's price for a material. kind 'job': a sub-contracting vendor's price
 * for a process (dyeing, compacting…) on a material. On a base material the rate covers all its colours; on a colour, that colour only.
 * Rates run from a date, optionally to a date. A different person approves it.
 */
export async function proposeRate(ctx: Ctx, i: { partnerId: string; itemId?: string | null; styleId?: string | null; rate: string; effectiveFrom: string; effectiveTo?: string | null; minQty?: string; kind?: 'purchase' | 'job'; process?: string; quoteRef?: string; note?: string }) {
  await assertCan(ctx.db, ctx.actor.id, 'rate.propose', ANY);
  if (!!i.itemId === !!i.styleId) throw badRequest('Choose a material, or for stitching and cutting an article');
  const it = i.itemId ? (await ctx.db.query('SELECT stock_unit, kind, code FROM item WHERE id=$1', [i.itemId])).rows[0]
    : (await ctx.db.query(`SELECT 'PC' AS stock_unit, 'FG' AS kind, code FROM product_style WHERE id=$1`, [i.styleId])).rows[0];
  if (!it) throw notFound(i.itemId ? 'Item' : 'Article');
  const kind = i.kind ?? 'purchase';
  if (i.styleId && kind !== 'job') throw badRequest('An article has job-work rates (stitching, cutting), not purchase rates');
  if (!['purchase', 'job'].includes(kind)) throw badRequest('Rate kind: purchase or job work');
  const p = (await ctx.db.query('SELECT code, is_vendor, is_subcontractor, status FROM partner WHERE id=$1', [i.partnerId])).rows[0];
  if (!p) throw notFound('Vendor');
  if (kind === 'purchase' && !p.is_vendor) throw badRequest(`${p.code} is not a purchase vendor`);
  if (kind === 'job' && !p.is_subcontractor) throw badRequest(`${p.code} is not a sub-contracting vendor`);
  const process = kind === 'job' ? (i.process ?? '').trim() : '';
  if (kind === 'job' && !process) throw badRequest('Name the process the job-work rate is for, like Dyeing or Compacting');
  if (!/^\d{1,12}(\.\d{1,4})?$/.test(String(i.rate ?? '').trim())) throw badRequest('Rate: rupees, up to 4 decimals');
  const day = (d: string | null | undefined, what: string) => { if (!d) return null; if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || Number.isNaN(Date.parse(d))) throw badRequest(`${what}: a date, YYYY-MM-DD`); return d; };
  const from = day(i.effectiveFrom, 'From'); if (!from) throw badRequest('Say from which date the rate applies');
  const to = day(i.effectiveTo, 'To'); if (to && to < from) throw badRequest('The rate ends before it starts');
  if (i.minQty && !/^\d{1,12}(\.\d{1,4})?$/.test(i.minQty)) throw badRequest('From quantity: zero or more');
  const r = await ctx.db.query(
    `INSERT INTO rate(partner_id, item_id, unit, rate, min_qty, effective_from, effective_to, proposed_by, kind, process, quote_ref, note, style_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
    [i.partnerId, i.itemId || null, it.stock_unit, String(i.rate).trim(), i.minQty || '0', from, to, ctx.actor.id, kind, process || null, i.quoteRef?.trim() || null, i.note?.trim() || null, i.styleId || null]);
  await audit(ctx, { action: 'rate.propose', entityType: 'rate', entityId: r.rows[0].id, after: r.rows[0] });
  return r.rows[0];
}

async function approveRateNow(ctx: Ctx, i: { rateId: string }) {
  await assertCan(ctx.db, ctx.actor.id, 'rate.approve', ANY);
  const rt = (await ctx.db.query('SELECT * FROM rate WHERE id=$1 FOR UPDATE', [i.rateId])).rows[0];
  if (!rt) throw notFound('Rate');
  if (rt.status !== 'proposed') throw invalidState(`Rate is ${rt.status}`);
  assertIndependent(ctx.actor.id, rt.proposed_by, 'rate');
  // Open transactions follow the master: draft purchase orders still carrying the old rate for this vendor and material (or its colours)
  const drafts = rt.kind !== 'purchase' ? [] : (await ctx.db.query(
    `SELECT l.id, l.po_id, l.item_id, l.qty::text AS qty, l.rate::text AS rate FROM po_line l JOIN purchase_order p ON p.id=l.po_id JOIN item x ON x.id=l.item_id
      WHERE p.partner_id=$1 AND p.status='draft' AND (x.id=$2 OR x.parent_id=$2)`, [rt.partner_id, rt.item_id])).rows;
  const oldRates = new Map<string, string | null>();
  for (const l of drafts) oldRates.set(l.id, (await currentRate(ctx.db, rt.partner_id, l.item_id, l.qty))?.rate ?? null);
  // The newer approved rate ends the previous one the day before it starts; history is kept.
  await ctx.db.query(
    `UPDATE rate SET status='superseded', effective_to = LEAST(COALESCE(effective_to, $4::date - 1), $4::date - 1)
      WHERE partner_id=$1 AND item_id IS NOT DISTINCT FROM $2 AND style_id IS NOT DISTINCT FROM $8 AND kind=$5 AND process IS NOT DISTINCT FROM $6 AND min_qty=$7 AND status='approved' AND effective_from < $4::date AND id <> $3`,
    [rt.partner_id, rt.item_id, rt.id, rt.effective_from, rt.kind, rt.process, rt.min_qty, rt.style_id]);
  const r = await ctx.db.query(`UPDATE rate SET status='approved', approved_by=$2 WHERE id=$1 RETURNING *`, [i.rateId, ctx.actor.id]);
  await audit(ctx, { action: 'rate.approve', entityType: 'rate', entityId: i.rateId, after: r.rows[0] });
  // reprice only the lines whose rate came from the master (a rate typed by hand on the order is left alone)
  const touched = new Set<string>();
  for (const l of drafts) {
    const now = (await currentRate(ctx.db, rt.partner_id, l.item_id, l.qty))?.rate;
    if (now && l.rate === oldRates.get(l.id) && now !== l.rate) { await ctx.db.query('UPDATE po_line SET rate=$2 WHERE id=$1', [l.id, now]); touched.add(l.po_id); }
  }
  for (const poId of touched) {
    const ls = (await ctx.db.query('SELECT qty::text AS qty, rate::text AS rate FROM po_line WHERE po_id=$1', [poId])).rows;
    const total = ls.reduce((a, x) => qAdd(a, lineAmount(x.qty, x.rate)), '0');
    const po = (await ctx.db.query('UPDATE purchase_order SET total=$2, version=version+1 WHERE id=$1 RETURNING number', [poId, total])).rows[0];
    await audit(ctx, { action: 'po.reprice', entityType: 'purchase_order', entityId: poId, after: { number: po.number, total, rate: r.rows[0].rate }, reason: 'A new approved rate replaced the old one on this draft order' });
  }
  return { ...r.rows[0], repriced: touched.size };
}

/** Turn down a proposed rate (an approver), or take it back (the person who proposed it). */
export async function rejectRate(ctx: Ctx, i: { rateId: string; reason: string }) {
  const rt = (await ctx.db.query('SELECT * FROM rate WHERE id=$1 FOR UPDATE', [i.rateId])).rows[0];
  if (!rt) throw notFound('Rate');
  if (rt.status !== 'proposed') throw invalidState(`Rate is ${rt.status}`);
  if (rt.proposed_by !== ctx.actor.id) await assertCan(ctx.db, ctx.actor.id, 'rate.approve', ANY);
  const reason = (i.reason ?? '').trim(); if (reason.length < 3) throw badRequest('Say why');
  const r = (await ctx.db.query(`UPDATE rate SET status='rejected', reject_reason=$2 WHERE id=$1 RETURNING *`, [rt.id, reason])).rows[0];
  await audit(ctx, { action: 'rate.reject', entityType: 'rate', entityId: rt.id, after: { status: 'rejected' }, reason });
  return r;
}

/**
 * The approved purchase rate in force on a date for a quantity (best quantity band wins). A colour uses its own rate if it has one,
 * otherwise its base material's.
 */
export async function currentRate(db: Db, partnerId: string, itemId: string, qty: string, on: string = new Date().toISOString().slice(0, 10), kind: 'purchase' | 'job' = 'purchase', process?: string) {
  const r = await db.query(
    `SELECT r.* FROM rate r JOIN item x ON x.id=$2
      WHERE r.partner_id=$1 AND r.item_id IN (x.id, x.parent_id) AND r.kind=$5 AND ($6::text IS NULL OR r.process=$6) AND r.status IN ('approved','superseded')
        AND r.effective_from <= $4::date AND (r.effective_to IS NULL OR r.effective_to >= $4::date)
        AND r.min_qty <= $3::numeric
      ORDER BY (r.item_id = x.id) DESC, r.min_qty DESC, r.effective_from DESC LIMIT 1`,
    [partnerId, itemId, qty, on, kind, process ?? null]);
  return r.rows[0] ?? null;
}

// ── owner approval: these master commands wait for the owner (see core/governance.ts) ──
export const approveItem = govern('item.approve', approveItemNow, async (ctx: Ctx, i: { itemId: string; expectedVersion: number }): Promise<Meta> => ({ entityType: 'item', entityId: i.itemId, summary: `Approve material ${await label(ctx.db, 'item', i.itemId)}` }));
export const approvePartner = govern('partner.approve', approvePartnerNow, async (ctx: Ctx, i: { partnerId: string; expectedVersion: number }): Promise<Meta> => ({ entityType: 'partner', entityId: i.partnerId, summary: `Approve vendor ${await label(ctx.db, 'partner', i.partnerId)}` }));
export const approveRate = govern('rate.approve', approveRateNow, async (ctx: Ctx, i: { rateId: string }): Promise<Meta> => await (async () => { const r = (await ctx.db.query(`SELECT r.rate::text, r.unit, r.kind, r.process, r.effective_from::text AS f, COALESCE(i.code, s.code) AS code, p.name FROM rate r LEFT JOIN item i ON i.id=r.item_id LEFT JOIN product_style s ON s.id=r.style_id JOIN partner p ON p.id=r.partner_id WHERE r.id=$1`, [i.rateId])).rows[0]; return { entityType: 'rate', entityId: i.rateId, summary: r ? `Approve ${r.kind === 'job' ? r.process.toLowerCase() + ' job-work ' : ''}rate ₹${Number(r.rate)}/${r.unit} for ${r.code} from ${r.name}, from ${r.f}` : 'Approve a rate' }; })());
