// Sub-contracting rates: what job workers charge. Stitching and cutting are paid per piece of an article; dyeing per kilo or metre of
// a fabric. One person proposes a rate, another approves it (Approvals → Sub-contracting rates).
import { html, money, type Raw } from './lib.js';
import { uid, read, val, act, head, denied, R, opts, todayIso } from './ctx.js';
import * as masters from '../src/domain/masters.js';
import * as rates from '../src/domain/rates.js';
import * as bom from '../src/domain/bom.js';
import { can } from '../src/core/permissions.js';

const ANY = { anySite: true } as const;
type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
type Proc = 'Stitching' | 'Dyeing' | 'Cutting';
const PROCS: Proc[] = ['Stitching', 'Dyeing', 'Cutting'];
const perArticle = (p: Proc) => p !== 'Dyeing';
const st = { proc: 'Stitching' as Proc, vendor: '', brand: '', art: '', q: '', newOpen: false, all: false };

const stateOf = (r: Row): [string, string] => r.status === 'proposed' ? ['warn', 'Waiting for approval'] : r.status === 'rejected' ? ['bad', 'Rejected'] : r.in_force ? ['ok', 'In force'] : r.effective_from > todayIso() ? ['info', 'From ' + r.effective_from] : ['neutral', 'Old'];

export async function jobRatesView(): Promise<Raw> {
  const d = await read(async (db) => {
    const list = await rates.listRates(db, uid(), { kind: 'job' }) as Row[] | null;
    if (!list) return null;
    const vendors = (await db.query(`SELECT id, code, name FROM partner WHERE is_subcontractor AND status <> 'inactive' ORDER BY name`)).rows as Row[];
    const styles = (await bom.listStyles(db, uid()).catch(() => [])).filter((s: Row) => !s.combo_of) as Row[];
    const fabrics = (await db.query(`SELECT id, code, name, stock_unit FROM item WHERE kind='FABRIC' AND colour_code IS NULL AND status IN ('active','draft','submitted') ORDER BY code`)).rows as Row[];
    return { list, vendors, styles, fabrics, propose: await can(db, uid(), 'rate.propose', ANY) };
  });
  if (!d) return denied('Sub-contracting rates', 'What job workers charge.', 'Your role cannot see vendor rates.');
  const p = st.proc; const art = perArticle(p);
  const styleOf = new Map(d.styles.map((s) => [s.id as string, s]));
  const q = st.q.trim().toLowerCase();
  const rows = d.list.filter((r) => (r.process ?? '').toLowerCase() === p.toLowerCase() && (art ? !!r.style_id : !r.style_id)
    && (st.all || r.in_force || r.status === 'proposed' || r.effective_from > todayIso())
    && (!st.vendor || r.partner_id === st.vendor) && (!st.art || r.style_id === st.art || r.item_id === st.art)
    && (!st.brand || styleOf.get(r.style_id)?.brand_id === st.brand)
    && (!q || `${r.item_code} ${r.item_name} ${r.vendor}`.toLowerCase().includes(q)));
  const count = (x: Proc) => d.list.filter((r) => (r.process ?? '').toLowerCase() === x.toLowerCase() && (perArticle(x) ? !!r.style_id : !r.style_id) && (r.in_force || r.status === 'proposed')).length;
  const brands = [...new Map(d.styles.filter((s) => s.brand_id).map((s) => [s.brand_id as string, s.brand as string])).entries()].map(([id, label]) => ({ id, label }));
  const tabs = html`<div class="tabs">${PROCS.map((x) => html`<button class="${p === x ? 'on' : ''}" data-act="jr-tab" data-id="${x}">${x} <small>(${count(x)})</small></button>`)}</div>`;
  const filters = html`<div class="row"><input id="jr-q" type="search" placeholder="${art ? 'Article' : 'Material'} or vendor" value="${st.q}" style="flex:1;min-width:150px" />
    ${art ? html`<select id="jr-brand" aria-label="Brand">${opts(brands, st.brand, 'All brands')}</select>` : ''}
    <select id="jr-art" aria-label="${art ? 'Article' : 'Material'}">${opts(art ? d.styles.filter((s) => !st.brand || s.brand_id === st.brand).map((s) => ({ id: s.id, label: `${s.code} · ${s.name}` })) : d.fabrics.map((f) => ({ id: f.id, label: `${f.code} · ${f.name}` })), st.art, art ? 'All articles' : 'All materials')}</select>
    <select id="jr-vendor" aria-label="Job worker">${opts(d.vendors.map((v) => ({ id: v.id, label: v.name })), st.vendor, 'All job workers')}</select>
    <label class="chk"><input type="checkbox" id="jr-all" ${st.all ? 'checked' : ''} /> Show old and rejected</label></div>`;
  const table = rows.length ? html`<div class="scroll"><table class="mini"><thead><tr><th>${art ? 'Article' : 'Material'}</th><th>Job worker</th><th class="r">Rate</th><th>From</th><th>To</th><th>State</th><th>Proposed by</th></tr></thead><tbody>${rows.map((r) => { const [tone, label] = stateOf(r); const s = styleOf.get(r.style_id);
    return html`<tr><td><b class="mono">${r.item_code}</b><br><small>${r.item_name}${s?.brand ? ' · ' + s.brand : ''}</small></td><td>${r.vendor}<br><small class="mono">${r.vendor_code}</small></td>
      <td class="r"><b>${money(r.rate)}</b> / ${r.unit}</td><td>${r.effective_from}</td><td>${r.effective_to ?? 'open'}</td>
      <td><span class="chip ${tone}">${label}</span>${r.quote_ref ? html`<br><small>Ref ${r.quote_ref}</small>` : ''}${r.reject_reason ? html`<br><small class="muted">${r.reject_reason}</small>` : ''}</td><td><small>${r.proposer ?? ''}</small></td></tr>`; })}</tbody></table></div>`
    : html`<p class="empty">No ${p.toLowerCase()} rates${st.vendor || st.art || st.brand || q ? ' match' : ' yet'}.</p>`;
  const form = st.newOpen && d.propose ? html`<form class="card form" data-form="jr-new"><h2>New ${p.toLowerCase()} rate</h2>
    <div class="grid2"><label>${art ? 'Article' : 'Material'}<select id="jr-n-what" required>${opts(art ? d.styles.map((s) => ({ id: s.id, label: `${s.code} · ${s.name}` })) : d.fabrics.map((f) => ({ id: f.id, label: `${f.code} · ${f.name} · per ${f.stock_unit}` })), st.art, 'Choose…')}</select></label>
      <label>Job worker<select id="jr-n-vendor" required>${opts(d.vendors.map((v) => ({ id: v.id, label: `${v.code} · ${v.name}` })), st.vendor, 'Choose…')}</select></label>
      <label>Rate (₹ ${art ? 'per piece' : 'per the material\'s unit'})<input id="jr-n-rate" inputmode="decimal" required /></label>
      <label>From date<input id="jr-n-from" type="date" value="${todayIso()}" required /></label>
      <label>Quotation number <small>(optional)</small><input id="jr-n-ref" /></label><label>Note <small>(optional)</small><input id="jr-n-note" /></label></div>
    <p class="sub">The rate is used once someone else approves it under Approvals → Sub-contracting rates. A newer approved rate ends the old one the day before it starts.</p>
    <div class="row"><button class="primary" type="submit">Propose rate</button><button type="button" data-act="jr-new">Cancel</button></div></form>` : '';
  return html`${head('Sub-contracting rates', 'What job workers charge: stitching and cutting per piece of an article, dyeing per kilo or metre of fabric. One person proposes a rate, another approves it.', d.propose ? html`<button class="primary" data-act="jr-new">New ${p.toLowerCase()} rate</button>` : undefined)}
    ${tabs}${form}<section class="card">${filters}${table}</section>`;
}

export async function onClick(t: HTMLElement): Promise<boolean> {
  const b = t.closest('[data-act^="jr-"]') as HTMLElement | null; if (!b) return false;
  if (b.dataset.act === 'jr-tab') { st.proc = b.dataset.id as Proc; st.art = ''; st.newOpen = false; await R.render(); return true; }
  if (b.dataset.act === 'jr-new') { st.newOpen = !st.newOpen; await R.render(); return true; }
  return false;
}
export async function onSubmit(form: string): Promise<boolean> {
  if (form !== 'jr-new') return false;
  const what = val('jr-n-what'); const art = perArticle(st.proc);
  const r = await act('Rate proposed. Someone else approves it', (c) => masters.proposeRate(c, { kind: 'job', process: st.proc, partnerId: val('jr-n-vendor'), itemId: art ? null : what, styleId: art ? what : null,
    rate: val('jr-n-rate'), effectiveFrom: val('jr-n-from'), quoteRef: val('jr-n-ref') || undefined, note: val('jr-n-note') || undefined }));
  if (r) { st.newOpen = false; await R.render(); }
  return true;
}
export async function onChange(t: HTMLInputElement): Promise<boolean> {
  const set: Record<string, () => void> = { 'jr-vendor': () => { st.vendor = t.value; }, 'jr-art': () => { st.art = t.value; }, 'jr-brand': () => { st.brand = t.value; st.art = ''; }, 'jr-all': () => { st.all = t.checked; } };
  if (!set[t.id]) return false; set[t.id](); await R.render(); return true;
}
export async function onInput(t: HTMLInputElement): Promise<boolean> {
  if (t.id !== 'jr-q') return false;
  st.q = t.value; await R.render(); const el = document.getElementById('jr-q') as HTMLInputElement | null; if (el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length); } return true;
}
