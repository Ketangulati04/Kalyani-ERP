// Owner approval of masters. A master command calls defer() first: for anyone but the owner (and while the switch is on) the command
// is stored as a request and nothing changes; the owner approves it and the same command runs then, as the person who asked.
import type { Ctx } from './command.js';
import type { Db } from '../db/pool.js';
import { can } from './permissions.js';
import { audit } from './audit.js';
import { badRequest, forbidden, invalidState, notFound } from './errors.js';

const ANY = { anySite: true } as const;
type Fn = (ctx: Ctx, args: any) => Promise<unknown>; // eslint-disable-line @typescript-eslint/no-explicit-any
const REGISTRY = new Map<string, Fn>();
/** Each governed command registers itself once, so an approved request can be carried out later. */
export function governed(command: string, fn: Fn) { REGISTRY.set(command, fn); }
export type Pending = { pending: true; changeId: string; number: number; summary: string; message: string };
export const isPending = (r: unknown): r is Pending => !!r && typeof r === 'object' && (r as Pending).pending === true;

export async function ownerApprovalOn(db: Db) { return !!(await db.query('SELECT owner_approval FROM governance_setting WHERE id=1')).rows[0]?.owner_approval; }
/** Turn owner approval of masters on or off (the owner only). Seeds and tests turn it off while they build data. */
export async function setOwnerApproval(db: Db, on: boolean, by?: string) {
  await db.query('INSERT INTO governance_setting(id, owner_approval, updated_by, updated_at) VALUES (1,$1,$2,now()) ON CONFLICT (id) DO UPDATE SET owner_approval=$1, updated_by=$2, updated_at=now()', [on, by ?? null]);
}

/**
 * Call at the start of a master command. Returns null when the command should go ahead now: the owner is doing it, owner approval
 * is off, `when` is false (say, editing a draft nobody uses yet), or an approved request is being carried out.
 * Otherwise stores the request and returns a Pending, which the command returns as is.
 */
export async function defer(ctx: Ctx & { applyingChange?: boolean }, command: string, args: unknown, o: { entityType: string; entityId?: string | null; summary: string; when?: boolean }): Promise<Pending | null> {
  if (ctx.applyingChange || o.when === false) return null;
  if (!REGISTRY.has(command)) throw new Error(`Governed command ${command} is not registered`);
  if (!(await ownerApprovalOn(ctx.db))) return null;
  if (await can(ctx.db, ctx.actor.id, 'master.approve', ANY)) return null;
  const before = o.entityId ? (await ctx.db.query(`SELECT to_jsonb(t) - 'password_hash' AS j FROM ${tableOf(o.entityType)} t WHERE id=$1`, [o.entityId]).catch(() => ({ rows: [] }))).rows[0]?.j ?? null : null;
  const dup = (await ctx.db.query(`SELECT number FROM master_change WHERE status='pending' AND command=$1 AND entity_id IS NOT DISTINCT FROM $2 AND args=$3::jsonb`, [command, o.entityId ?? null, JSON.stringify(args)])).rows[0];
  if (dup) throw invalidState(`The same change is already waiting for the owner (request ${dup.number})`);
  const r = (await ctx.db.query(`INSERT INTO master_change(command, entity_type, entity_id, summary, args, before, requested_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id, number`,
    [command, o.entityType, o.entityId ?? null, o.summary, JSON.stringify(args), before ? JSON.stringify(before) : null, ctx.actor.id])).rows[0];
  await audit(ctx, { action: 'change.request', entityType: o.entityType, entityId: o.entityId ?? null, after: { command, summary: o.summary, request: Number(r.number) } });
  return { pending: true, changeId: r.id, number: Number(r.number), summary: o.summary, message: `Sent to the owner for approval (request ${r.number})` };
}
const TABLES: Record<string, string> = { item: 'item', partner: 'partner', rate: 'rate', bom: 'bom', product_style: 'product_style', material_type: 'material_type', brand: 'brand', product_category: 'product_category', colour: 'colour', partner_address: 'partner_address', partner_contact: 'partner_contact', sku: 'sku', location: 'location' };
const tableOf = (t: string) => { const x = TABLES[t]; if (!x) throw badRequest(`Unknown master ${t}`); return x; };

/** The owner approves a request: the stored command runs now, as the person who asked. If it fails, nothing changes and the request stays. */
export async function approveChange(ctx: Ctx, i: { changeId: string; note?: string }) {
  if (!(await can(ctx.db, ctx.actor.id, 'master.approve', ANY))) throw forbidden('Only the owner approves master changes');
  const ch = (await ctx.db.query('SELECT * FROM master_change WHERE id=$1 FOR UPDATE', [i.changeId])).rows[0];
  if (!ch) throw notFound('Request');
  if (ch.status !== 'pending') throw invalidState(`This request is already ${ch.status}`);
  const fn = REGISTRY.get(ch.command); if (!fn) throw invalidState(`This kind of change (${ch.command}) cannot be carried out any more`);
  const who = (await ctx.db.query('SELECT id, username FROM app_user WHERE id=$1', [ch.requested_by])).rows[0];
  const result = await fn({ ...ctx, actor: { id: who.id, username: who.username }, applyingChange: true } as Ctx, ch.args);
  const short = result && typeof result === 'object' ? Object.fromEntries(Object.entries(result as Record<string, unknown>).filter(([k, v]) => ['id', 'code', 'number', 'status', 'version'].includes(k) && v != null)) : null;
  await ctx.db.query(`UPDATE master_change SET status='approved', decided_by=$2, decided_at=now(), reason=$3, result=$4 WHERE id=$1`, [ch.id, ctx.actor.id, i.note?.trim() || null, JSON.stringify(short)]);
  await audit(ctx, { action: 'change.approve', entityType: ch.entity_type, entityId: ch.entity_id ?? (short as { id?: string } | null)?.id ?? null, after: { request: Number(ch.number), command: ch.command, summary: ch.summary } });
  return { number: Number(ch.number), status: 'approved', result: short };
}
/** The owner rejects a request (with a reason), or the person who asked withdraws it. */
export async function rejectChange(ctx: Ctx, i: { changeId: string; reason: string }) {
  const ch = (await ctx.db.query('SELECT * FROM master_change WHERE id=$1 FOR UPDATE', [i.changeId])).rows[0];
  if (!ch) throw notFound('Request');
  if (ch.status !== 'pending') throw invalidState(`This request is already ${ch.status}`);
  const owner = await can(ctx.db, ctx.actor.id, 'master.approve', ANY);
  if (!owner && ch.requested_by !== ctx.actor.id) throw forbidden('Only the owner, or the person who asked, can close this request');
  if (owner && ch.requested_by !== ctx.actor.id && !i.reason?.trim()) throw badRequest('Say why it is rejected');
  const status = owner && ch.requested_by !== ctx.actor.id ? 'rejected' : 'withdrawn';
  await ctx.db.query(`UPDATE master_change SET status=$2, decided_by=$3, decided_at=now(), reason=$4 WHERE id=$1`, [ch.id, status, ctx.actor.id, i.reason?.trim() || null]);
  await audit(ctx, { action: `change.${status === 'rejected' ? 'reject' : 'withdraw'}`, entityType: ch.entity_type, entityId: ch.entity_id, after: { request: Number(ch.number) }, reason: i.reason ?? null });
  return { number: Number(ch.number), status };
}
/** Requests: the owner sees everyone's; everyone else sees their own. */
export async function listChanges(db: Db, userId: string, f: { status?: string } = {}) {
  const owner = await can(db, userId, 'master.approve', ANY);
  const rows = (await db.query(
    `SELECT c.id, c.number::int, c.command, c.entity_type, c.entity_id, c.summary, c.args, c.before, c.status, c.requested_at, c.decided_at, c.reason, c.requested_by,
            ru.display_name AS requester, du.display_name AS decider
       FROM master_change c JOIN app_user ru ON ru.id=c.requested_by LEFT JOIN app_user du ON du.id=c.decided_by
      WHERE ($1 OR c.requested_by=$2) AND ($3::text IS NULL OR c.status=$3) ORDER BY (c.status='pending') DESC, c.requested_at DESC LIMIT 200`, [owner, userId, f.status ?? null])).rows;
  return { owner, on: await ownerApprovalOn(db), rows };
}

export type Meta = { entityType: string; entityId?: string | null; summary: string; when?: boolean };
/**
 * Wrap a master command so it asks the owner first. The command is tried in full (rights, checks, everything) and undone, so a request
 * that could never be carried out is refused at once; then it is stored. The owner's approval runs it for real, as the person who asked.
 */
export function govern<A, R>(command: string, impl: (ctx: Ctx, a: A) => Promise<R>, meta: (ctx: Ctx, a: A) => Promise<Meta>) {
  const run = async (ctx: Ctx, a: A): Promise<R> => {
    if (ctx.applyingChange) return impl(ctx, a);
    const m = await meta(ctx, a);
    if (m.when === false || !(await ownerApprovalOn(ctx.db)) || (await can(ctx.db, ctx.actor.id, 'master.approve', ANY))) return impl(ctx, a);
    await ctx.db.query('SAVEPOINT governed_try');
    try { await impl({ ...ctx, applyingChange: true }, a); } catch (e) { await ctx.db.query('ROLLBACK TO SAVEPOINT governed_try'); throw e; }
    await ctx.db.query('ROLLBACK TO SAVEPOINT governed_try');
    return (await defer({ ...ctx, applyingChange: false }, command, a, { ...m, when: true })) as unknown as R;
  };
  governed(command, (ctx, a) => impl(ctx, a as A));
  return run;
}
/** "FAB-001 · Cotton lycra jersey 180 GSM" for the summary of a request. */
export async function label(db: Db, table: 'item' | 'partner' | 'product_style' | 'material_type' | 'brand' | 'product_category' | 'colour', id: string) {
  const r = (await db.query(`SELECT code, name FROM ${table} WHERE id=$1`, [id])).rows[0];
  return r ? `${r.code} · ${r.name}` : '(unknown)';
}
const FIELD: Record<string, string> = { name: 'name', gstin: 'GSTIN', pan: 'PAN', city: 'city', state: 'state', phone: 'phone', email: 'email', paymentDays: 'payment days', notes: 'notes', bankAccount: 'bank account', vendorType: 'vendor type',
  description: 'description', hsnCode: 'HSN', gstRate: 'GST', reorderLevel: 'reorder level', attributes: 'details', purchaseFactor: 'conversion', altFactor: 'alternate conversion', purchasePack: 'pack', sizes: 'sizes', colours: 'colours', cups: 'cups',
  brandId: 'brand', categoryId: 'category', commodity: 'commodity', packing: 'packing', rate: 'rate', mrp: 'MRP', launchedOn: 'launch date', status: 'status', minStock: 'MSL', reorderQty: 'reorder qty', attrs: 'details', tracking: 'tracking', defaultUnit: 'BOM unit',
  purchaseUnit: 'purchase unit', supplies: 'supplies', vendorName: 'vendor technical name', locationId: 'default warehouse', gsm: 'GSM', width: 'width', earlyPayDiscount: 'early payment discount', earlyPayDays: 'early payment days', shippingTerms: 'shipping terms', altUnit: 'alternate unit', active: 'on/off', lines: 'contents' };
/** "name, GSTIN, payment days" from the fields a change gives. */
export const fieldsOf = (a: object) => Object.entries(a).filter(([k, v]) => FIELD[k] && v !== undefined).map(([k]) => FIELD[k]).join(', ') || 'details';

/** The owner switches approval of masters on or off. */
export async function switchOwnerApproval(ctx: Ctx, i: { on: boolean }) {
  if (!(await can(ctx.db, ctx.actor.id, 'master.approve', ANY))) throw forbidden('Only the owner can switch approval of masters on or off');
  await setOwnerApproval(ctx.db, i.on, ctx.actor.id);
  await audit(ctx, { action: 'governance.switch', entityType: 'governance_setting', entityId: null, after: { ownerApproval: i.on } });
  return { on: i.on };
}
