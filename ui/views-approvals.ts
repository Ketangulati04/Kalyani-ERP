// Master approvals: the owner approves or rejects every master change made by someone else; others follow their own requests.
import { html, type Raw } from './lib.js';
import { S, uid, read, act, head, R } from './ctx.js';
import * as gov from '../src/core/governance.js';
import * as bom from '../src/domain/bom.js';
import { when } from './lib.js';

type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const st = { status: 'pending' as string, open: '' as string };
const TONE: Record<string, string> = { pending: 'warn', approved: 'ok', rejected: 'bad', withdrawn: 'neutral' };

const FG = new Set(['product_style', 'sku', 'sku_pack', 'brand', 'product_category', 'colour']);
type Scope = 'fg' | 'bom' | 'other';
const inScope = (t: string, k: Scope) => (k === 'fg' ? FG.has(t) : k === 'bom' ? t === 'bom' : !FG.has(t) && t !== 'bom');

/** The owner's master requests of one kind: finished goods, BOM approvals, or every other master. */
async function changes(k: Scope) {
  const d = await read((db) => gov.listChanges(db, uid(), { status: st.status || undefined }));
  const rows = (d.rows as Row[]).filter((r) => inScope(r.entity_type, k));
  const sw = d.owner ? html`<button class="${d.on ? '' : 'primary'}" data-act="ap-switch" data-id="${d.on ? 'off' : 'on'}">${d.on ? 'Switch approval off' : 'Switch approval on'}</button>` : undefined;
  const filt = html`<div class="row">${['pending', 'approved', 'rejected', 'withdrawn', ''].map((s) => html`<button class="sm ${st.status === s ? 'primary' : 'ghost'}" data-act="ap-filter" data-id="${s}">${s || 'all'}</button> `)}</div>`;
  const table = rows.length ? html`<div class="scroll"><table class="mini"><thead><tr><th>#</th><th>Change</th><th>Asked by</th><th>When</th><th>State</th><th></th></tr></thead><tbody>${rows.map((r) => html`<tr>
    <td class="mono">${r.number}</td><td>${r.summary}${r.reason ? html`<br><small class="muted">${r.reason}</small>` : ''}</td><td>${r.requester}</td><td><small>${String(r.requested_at).slice(0, 16).replace('T', ' ')}</small></td>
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

/** Every other master: materials and types, vendors, rates, warehouses. */
export async function approvalsView(): Promise<Raw> {
  const { d, sw, body } = await changes('other');
  return html`${head('Other master approvals', d.owner ? `Materials and types, vendors, rates and warehouses changed by someone else. Finished goods are under Approvals → FG master, BOMs under Approvals → BOM approvals. Approval is ${d.on ? 'on' : 'off'}.` : 'Your master changes waiting for the owner, and what was decided.', sw)}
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
  const b = t.closest('[data-act^="ap-"], [data-act^="ab-"]') as HTMLElement | null; if (!b) return false;
  const id = b.dataset.id ?? '';
  switch (b.dataset.act) {
    case 'ab-open': st.open = st.open === id ? '' : id; await R.render(); return true;
    case 'ab-approve': await act('BOM approved', (c) => bom.approveBom(c, { bomId: id, expectedRev: Number(b.dataset.rev) })); return true;
    case 'ab-return': { const reason = (document.getElementById(`ab-r-${id}`) as HTMLInputElement | null)?.value ?? ''; await act('Returned to the maker', (c) => bom.returnBom(c, { bomId: id, expectedRev: Number(b.dataset.rev), reason })); return true; }
    case 'ab-goto': { const { gotoStyle } = await import('./views-bom.js'); gotoStyle(id); S.view = 'products'; location.hash = '#products'; await R.render(); return true; }
    case 'ap-filter': st.status = id; await R.render(); return true;
    case 'ap-switch': await act(id === 'on' ? 'Owner approval on' : 'Owner approval off', (c) => gov.switchOwnerApproval(c, { on: id === 'on' })); return true;
    case 'ap-ok': await act('Approved and applied', (c) => gov.approveChange(c, { changeId: id })); return true;
    case 'ap-no': { const reason = prompt('Why is this rejected?') ?? ''; if (reason) await act('Rejected', (c) => gov.rejectChange(c, { changeId: id, reason })); return true; }
    case 'ap-back': await act('Withdrawn', (c) => gov.rejectChange(c, { changeId: id, reason: 'Withdrawn by the requester' })); return true;
  }
  return false;
}
