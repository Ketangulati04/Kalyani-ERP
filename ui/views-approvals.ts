// Master approvals: the owner approves or rejects every master change made by someone else; others follow their own requests.
import { html, type Raw } from './lib.js';
import { uid, read, act, head, R } from './ctx.js';
import * as gov from '../src/core/governance.js';

type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const st = { status: 'pending' as string };
const TONE: Record<string, string> = { pending: 'warn', approved: 'ok', rejected: 'bad', withdrawn: 'neutral' };

export async function approvalsView(): Promise<Raw> {
  const d = await read((db) => gov.listChanges(db, uid(), { status: st.status || undefined }));
  const rows = d.rows as Row[];
  const sw = d.owner ? html`<button class="${d.on ? '' : 'primary'}" data-act="ap-switch" data-id="${d.on ? 'off' : 'on'}">${d.on ? 'Switch approval off' : 'Switch approval on'}</button>` : undefined;
  const filt = html`<div class="row">${['pending', 'approved', 'rejected', 'withdrawn', ''].map((s) => html`<button class="sm ${st.status === s ? 'primary' : 'ghost'}" data-act="ap-filter" data-id="${s}">${s || 'all'}</button> `)}</div>`;
  const table = rows.length ? html`<div class="scroll"><table class="mini"><thead><tr><th>#</th><th>Change</th><th>Asked by</th><th>When</th><th>State</th><th></th></tr></thead><tbody>${rows.map((r) => html`<tr>
    <td class="mono">${r.number}</td><td>${r.summary}${r.reason ? html`<br><small class="muted">${r.reason}</small>` : ''}</td><td>${r.requester}</td><td><small>${String(r.requested_at).slice(0, 16).replace('T', ' ')}</small></td>
    <td><span class="chip ${TONE[r.status] ?? 'neutral'}">${r.status}</span>${r.decider ? html`<br><small>${r.decider}</small>` : ''}</td>
    <td>${r.status !== 'pending' ? '' : d.owner ? html`<button class="sm primary" data-act="ap-ok" data-id="${r.id}">Approve</button> <button class="sm" data-act="ap-no" data-id="${r.id}">Reject</button>` : r.requested_by === uid() ? html`<button class="sm" data-act="ap-back" data-id="${r.id}">Withdraw</button>` : ''}</td></tr>`)}</tbody></table></div>` : html`<p class="empty">Nothing here.</p>`;
  return html`${head('Master approvals', d.owner ? `Every new master or change made by someone else waits here for you. Old values stay in use until you approve; approved changes flow into open transactions. Approval is ${d.on ? 'on' : 'off'}.` : 'Your master changes waiting for the owner, and what was decided.', sw)}
  <section class="card">${filt}${table}</section>`;
}

export async function onClick(t: HTMLElement): Promise<boolean> {
  const b = t.closest('[data-act^="ap-"]') as HTMLElement | null; if (!b) return false;
  const id = b.dataset.id ?? '';
  switch (b.dataset.act) {
    case 'ap-filter': st.status = id; await R.render(); return true;
    case 'ap-switch': await act(id === 'on' ? 'Owner approval on' : 'Owner approval off', (c) => gov.switchOwnerApproval(c, { on: id === 'on' })); return true;
    case 'ap-ok': await act('Approved and applied', (c) => gov.approveChange(c, { changeId: id })); return true;
    case 'ap-no': { const reason = prompt('Why is this rejected?') ?? ''; if (reason) await act('Rejected', (c) => gov.rejectChange(c, { changeId: id, reason })); return true; }
    case 'ap-back': await act('Withdrawn', (c) => gov.rejectChange(c, { changeId: id, reason: 'Withdrawn by the requester' })); return true;
  }
  return false;
}
