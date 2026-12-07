// The vendor app. A vendor's people sign in (role VEN, linked to their company in vendor_user) and see only their own company's:
//   orders: accept a released purchase order, give or change delivery dates, post progress updates, mark dispatched;
//   materials: what they supply and the current price, and ask for a price change (it goes to the company for approval);
//   courier: parcels sent for lab-dip or production-sample approval, or samples of new materials, and the company's answer;
//   messages: one conversation with the company, with images; an assistant answers simple questions straight away.
// The company side (vendor.inbox) sees every vendor's updates, parcels and messages, and answers them.
import type { Ctx } from '../core/command.js';
import type { Db } from '../db/pool.js';
import { assertCan, can } from '../core/permissions.js';
import { audit } from '../core/audit.js';
import { nextNumber } from '../core/numbering.js';
import { badRequest, forbidden, invalidState, notFound } from '../core/errors.js';
import * as admin from './admin.js';
import { QUOTE_TYPES, QUOTE_MAX } from './rates.js';

const ANY = { anySite: true } as const;
type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
export const SAMPLE_TYPES = ['Knit fabric', 'Woven fabric', 'Lace', 'Elastic', 'Tape', 'Cup / foam', 'Hooks and eyes', 'Label', 'Packing', 'Other'];
export const PURPOSES: Record<string, string> = { lab_dip: 'Lab dip for approval', production_sample: 'Production sample for approval', material_sample: 'Sample of a new material', other: 'Other' };
const IMG = ['image/jpeg', 'image/png', 'image/webp'];
const MAX = 3 * 1024 * 1024;
const day = (d: string | null | undefined, what: string) => { if (!d) return null; if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || Number.isNaN(Date.parse(d))) throw badRequest(`${what}: a date, YYYY-MM-DD`); return d; };
function image(mime?: string | null, data?: string | null) {
  if (!data) return { mime: null, data: null };
  if (!mime || !IMG.includes(mime)) throw badRequest('The picture must be a JPG, PNG or WEBP image');
  const b = data.replace(/^data:[^,]*,/, '');
  if (!/^[A-Za-z0-9+/]+=*$/.test(b)) throw badRequest('The picture could not be read');
  if ((b.length * 3) / 4 > MAX) throw badRequest('The picture is over 3 MB');
  return { mime, data: b };
}

// ───────────────────────── who is the vendor ─────────────────────────
/** The vendor company this user belongs to, or null for the company's own people. */
export async function vendorOf(db: Db, userId: string) {
  return ((await db.query('SELECT p.id, p.code, p.name, p.is_vendor, p.is_subcontractor FROM vendor_user v JOIN partner p ON p.id=v.partner_id WHERE v.user_id=$1', [userId])).rows[0] ?? null) as Row | null;
}
async function myVendor(db: Db, userId: string) {
  await assertCan(db, userId, 'vendor.portal', ANY);
  const v = await vendorOf(db, userId); if (!v) throw forbidden('This sign-in is not linked to a vendor');
  return v;
}
/** Give a vendor a sign-in for the vendor app (the administrator does this). */
export async function addVendorUser(ctx: Ctx, i: { partnerId: string; username: string; displayName: string; password: string }) {
  const p = (await ctx.db.query('SELECT id, code, is_vendor, is_subcontractor FROM partner WHERE id=$1', [i.partnerId])).rows[0];
  if (!p || (!p.is_vendor && !p.is_subcontractor)) throw notFound('Vendor');
  const u = await admin.createUser(ctx, { username: i.username, displayName: i.displayName, password: i.password });
  await admin.assignRole(ctx, { userId: u.id, roleKey: 'VEN' });
  await ctx.db.query('INSERT INTO vendor_user(user_id, partner_id) VALUES ($1,$2)', [u.id, p.id]);
  await audit(ctx, { action: 'vendor.user', entityType: 'partner', entityId: p.id, after: { username: i.username } });
  return u;
}

// ───────────────────────── orders ─────────────────────────
const VISIBLE = `('released','acknowledged','partial_receipt','completed','short_closed','closed')`;
/** The vendor's orders (released and later), with lines, what has arrived, promised dates and the update history. */
export async function vendorOrders(db: Db, userId: string, partnerId?: string) {
  let pid = partnerId;
  if (!pid) pid = (await myVendor(db, userId)).id;
  else await assertCan(db, userId, 'vendor.inbox', ANY);
  const pos = (await db.query(`SELECT id, number, status, total::text, created_at, version FROM purchase_order WHERE partner_id=$1 AND status IN ${VISIBLE} ORDER BY created_at DESC`, [pid])).rows;
  const ids = pos.map((p) => p.id);
  const lines = (await db.query(`SELECT l.id, l.po_id, l.line_no, l.qty::text, l.unit, l.rate::text, l.due_date::text, l.promised_date::text, l.received_qty::text, i.code, i.name
     FROM po_line l JOIN item i ON i.id=l.item_id WHERE l.po_id = ANY($1::uuid[]) ORDER BY l.line_no`, [ids])).rows;
  const ups = (await db.query(`SELECT u.*, a.display_name AS who FROM po_vendor_update u LEFT JOIN app_user a ON a.id=u.by_user WHERE u.po_id = ANY($1::uuid[]) ORDER BY u.at DESC`, [ids])).rows;
  return pos.map((p) => ({ ...p, lines: lines.filter((l) => l.po_id === p.id), updates: ups.filter((u) => u.po_id === p.id) }));
}
async function ownOpenPO(ctx: Ctx, poId: string) {
  const v = await myVendor(ctx.db, ctx.actor.id);
  const po = (await ctx.db.query('SELECT * FROM purchase_order WHERE id=$1 FOR UPDATE', [poId])).rows[0];
  if (!po || po.partner_id !== v.id) throw notFound('Purchase order');
  return { v, po };
}
async function setDates(ctx: Ctx, poId: string, dates: { lineId: string; date: string }[] = []) {
  const changed: { line: number; from: string | null; to: string }[] = [];
  for (const d of dates) {
    const to = day(d.date, 'Delivery date')!;
    const l = (await ctx.db.query('SELECT id, line_no, promised_date::text AS p FROM po_line WHERE id=$1 AND po_id=$2', [d.lineId, poId])).rows[0];
    if (!l) throw notFound('Order line');
    if (l.p === to) continue;
    await ctx.db.query('UPDATE po_line SET promised_date=$2 WHERE id=$1', [l.id, to]);
    changed.push({ line: l.line_no, from: l.p, to });
  }
  return changed;
}
/** Accept a released order, with the delivery date the vendor can promise for each line. */
export async function acceptPO(ctx: Ctx, i: { poId: string; dates?: { lineId: string; date: string }[]; note?: string }) {
  const { v, po } = await ownOpenPO(ctx, i.poId);
  if (po.status !== 'released') throw invalidState(po.status === 'acknowledged' ? 'This order is already accepted' : `This order is ${po.status.replace(/_/g, ' ')}`);
  const changed = await setDates(ctx, po.id, i.dates);
  await ctx.db.query(`UPDATE purchase_order SET status='acknowledged', version=version+1 WHERE id=$1`, [po.id]);
  await ctx.db.query(`INSERT INTO po_vendor_update(po_id, partner_id, kind, note, dates, by_user) VALUES ($1,$2,'accepted',$3,$4,$5)`, [po.id, v.id, i.note?.trim() || null, JSON.stringify(changed), ctx.actor.id]);
  await audit(ctx, { action: 'po.vendor_accept', entityType: 'purchase_order', entityId: po.id, after: { by: v.code, dates: changed } });
  return { number: po.number, status: 'acknowledged', dates: changed };
}
/** A progress note, new delivery dates, or "dispatched", on an order the vendor is working on. */
export async function postOrderUpdate(ctx: Ctx, i: { poId: string; note?: string; dates?: { lineId: string; date: string }[]; dispatched?: boolean }) {
  const { v, po } = await ownOpenPO(ctx, i.poId);
  if (!['released', 'acknowledged', 'partial_receipt'].includes(po.status)) throw invalidState(`This order is ${po.status.replace(/_/g, ' ')}`);
  const changed = await setDates(ctx, po.id, i.dates);
  const note = i.note?.trim() || null;
  if (!note && !changed.length && !i.dispatched) throw badRequest('Write an update, change a delivery date or mark it dispatched');
  const kind = i.dispatched ? 'dispatched' : changed.length ? 'dates' : 'update';
  const r = (await ctx.db.query(`INSERT INTO po_vendor_update(po_id, partner_id, kind, note, dates, by_user) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`, [po.id, v.id, kind, note, JSON.stringify(changed), ctx.actor.id])).rows[0];
  await audit(ctx, { action: `po.vendor_${kind}`, entityType: 'purchase_order', entityId: po.id, after: { note, dates: changed } });
  return r;
}

// ───────────────────────── materials and prices ─────────────────────────
/** What the vendor supplies: every material it has a rate for, the price in force today, and any change waiting for approval. */
export async function vendorMaterials(db: Db, userId: string) {
  const v = await myVendor(db, userId);
  return (await db.query(
    `SELECT i.id AS item_id, i.code, i.name, i.stock_unit AS unit, r.kind, r.process,
            (SELECT x.rate::text FROM rate x WHERE x.partner_id=$1 AND x.item_id=i.id AND x.kind=r.kind AND x.process IS NOT DISTINCT FROM r.process AND x.status IN ('approved','superseded')
               AND x.effective_from <= CURRENT_DATE AND (x.effective_to IS NULL OR x.effective_to >= CURRENT_DATE) ORDER BY x.min_qty, x.effective_from DESC LIMIT 1) AS current_rate,
            (SELECT json_build_object('rate', x.rate::text, 'from', x.effective_from::text, 'note', x.note) FROM rate x WHERE x.partner_id=$1 AND x.item_id=i.id AND x.kind=r.kind AND x.process IS NOT DISTINCT FROM r.process AND x.status='proposed' ORDER BY x.proposed_at DESC LIMIT 1) AS pending
       FROM (SELECT DISTINCT item_id, kind, process FROM rate WHERE partner_id=$1) r JOIN item i ON i.id=r.item_id ORDER BY i.code, r.kind, r.process NULLS FIRST`, [v.id])).rows;
}
/** Ask for a new price from a date, with a reason and optionally the quotation. It waits for the company's approval like any rate. */
export async function requestPrice(ctx: Ctx, i: { itemId: string; kind?: 'purchase' | 'job'; process?: string; rate: string; effectiveFrom: string; reason: string; quote?: { fileName: string; mime: string; dataBase64: string } }) {
  const v = await myVendor(ctx.db, ctx.actor.id);
  const kind = i.kind ?? 'purchase';
  if (kind === 'purchase' && !v.is_vendor) throw badRequest('You are set up for job work only');
  if (kind === 'job' && !v.is_subcontractor) throw badRequest('You are not set up for job work');
  if (!i.reason?.trim()) throw badRequest('Say why the price changes');
  if (!/^\d{1,12}(\.\d{1,4})?$/.test(String(i.rate ?? '').trim())) throw badRequest('Price: rupees, up to 4 decimals');
  const from = day(i.effectiveFrom, 'From'); if (!from) throw badRequest('From which date?');
  const it = (await ctx.db.query('SELECT id, stock_unit FROM item WHERE id=$1', [i.itemId])).rows[0]; if (!it) throw notFound('Material');
  const process = kind === 'job' ? (i.process ?? '').trim() : null; if (kind === 'job' && !process) throw badRequest('Which process is the price for?');
  if ((await ctx.db.query(`SELECT 1 FROM rate WHERE partner_id=$1 AND item_id=$2 AND kind=$3 AND process IS NOT DISTINCT FROM $4 AND status='proposed'`, [v.id, it.id, kind, process])).rowCount) throw invalidState('A price change for this is already waiting for approval');
  const r = (await ctx.db.query(`INSERT INTO rate(partner_id, item_id, unit, rate, effective_from, proposed_by, kind, process, note) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
    [v.id, it.id, it.stock_unit, String(i.rate).trim(), from, ctx.actor.id, kind, process, `Asked by the vendor: ${i.reason.trim()}`])).rows[0];
  if (i.quote) {
    if (!(QUOTE_TYPES as readonly string[]).includes(i.quote.mime)) throw badRequest('The quotation must be a JPG, PNG or WEBP image, or a PDF');
    const data = i.quote.dataBase64.replace(/^data:[^,]*,/, ''); const size = Math.floor((data.length * 3) / 4);
    if (!/^[A-Za-z0-9+/]+=*$/.test(data)) throw badRequest('The quotation could not be read'); if (size > QUOTE_MAX) throw badRequest('The quotation is over 3 MB');
    await ctx.db.query(`INSERT INTO rate_document(rate_id, file_name, mime, size_bytes, data, uploaded_by) VALUES ($1,$2,$3,$4,$5,$6)`, [r.id, i.quote.fileName.slice(0, 120) || 'quotation', i.quote.mime, size, data, ctx.actor.id]);
  }
  await audit(ctx, { action: 'rate.vendor_request', entityType: 'rate', entityId: r.id, after: { vendor: v.code, rate: r.rate, from } });
  return r;
}

// ───────────────────────── courier ─────────────────────────
/** Tell the company about a parcel on its way: lab dip, production sample or a new material's sample. */
export type SampleInfo = { sampleName?: string; sampleType?: string; price?: string | number | null; priceUnit?: string };
function sampleOf(purpose: string, i: SampleInfo) {
  if (purpose !== 'material_sample') return { name: null, type: null, price: null, unit: null };
  const name = (i.sampleName ?? '').trim(); if (!name) throw badRequest('Give the sample a name, e.g. "Cotton modal jersey 200 GSM"');
  const price = i.price == null || String(i.price).trim() === '' ? null : Number(i.price);
  if (price != null && !(price >= 0 && price < 1e9)) throw badRequest('Price: a number, 0 or more');
  return { name: name.slice(0, 120), type: (i.sampleType ?? '').trim().slice(0, 40) || null, price, unit: price != null ? ((i.priceUnit ?? '').trim().toUpperCase() || null) : null };
}
export async function sendParcel(ctx: Ctx, i: SampleInfo & { purpose: string; courier: string; trackingNo?: string; sentOn: string; description: string; poId?: string | null; itemId?: string | null; colour?: string; photo?: { mime: string; dataBase64: string } }) {
  const v = await myVendor(ctx.db, ctx.actor.id);
  if (!PURPOSES[i.purpose]) throw badRequest('What is in the parcel: lab dip, production sample, material sample or other');
  if (!i.courier?.trim()) throw badRequest('Which courier?'); if (!i.description?.trim()) throw badRequest('Say what is in the parcel');
  const sent = day(i.sentOn, 'Sent on')!;
  if (i.poId && !(await ctx.db.query('SELECT 1 FROM purchase_order WHERE id=$1 AND partner_id=$2', [i.poId, v.id])).rowCount) throw notFound('Purchase order');
  const ph = image(i.photo?.mime, i.photo?.dataBase64);
  const sm = sampleOf(i.purpose, i);
  const site = (await ctx.db.query('SELECT id FROM site ORDER BY code LIMIT 1')).rows[0].id;
  const number = await nextNumber(ctx, site, 'PCL');
  const r = (await ctx.db.query(`INSERT INTO vendor_parcel(number, partner_id, purpose, courier, tracking_no, sent_on, description, po_id, item_id, colour, photo_mime, photo_data, sent_by, sample_name, sample_type, price, price_unit) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING id, number, status`,
    [number, v.id, i.purpose, i.courier.trim(), i.trackingNo?.trim() || null, sent, i.description.trim(), i.poId || null, i.itemId || null, i.colour?.trim() || null, ph.mime, ph.data, ctx.actor.id, sm.name, sm.type, sm.price, sm.unit])).rows[0];
  await audit(ctx, { action: 'parcel.sent', entityType: 'vendor_parcel', entityId: r.id, after: { number, purpose: i.purpose, courier: i.courier } });
  return r;
}
/** Parcels: a vendor sees its own; the company sees all (or one vendor's). */
export async function listParcels(db: Db, userId: string, partnerId?: string) {
  const v = await vendorOf(db, userId);
  if (v) await assertCan(db, userId, 'vendor.portal', ANY); else await assertCan(db, userId, 'vendor.inbox', ANY);
  const pid = v ? v.id : partnerId ?? null;
  return (await db.query(
    `SELECT c.id, c.number, c.purpose, c.courier, c.tracking_no, c.sent_on::text, c.description, c.colour, c.status, c.response, c.photo_mime, c.created_at, c.decided_at, c.sample_name, c.sample_type, c.price::float AS price, c.price_unit,
            p.name AS vendor, po.number AS po_number, i.code AS item_code, i.name AS item_name, du.display_name AS decided_by_name, (c.photo_data IS NOT NULL) AS has_photo
       FROM vendor_parcel c JOIN partner p ON p.id=c.partner_id LEFT JOIN purchase_order po ON po.id=c.po_id LEFT JOIN item i ON i.id=c.item_id LEFT JOIN app_user du ON du.id=c.decided_by
      WHERE ($1::uuid IS NULL OR c.partner_id=$1) ORDER BY c.created_at DESC`, [pid])).rows;
}
export async function parcelPhoto(db: Db, userId: string, id: string) {
  const v = await vendorOf(db, userId);
  const r = (await db.query('SELECT partner_id, photo_mime AS mime, photo_data AS data FROM vendor_parcel WHERE id=$1', [id])).rows[0];
  if (!r || (v ? r.partner_id !== v.id : !(await can(db, userId, 'vendor.inbox', ANY)) && !(await can(db, userId, 'sample.view', ANY))) || !r.data) throw notFound('Photo');
  return { mime: r.mime as string, data: r.data as string };
}
/** The company: the parcel has arrived; then approve, reject or ask for another sample, with a comment the vendor sees. */
export async function receiveParcel(ctx: Ctx, i: { parcelId: string }) {
  await assertCan(ctx.db, ctx.actor.id, 'vendor.inbox', ANY);
  const c = (await ctx.db.query('SELECT * FROM vendor_parcel WHERE id=$1 FOR UPDATE', [i.parcelId])).rows[0]; if (!c) throw notFound('Parcel');
  if (c.status !== 'sent') throw invalidState(`This parcel is already ${c.status}`);
  await ctx.db.query(`UPDATE vendor_parcel SET status='received', received_by=$2, received_at=now() WHERE id=$1`, [c.id, ctx.actor.id]);
  await audit(ctx, { action: 'parcel.received', entityType: 'vendor_parcel', entityId: c.id });
  return { number: c.number, status: 'received' };
}
export async function decideParcel(ctx: Ctx, i: { parcelId: string; decision: 'approved' | 'rejected' | 'resubmit'; comment?: string }) {
  await assertCan(ctx.db, ctx.actor.id, 'vendor.inbox', ANY);
  const c = (await ctx.db.query('SELECT * FROM vendor_parcel WHERE id=$1 FOR UPDATE', [i.parcelId])).rows[0]; if (!c) throw notFound('Parcel');
  if (!['approved', 'rejected', 'resubmit'].includes(i.decision)) throw badRequest('Approve, reject or ask for another sample');
  if (!['sent', 'received'].includes(c.status)) throw invalidState(`This parcel is already ${c.status}`);
  if (i.decision !== 'approved' && !i.comment?.trim()) throw badRequest('Tell the vendor why');
  await ctx.db.query(`UPDATE vendor_parcel SET status=$2, response=$3, decided_by=$4, decided_at=now(), received_by=COALESCE(received_by,$4), received_at=COALESCE(received_at, now()) WHERE id=$1`, [c.id, i.decision, i.comment?.trim() || null, ctx.actor.id]);
  await ctx.db.query(`INSERT INTO vendor_message(partner_id, side, author_id, body) VALUES ($1,'company',$2,$3)`,
    [c.partner_id, ctx.actor.id, `${c.number} (${PURPOSES[c.purpose].toLowerCase()}): ${i.decision === 'approved' ? 'approved' : i.decision === 'rejected' ? 'rejected' : 'please send another sample'}${i.comment?.trim() ? ' — ' + i.comment.trim() : ''}`]);
  await audit(ctx, { action: `parcel.${i.decision}`, entityType: 'vendor_parcel', entityId: c.id, after: { comment: i.comment ?? null } });
  return { number: c.number, status: i.decision };
}

// ───────────────────────── messages and the assistant ─────────────────────────
/** Simple questions the assistant answers from the vendor's own data; anything else waits for a person. */
async function botAnswer(db: Db, partnerId: string, text: string): Promise<string | null> {
  const t = text.toLowerCase();
  const inr = (v: string | number) => '₹' + Number(v).toLocaleString('en-IN', { maximumFractionDigits: 2 });
  const po = t.match(/\b(?:po|order)[\s#-]*([a-z]*-?[a-z]*-?0*(\d{1,6}))\b/);
  if (po) {
    const r = (await db.query(`SELECT number, status, (SELECT min(COALESCE(promised_date, due_date))::text FROM po_line WHERE po_id=p.id) AS due FROM purchase_order p WHERE partner_id=$1 AND status IN ${VISIBLE} AND regexp_replace(number,'^.*-0*','') = $2`, [partnerId, po[2]])).rows[0];
    if (r) return `${r.number} is ${r.status.replace(/_/g, ' ').replace('acknowledged', 'accepted')}${r.due ? `, first delivery ${r.due}` : ''}.`;
  }
  if (/\b(pending|open|my) (orders?|pos?)\b|\borders?\b.*\b(pending|open)\b|\bwhat.*(order|po)/.test(t)) {
    const r = (await db.query(`SELECT number, status FROM purchase_order WHERE partner_id=$1 AND status IN ('released','acknowledged','partial_receipt') ORDER BY created_at`, [partnerId])).rows;
    return r.length ? `Open orders: ${r.map((x) => `${x.number} (${x.status === 'released' ? 'waiting for you to accept' : x.status === 'acknowledged' ? 'accepted' : 'part received'})`).join(', ')}.` : 'You have no open orders right now.';
  }
  if (/\b(price|rate)s?\b/.test(t)) {
    const r = (await db.query(`SELECT DISTINCT ON (r.item_id, r.kind, r.process) i.code, i.name, r.process, r.rate::text, r.unit FROM rate r JOIN item i ON i.id=r.item_id WHERE r.partner_id=$1 AND r.status IN ('approved','superseded')
       AND r.effective_from <= CURRENT_DATE AND (r.effective_to IS NULL OR r.effective_to >= CURRENT_DATE) ORDER BY r.item_id, r.kind, r.process, r.effective_from DESC`, [partnerId])).rows;
    const hit = r.filter((x) => t.includes(x.code.toLowerCase()) || x.name.toLowerCase().split(/[ ,]+/).some((w: string) => w.length > 3 && t.includes(w)));
    const show = (hit.length ? hit : r).slice(0, 6);
    return show.length ? `Current prices: ${show.map((x) => `${x.code} ${x.name}${x.process ? ' (' + x.process.toLowerCase() + ')' : ''} ${inr(x.rate)}/${x.unit}`).join('; ')}. To change one, use Materials and prices.` : 'There are no agreed prices with you yet.';
  }
  if (/\b(parcel|sample|lab ?dip|courier)s?\b/.test(t)) {
    const r = (await db.query(`SELECT number, purpose, status FROM vendor_parcel WHERE partner_id=$1 ORDER BY created_at DESC LIMIT 5`, [partnerId])).rows;
    return r.length ? `Your latest parcels: ${r.map((x) => `${x.number} ${PURPOSES[x.purpose].toLowerCase()}: ${x.status === 'resubmit' ? 'please send another' : x.status}`).join('; ')}.` : 'No parcels yet. Use Courier to tell us about one.';
  }
  if (/^(hi|hello|help|namaste)\b|\bwhat can you\b/.test(t)) return 'Hello. I can tell you about your open orders ("pending orders", "status of PO 3"), your prices ("price of elastic"), and your parcels ("my samples"). Anything else goes to our team, who reply here.';
  return null;
}
/** Post in a vendor's conversation: the vendor in its own, the company in any. The assistant answers simple vendor questions. */
export async function postMessage(ctx: Ctx, i: { partnerId?: string; body?: string; image?: { mime: string; dataBase64: string } }) {
  const v = await vendorOf(ctx.db, ctx.actor.id);
  let pid: string;
  if (v) { await assertCan(ctx.db, ctx.actor.id, 'vendor.portal', ANY); pid = v.id; }
  else { await assertCan(ctx.db, ctx.actor.id, 'vendor.inbox', ANY); if (!i.partnerId) throw badRequest('Which vendor?'); pid = i.partnerId; }
  const body = (i.body ?? '').trim().slice(0, 2000); const im = image(i.image?.mime, i.image?.dataBase64);
  if (!body && !im.data) throw badRequest('Write a message or add a picture');
  const m = (await ctx.db.query(`INSERT INTO vendor_message(partner_id, side, author_id, body, image_mime, image_data, read_by_company, read_by_vendor) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id, created_at`,
    [pid, v ? 'vendor' : 'company', ctx.actor.id, body, im.mime, im.data, !v, !!v])).rows[0];
  let bot: string | null = null;
  if (v && body) {
    bot = await botAnswer(ctx.db, pid, body);
    const reply = bot ?? 'Thanks. I have passed this to our team; they will reply here.';
    await ctx.db.query(`INSERT INTO vendor_message(partner_id, side, body, read_by_vendor, read_by_company) VALUES ($1,'bot',$2,false,$3)`, [pid, reply, !!bot]);
  }
  return { id: m.id, answered: !!bot };
}
/** One conversation, oldest first; reading it marks it read for the side that reads. Images come as small references. */
export async function thread(db: Db, userId: string, partnerId?: string) {
  const v = await vendorOf(db, userId);
  let pid: string;
  if (v) { await assertCan(db, userId, 'vendor.portal', ANY); pid = v.id; } else { await assertCan(db, userId, 'vendor.inbox', ANY); if (!partnerId) throw badRequest('Which vendor?'); pid = partnerId; }
  const rows = (await db.query(`SELECT m.id, m.side, m.body, m.image_mime, (m.image_data IS NOT NULL) AS has_image, m.created_at, u.display_name AS who FROM vendor_message m LEFT JOIN app_user u ON u.id=m.author_id WHERE m.partner_id=$1 ORDER BY m.id`, [pid])).rows;
  await db.query(v ? 'UPDATE vendor_message SET read_by_vendor=true WHERE partner_id=$1 AND NOT read_by_vendor' : 'UPDATE vendor_message SET read_by_company=true WHERE partner_id=$1 AND NOT read_by_company', [pid]);
  return rows;
}
export async function messageImage(db: Db, userId: string, id: string) {
  const v = await vendorOf(db, userId);
  const r = (await db.query('SELECT partner_id, image_mime AS mime, image_data AS data FROM vendor_message WHERE id=$1', [id])).rows[0];
  if (!r || (v ? r.partner_id !== v.id : !(await can(db, userId, 'vendor.inbox', ANY))) || !r.data) throw notFound('Picture');
  return { mime: r.mime as string, data: r.data as string };
}

// ───────────────────────── the company's inbox ─────────────────────────
/** Every vendor with unread messages, order updates not yet seen and parcels waiting for an answer. */
export async function inbox(db: Db, userId: string) {
  if (!(await can(db, userId, 'vendor.inbox', ANY))) return null;
  const vendors = (await db.query(
    `SELECT p.id, p.code, p.name, p.is_vendor, p.is_subcontractor,
            (SELECT count(*) FROM vendor_message m WHERE m.partner_id=p.id AND NOT m.read_by_company)::int AS unread,
            (SELECT max(created_at) FROM vendor_message m WHERE m.partner_id=p.id) AS last_message,
            (SELECT count(*) FROM po_vendor_update u WHERE u.partner_id=p.id AND u.seen_at IS NULL)::int AS updates,
            (SELECT count(*) FROM vendor_parcel c WHERE c.partner_id=p.id AND c.status IN ('sent','received'))::int AS parcels,
            EXISTS (SELECT 1 FROM vendor_user vu WHERE vu.partner_id=p.id) AS has_app
       FROM partner p WHERE p.is_vendor OR p.is_subcontractor ORDER BY (SELECT count(*) FROM vendor_message m WHERE m.partner_id=p.id AND NOT m.read_by_company) DESC, p.name`)).rows;
  const updates = (await db.query(
    `SELECT u.id, u.kind, u.note, u.dates, u.at, u.seen_at, po.number, po.id AS po_id, p.name AS vendor, a.display_name AS who FROM po_vendor_update u JOIN purchase_order po ON po.id=u.po_id JOIN partner p ON p.id=u.partner_id
       LEFT JOIN app_user a ON a.id=u.by_user ORDER BY u.at DESC LIMIT 40`)).rows;
  return { vendors, updates };
}
export async function markUpdatesSeen(ctx: Ctx) {
  await assertCan(ctx.db, ctx.actor.id, 'vendor.inbox', ANY);
  const r = await ctx.db.query('UPDATE po_vendor_update SET seen_by=$1, seen_at=now() WHERE seen_at IS NULL', [ctx.actor.id]);
  return { seen: r.rowCount ?? 0 };
}

/** The company records a new-material sample a vendor handed over or emailed (no courier): it arrives as received, waiting for a decision. */
export async function recordSample(ctx: Ctx, i: SampleInfo & { partnerId: string; remarks?: string; photo?: { mime: string; dataBase64: string } }) {
  if (!(await can(ctx.db, ctx.actor.id, 'sample.manage', ANY))) await assertCan(ctx.db, ctx.actor.id, 'vendor.inbox', ANY);
  if (!(await ctx.db.query('SELECT 1 FROM partner WHERE id=$1 AND (is_vendor OR is_subcontractor)', [i.partnerId])).rowCount) throw notFound('Vendor');
  const sm = sampleOf('material_sample', i); const ph = image(i.photo?.mime, i.photo?.dataBase64);
  const site = (await ctx.db.query('SELECT id FROM site ORDER BY code LIMIT 1')).rows[0].id;
  const number = await nextNumber(ctx, site, 'PCL');
  const r = (await ctx.db.query(`INSERT INTO vendor_parcel(number, partner_id, purpose, courier, sent_on, description, photo_mime, photo_data, sent_by, status, received_by, received_at, sample_name, sample_type, price, price_unit)
    VALUES ($1,$2,'material_sample','By hand',CURRENT_DATE,$3,$4,$5,$6,'received',$6,now(),$7,$8,$9,$10) RETURNING id, number, status`,
    [number, i.partnerId, (i.remarks ?? '').trim() || sm.name, ph.mime, ph.data, ctx.actor.id, sm.name, sm.type, sm.price, sm.unit])).rows[0];
  await audit(ctx, { action: 'parcel.sample.recorded', entityType: 'vendor_parcel', entityId: r.id, after: { number, sample: sm.name, price: sm.price } });
  return r;
}
