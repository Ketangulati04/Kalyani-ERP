// Master approvals: the owner approves or rejects every master change made by someone else; others follow their own requests.
import { html, type Raw } from './lib.js';
import { S, uid, read, act, head, R } from './ctx.js';
import * as gov from '../src/core/governance.js';
import * as bom from '../src/domain/bom.js';
import * as rates from '../src/domain/rates.js';
import * as masters from '../src/domain/masters.js';
import * as md from '../src/domain/master-data.js';
import { money } from './lib.js';
import { can } from '../src/core/permissions.js';
import { when } from './lib.js';

const ANY = { anySite: true } as const;
type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const st = { status: 'pending' as string, open: '' as string };
const TONE: Record<string, string> = { pending: 'warn', approved: 'ok', rejected: 'bad', withdrawn: 'neutral' };

const FG = new Set(['product_style', 'sku', 'sku_pack', 'brand', 'product_category', 'colour']);
type Scope = 'fg' | 'bom' | 'other' | 'fgrate' | 'vendor';
const num = (v: unknown) => (v == null || v === '' ? null : Number(v));
/** An article change that moves its WSP or MRP: these go to the FG rate tab. */
const priceChange = (r: Row) => r.entity_type === 'product_style' && r.before && r.args && ((r.args.rate !== undefined && num(r.args.rate) !== num(r.before.rate)) || (r.args.mrp !== undefined && num(r.args.mrp) !== num(r.before.mrp)));
const inScope = (t: string, k: Scope, r?: Row) => (k === 'fg' ? FG.has(t) && !(r && priceChange(r)) : k === 'bom' ? t === 'bom' : k === 'fgrate' ? !!r && priceChange(r) : k === 'vendor' ? t === 'partner' || t === 'partner_address' || t === 'partner_contact' : !FG.has(t) && t !== 'bom' && t !== 'rate' && !t.startsWith('partner'));

/** The owner's master requests of one kind: finished goods, BOM approvals, or every other master. */
async function changes(k: Scope) {
  const d = await read((db) => gov.listChanges(db, uid(), { status: st.status || undefined }));
  const rows = (d.rows as Row[]).filter((r) => inScope(r.entity_type, k, r));
  const sw = d.owner ? html`<button class="${d.on ? '' : 'primary'}" data-act="ap-switch" data-id="${d.on ? 'off' : 'on'}">${d.on ? 'Switch approval off' : 'Switch approval on'}</button>` : undefined;
  const filt = html`<div class="row">${['pending', 'approved', 'rejected', 'withdrawn', ''].map((s) => html`<button class="sm ${st.status === s ? 'primary' : 'ghost'}" data-act="ap-filter" data-id="${s}">${s || 'all'}</button> `)}</div>`;
  const table = rows.length ? html`<div class="scroll"><table class="mini"><thead><tr><th>#</th><th>Change</th><th>Asked by</th><th>When</th><th>State</th><th></th></tr></thead><tbody>${rows.map((r) => html`<tr>
    <td class="mono">${r.number}</td><td>${r.summary}${r.reason ? html`<br><small class="muted">${r.reason}</small>` : ''}</td><td>${r.requester}</td><td><small>${when(r.requested_at)}</small></td>
    <td><span class="chip ${TONE[r.status] ?? 'neutral'}">${r.status}</span>${r.decider ? html`<br><small>${r.decider}</small>` : ''}</td>
    <td>${r.status !== 'pending' ? '' : d.owner ? html`<button class="sm primary" data-act="ap-ok" data-id="${r.id}">Approve</button> <button class="sm" data-act="ap-no" data-id="${r.id}">Reject</button>` : r.requested_by === uid() ? html`<button class="sm" data-act="ap-back" data-id="${r.id}">Withdraw</button>` : ''}</td></tr>`)}</tbody></table></div>` : html`<p class="empty">Nothing here.</p>`;
  return { d, sw, body: html`${filt}${table}` };
}

/** Finished goods master: new articles, SKUs, packs, brands, categories and colours, and changes to them. */
export async function fgApprovalsView(): Promise<Raw> {
  const { d, sw, body } = await changes('fg');
  return html`${head('FG master approvals', d.owner ? `New articles, SKUs, packs, brands, categories and colours, and changes to them, made by someone else. Old values stay in use until you approve. Approval is ${d.on ? 'on' : 'off'}.` : 'Your finished goods master changes waiting for the owner, and what was decided.', sw)}
  <section class="card">${body}</section>`;
}

/** WSP and MRP changes of articles, old and new side by side. */
export async function fgRateApprovalsView(): Promise<Raw> {
  const d = await read((db) => gov.listChanges(db, uid(), { status: st.status || undefined }));
  const rows = (d.rows as Row[]).filter(priceChange);
  const pct = (a: number | null, b: number | null) => (a && b != null ? html` <small class="${b > a ? 'bad-t' : 'ok-t'}">${b > a ? '+' : ''}${(((b - a) / a) * 100).toFixed(1)}%</small>` : '');
  const cell = (a: unknown, b: unknown) => num(a) === num(b) ? html`${num(b) != null ? money(String(b)) : '–'}` : html`<s class="muted">${num(a) != null ? money(String(a)) : '–'}</s> → <b>${num(b) != null ? money(String(b)) : '–'}</b>${pct(num(a), num(b))}`;
  const filt = html`<div class="row">${['pending', 'approved', 'rejected', 'withdrawn', ''].map((x) => html`<button class="sm ${st.status === x ? 'primary' : 'ghost'}" data-act="ap-filter" data-id="${x}">${x || 'all'}</button> `)}</div>`;
  return html`${head('FG rate approval', d.owner ? 'Changes to the WSP and MRP of articles made by someone else. The old prices stay in use until you approve.' : 'Your WSP and MRP changes waiting for the owner, and what was decided.')}
  <section class="card">${filt}${rows.length ? html`<div class="scroll"><table class="mini"><thead><tr><th>#</th><th>Article</th><th class="r">WSP</th><th class="r">MRP</th><th>Asked by</th><th>When</th><th>State</th><th></th></tr></thead><tbody>${rows.map((r) => html`<tr>
    <td class="mono">${r.number}</td><td><b class="mono">${r.before.code}</b><br><small>${r.before.name}</small></td><td class="r">${cell(r.before.rate, r.args.rate ?? r.before.rate)}</td><td class="r">${cell(r.before.mrp, r.args.mrp ?? r.before.mrp)}</td>
    <td>${r.requester}</td><td><small>${when(r.requested_at)}</small></td><td><span class="chip ${TONE[r.status] ?? 'neutral'}">${r.status}</span>${r.reason ? html`<br><small class="muted">${r.reason}</small>` : ''}</td>
    <td>${r.status !== 'pending' ? '' : d.owner ? html`<button class="sm primary" data-act="ap-ok" data-id="${r.id}">Approve</button> <button class="sm" data-act="ap-no" data-id="${r.id}">Reject</button>` : r.requested_by === uid() ? html`<button class="sm" data-act="ap-back" data-id="${r.id}">Withdraw</button>` : ''}</td></tr>`)}</tbody></table></div>` : html`<p class="empty">No WSP or MRP change here.</p>`}</section>`;
}

/** Purchase rates or sub-contracting (job-work) rates waiting for approval: the new rate beside the one in force, approve or reject. */
async function rateApprovals(kind: 'purchase' | 'job'): Promise<Raw> {
  const title = kind === 'job' ? 'Sub-contracting rate approval' : 'Purchase rate approval';
  const d = await read(async (db) => {
    const all = await rates.listRates(db, uid(), { kind }) as Row[] | null; if (!all) return null;
    const ch = await gov.listChanges(db, uid(), { status: 'pending' });
    return { all, ch, approve: await can(db, uid(), 'rate.approve', ANY) };
  });
  if (!d) return html`${head(title, 'Rates waiting for approval.')}<section class="card"><p class="empty">Your role cannot see vendor rates.</p></section>`;
  const same = (a: Row, b: Row) => a.partner_id === b.partner_id && (a.item_id ?? '') === (b.item_id ?? '') && (a.style_id ?? '') === (b.style_id ?? '') && (a.process ?? '') === (b.process ?? '');
  const ids = new Set(d.all.map((r) => r.id as string));
  const owner = (d.ch.rows as Row[]).filter((c) => c.entity_type === 'rate' && ids.has(c.entity_id));
  const waitingOwner = new Set(owner.map((c) => c.entity_id as string));
  const waiting = d.all.filter((r) => r.status === 'proposed');
  const recent = d.all.filter((r) => r.status === 'rejected' || (r.status !== 'proposed' && r.approver)).sort((a, b) => String(b.proposed_at).localeCompare(String(a.proposed_at))).slice(0, 8);
  const line = (r: Row) => { const old = d.all.find((x) => x.id !== r.id && x.in_force && same(x, r)); const a = old ? Number(old.rate) : null, b = Number(r.rate);
    return html`<tr><td>${r.vendor}<br><small class="mono">${r.vendor_code}</small></td><td><b class="mono">${r.item_code}</b><br><small>${r.item_name}</small>${kind === 'job' ? html`<br><span class="chip warn">${r.process}</span>` : ''}</td>
      <td class="r">${old ? money(old.rate) : html`<small class="muted">none</small>`}</td><td class="r"><b>${money(r.rate)}</b> / ${r.unit}${a ? html`<br><small class="${b > a ? 'bad-t' : 'ok-t'}">${b > a ? '+' : ''}${(((b - a) / a) * 100).toFixed(1)}%</small>` : ''}</td>
      <td>${r.effective_from}</td><td><small>${r.proposer ?? ''}</small>${r.quote_ref ? html`<br><small>Ref ${r.quote_ref}</small>` : ''}</td>
      <td>${waitingOwner.has(r.id) ? html`<span class="chip warn">Approved, waiting for the owner</span>` : d.approve && r.proposed_by !== uid() ? html`<button class="sm primary" data-act="ar-ok" data-id="${r.id}">Approve</button> <button class="sm" data-act="ar-no" data-id="${r.id}">Reject</button>`
        : r.proposed_by === uid() ? html`<small class="muted">someone else approves</small> <button class="sm ghost" data-act="ar-no" data-id="${r.id}">Withdraw</button>` : html`<small class="muted">waiting for an approver</small>`}</td></tr>`; };
  return html`${head(title, kind === 'job' ? 'Stitching, cutting, dyeing and other job-work rates proposed by someone and waiting for an approver. With owner approval on, an approval by anyone but the owner then waits for the owner below.' : 'Vendors\' material prices proposed by a buyer and waiting for an approver. The new rate is shown beside the one in force now. With owner approval on, an approval then waits for the owner below.')}
    <section class="card"><h2>Waiting (${waiting.length})</h2>${waiting.length ? html`<div class="scroll"><table class="mini"><thead><tr><th>Vendor</th><th>${kind === 'job' ? 'Material or article' : 'Material'}</th><th class="r">In force now</th><th class="r">New rate</th><th>From</th><th>Proposed by</th><th></th></tr></thead><tbody>${waiting.map(line)}</tbody></table></div>` : html`<p class="empty">No rate is waiting.</p>`}</section>
    ${owner.length ? html`<section class="card"><h2>${d.ch.owner ? 'Waiting for you (owner)' : 'Waiting for the owner'}</h2><table class="mini"><tbody>${owner.map((c) => html`<tr><td class="mono">${c.number}</td><td>${c.summary}</td><td>${c.requester}</td><td>${d.ch.owner ? html`<button class="sm primary" data-act="ap-ok" data-id="${c.id}">Approve</button> <button class="sm" data-act="ap-no" data-id="${c.id}">Reject</button>` : ''}</td></tr>`)}</tbody></table></section>` : ''}
    <section class="card"><h2>Latest decisions</h2>${recent.length ? html`<ul class="timeline">${recent.map((r) => html`<li><b>${r.status === 'rejected' ? 'Rejected' : 'Approved'}</b> · ${r.vendor} · <span class="mono">${r.item_code}</span>${r.process ? ' ' + r.process.toLowerCase() : ''} ${money(r.rate)}/${r.unit} <small>${r.status === 'rejected' ? r.reject_reason ?? '' : 'by ' + (r.approver ?? '')}</small></li>`)}</ul>` : html`<p class="empty">Nothing yet.</p>`}</section>`;
}
export const purchaseRateApprovalsView = () => rateApprovals('purchase');
export const jobRateApprovalsView = () => rateApprovals('job');

/** New vendors waiting for bank verification and approval, and changes to vendors waiting for the owner. */
export async function vendorApprovalsView(): Promise<Raw> {
  const d = await read(async (db) => ({
    waiting: (await db.query(`SELECT p.id, p.code, p.name, p.version, p.gstin, p.supplies, p.is_vendor, p.is_subcontractor, p.bank_account IS NOT NULL AS has_bank, p.bank_verified_by IS NOT NULL AS bank_ok, p.created_by, p.created_at, u.display_name AS creator
      FROM partner p LEFT JOIN app_user u ON u.id=p.created_by WHERE p.status='verification' AND (p.is_vendor OR p.is_subcontractor) ORDER BY p.created_at`)).rows as Row[],
    bank: await can(db, uid(), 'partner.bank.approve', ANY), approve: await can(db, uid(), 'partner.trade.approve', ANY) }));
  const { d: ch, sw, body } = await changes('vendor');
  const me = uid();
  return html`${head('Vendor approval', 'New vendors sent for approval: finance verifies the bank details, then a commercial approver makes the vendor active (never the person who added it). Changes to existing vendors made by someone else wait for the owner below.', sw)}
    <section class="card"><h2>New vendors (${d.waiting.length})</h2>${d.waiting.length ? html`<div class="scroll"><table class="mini"><thead><tr><th>Vendor</th><th>Supplies</th><th>GSTIN</th><th>Added by</th><th>Bank</th><th></th></tr></thead><tbody>${d.waiting.map((p) => html`<tr>
      <td><b>${p.name}</b><br><small class="mono">${p.code}</small></td><td><small>${((p.supplies ?? []) as string[]).map((x) => md.SUPPLIES[x] ?? x).join(', ') || (p.is_subcontractor ? 'job work' : 'purchase')}</small></td><td class="mono"><small>${p.gstin ?? '–'}</small></td>
      <td><small>${p.creator ?? '–'}<br>${when(p.created_at)}</small></td>
      <td>${!p.has_bank ? html`<small class="muted">no bank details</small>` : p.bank_ok ? html`<span class="chip ok">verified</span>` : d.bank && p.created_by !== me ? html`<button class="sm" data-act="av-bank" data-id="${p.id}" data-v="${p.version}">Verify bank</button>` : html`<span class="chip warn">waiting for finance</span>`}</td>
      <td>${(ch.rows as Row[]).some((c) => c.status === 'pending' && c.entity_id === p.id) ? html`<span class="chip warn">Approved, waiting for the owner</span> ` : d.approve && p.created_by !== me && (!p.has_bank || p.bank_ok) ? html`<button class="sm primary" data-act="av-ok" data-id="${p.id}" data-v="${p.version}">Approve</button>` : p.created_by === me ? html`<small class="muted">someone else approves</small>` : !d.approve ? html`<small class="muted">waiting for an approver</small>` : ''}
        <a class="link" href="#vendors" data-act="av-open" data-id="${p.id}">Profile</a></td></tr>`)}</tbody></table></div>` : html`<p class="empty">No new vendor is waiting.</p>`}</section>
    <section class="card"><h2>${ch.owner ? 'Vendor changes waiting for you (owner)' : 'Your vendor changes waiting for the owner'}</h2>${body}</section>`;
}

/** Every other master: materials and types, vendors, rates, warehouses. */
export async function approvalsView(): Promise<Raw> {
  const { d, sw, body } = await changes('other');
  return html`${head('Other masters', d.owner ? `Materials and types and warehouses changed by someone else. Finished goods, FG rates, BOMs and vendor rates have their own tabs. Approval is ${d.on ? 'on' : 'off'}.` : 'Your master changes waiting for the owner, and what was decided.', sw)}
  <section class="card">${body}</section>`;
}

const STAGE: Record<string, string> = { CUTTING: 'Cutting', STITCHING: 'Stitching', PACKING: 'Packing' };
/** BOM approvals: versions sent for approval, what they hold, and approve or return. */
export async function bomApprovalsView(): Promise<Raw> {
  const d = await read((db) => bom.bomApprovals(db, uid())).catch(() => null);
  if (!d) return html`${head('BOM approvals', 'BOM versions waiting for approval.')}<section class="card"><p class="empty">Your role cannot see BOMs.</p></section>`;
  const me = uid();
  const card = (b: Row) => { const o = st.open === b.id; const lines = (b.lines ?? []) as Row[]; const own = b.created_by === me || b.submitted_by === me;
    return html`<section class="card"><div class="row between"><div><h2><span class="mono">${b.code}</span> · ${b.name} <span class="chip warn">v${b.version} waiting</span></h2>
      <small>${b.active_version ? `Replaces v${b.active_version}, which stays in use until this is approved` : 'First BOM of this article'} · made by ${b.creator ?? '–'}${b.submitter ? `, sent by ${b.submitter}` : ''}${b.sent_at ? ' · ' + when(b.sent_at) : ''}</small></div>
      <div class="row"><span class="chip info">${lines.length} lines</span>${b.avg_cost != null ? html`<span class="chip neutral">≈ ₹${Number(b.avg_cost).toFixed(2)} materials / piece</span>` : ''}<button class="sm" data-act="ab-open" data-id="${b.id}">${o ? 'Hide lines' : 'See lines'}</button></div></div>
      ${b.notes ? html`<p class="sub">${b.notes}</p>` : ''}
      ${o ? html`<div class="scroll"><table class="mini"><thead><tr><th>Stage</th><th>Material</th><th class="r">Per piece</th><th class="r">Waste %</th><th>Job work</th></tr></thead><tbody>${lines.map((l) => html`<tr><td>${STAGE[l.stage] ?? l.stage}</td><td><span class="mono">${l.code}</span> ${l.name}</td><td class="r">${Number(l.qty)} ${l.unit}</td><td class="r">${Number(l.waste)}</td><td>${l.job ? html`<small>${l.process ?? 'job work'}: send ${l.input}, ${Number(l.loss)}% loss</small>` : '–'}</td></tr>`)}</tbody></table></div>` : ''}
      ${d.approve && !own ? html`<div class="row"><button class="primary" data-act="ab-approve" data-id="${b.id}" data-rev="${b.rev}">Approve</button><input id="ab-r-${b.id}" placeholder="What needs changing (to return)" style="flex:1;min-width:160px" aria-label="Reason" /><button data-act="ab-return" data-id="${b.id}" data-rev="${b.rev}">Return</button><a class="link" href="#products" data-act="ab-goto" data-id="${b.style_id}">Open in BOM &amp; packs</a></div>`
        : html`<p class="note">${own ? 'You made or sent this version, so someone else approves it.' : 'Waiting for an approver.'}</p>`}</section>`; };
  const LBL: Record<string, string> = { 'bom.approve': 'Approved', 'bom.return': 'Returned', 'bom.submit': 'Sent for approval' };
  const oc = await changes('bom');
  const forOwner = oc.d.owner || (oc.d.rows as Row[]).some((r) => r.entity_type === 'bom');
  return html`${head('BOM approvals', 'New and edited BOMs wait here. A version is used only after it is approved; until then the one in use stays. With owner approval on, an approval by anyone but the owner comes back here for the owner to confirm.')}
    ${d.waiting.length ? d.waiting.map(card) : html`<section class="card"><p class="empty">No BOM is waiting for approval.</p></section>`}
    <section class="card"><h2>Latest</h2>${d.decided.length ? html`<ul class="timeline">${(d.decided as Row[]).map((x) => html`<li><b>${LBL[x.action] ?? x.action}</b> · <span class="mono">${x.code}</span> v${x.version} <small>by ${x.who ?? 'system'} · ${when(x.at)}${x.reason ? ' · ' + x.reason : ''}</small></li>`)}</ul>` : html`<p class="empty">Nothing yet.</p>`}</section>
    ${forOwner ? html`<section class="card"><h2>${oc.d.owner ? 'Approvals waiting for you (owner)' : 'Your approvals waiting for the owner'}</h2>${oc.body}</section>` : ''}`;
}

export async function onClick(t: HTMLElement): Promise<boolean> {
  const b = t.closest('[data-act^="ap-"], [data-act^="ab-"], [data-act^="ar-"], [data-act^="av-"]') as HTMLElement | null; if (!b) return false;
  const id = b.dataset.id ?? '';
  switch (b.dataset.act) {
    case 'ab-open': st.open = st.open === id ? '' : id; await R.render(); return true;
    case 'ab-approve': await act('BOM approved', (c) => bom.approveBom(c, { bomId: id, expectedRev: Number(b.dataset.rev) })); return true;
    case 'ab-return': { const reason = (document.getElementById(`ab-r-${id}`) as HTMLInputElement | null)?.value ?? ''; await act('Returned to the maker', (c) => bom.returnBom(c, { bomId: id, expectedRev: Number(b.dataset.rev), reason })); return true; }
    case 'ab-goto': { const { gotoStyle } = await import('./views-bom.js'); gotoStyle(id); S.view = 'products'; location.hash = '#products'; await R.render(); return true; }
    case 'av-bank': await act('Bank details verified', (c) => masters.verifyPartnerBank(c, { partnerId: id, expectedVersion: Number(b.dataset.v) })); return true;
    case 'av-ok': await act('Vendor approved', (c) => masters.approvePartner(c, { partnerId: id, expectedVersion: Number(b.dataset.v) })); return true;
    case 'av-open': { const mx = await import('./views-masters.js'); mx.openVendor(id); S.view = 'vendors'; location.hash = '#vendors'; await R.render(); return true; }
    case 'ar-ok': await act('Rate approved', (c) => masters.approveRate(c, { rateId: id })); return true;
    case 'ar-no': { const reason = prompt('Why is this rate rejected?') ?? ''; if (reason) await act('Rate rejected', (c) => masters.rejectRate(c, { rateId: id, reason })); return true; }
    case 'ap-filter': st.status = id; await R.render(); return true;
    case 'ap-switch': await act(id === 'on' ? 'Owner approval on' : 'Owner approval off', (c) => gov.switchOwnerApproval(c, { on: id === 'on' })); return true;
    case 'ap-ok': await act('Approved and applied', (c) => gov.approveChange(c, { changeId: id })); return true;
    case 'ap-no': { const reason = prompt('Why is this rejected?') ?? ''; if (reason) await act('Rejected', (c) => gov.rejectChange(c, { changeId: id, reason })); return true; }
    case 'ap-back': await act('Withdrawn', (c) => gov.rejectChange(c, { changeId: id, reason: 'Withdrawn by the requester' })); return true;
  }
  return false;
}
