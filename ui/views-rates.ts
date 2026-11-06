// Vendor rates: purchase and job-work prices, material-wise or colour-wise, by date, with the vendor's quotation attached.
import { html, raw, money, qty, esc, type Raw } from './lib.js';
import { uid, read, val, act, head, denied, R, opts, toast, todayIso } from './ctx.js';
import * as masters from '../src/domain/masters.js';
import * as rates from '../src/domain/rates.js';
import { can } from '../src/core/permissions.js';

const ANY = { anySite: true } as const;
type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const st = { kind: '' as '' | 'purchase' | 'job', vendor: '', q: '', status: 'current' as string, on: '', newOpen: false, newKind: 'purchase' as 'purchase' | 'job', viewer: null as null | { url: string; mime: string; name: string } };
const PROCESSES = ['Dyeing', 'Bleaching', 'Printing', 'Compacting', 'Peach finish', 'Stentering', 'Cutting', 'Stitching', 'Embroidery'];

/** How a rate stands on the chosen day. */
function stateOf(r: Row, on: string): [string, string] {
  if (r.status === 'proposed') return ['warn', 'Waiting for approval'];
  if (r.in_force) return ['ok', 'In force'];
  if (r.effective_from > on) return ['info', 'From ' + r.effective_from];
  return ['neutral', 'Old'];
}

export async function ratesView(): Promise<Raw> {
  const on = st.on || todayIso();
  const d = await read(async (db) => {
    const list = await rates.listRates(db, uid(), { kind: st.kind || undefined, partnerId: st.vendor || undefined, q: st.q, on, status: st.status === 'current' ? undefined : st.status || undefined }) as Row[] | null;
    if (!list) return null;
    const vendors = (await db.query(`SELECT id, code, name, is_vendor, is_subcontractor FROM partner WHERE (is_vendor OR is_subcontractor) AND status <> 'inactive' ORDER BY name`)).rows as Row[];
    const items = (await db.query(`SELECT i.id, i.code, i.name, i.stock_unit, i.colour_code, (SELECT count(*) FROM item c WHERE c.parent_id=i.id AND c.colour_code IS NOT NULL)::int AS n_colours
       FROM item i WHERE i.kind <> 'FG' AND i.status IN ('active','draft','submitted') ORDER BY i.code`)).rows as Row[];
    return { list, vendors, items, propose: await can(db, uid(), 'rate.propose', ANY), approve: await can(db, uid(), 'rate.approve', ANY) };
  });
  if (!d) return denied('Vendor rates', 'Purchase and job-work prices.', 'Your role cannot see vendor rates.');
  // "current" view: rates in force on the day, waiting for approval, or starting later; old ones are hidden
  const list = st.status === 'current' ? d.list.filter((r) => r.in_force || r.status === 'proposed' || r.effective_from > on) : d.list;
  const n = (f: (r: Row) => boolean) => d.list.filter(f).length;
  const tiles = html`<section class="card crm-sum"><div class="crm-k"><span>In force ${on === todayIso() ? 'today' : 'on ' + on}</span><b>${n((r) => r.in_force)}</b></div>
    <div class="crm-k"><span>Waiting for approval</span><b class="${n((r) => r.status === 'proposed') ? 'warn-t' : ''}">${n((r) => r.status === 'proposed')}</b></div>
    <div class="crm-k"><span>Purchase</span><b>${n((r) => r.kind === 'purchase' && r.in_force)}</b></div><div class="crm-k"><span>Job work</span><b>${n((r) => r.kind === 'job' && r.in_force)}</b></div>
    <div class="crm-k"><span>Without a quotation</span><b class="${n((r) => r.in_force && !r.docs.length) ? 'warn-t' : ''}">${n((r) => r.in_force && !r.docs.length)}</b></div></section>`;
  const filters = html`<div class="row"><input id="rt-q" type="search" placeholder="Material, vendor or process" value="${st.q}" style="flex:1;min-width:160px" aria-label="Search rates" />
    <select id="rt-kind" aria-label="Kind">${opts([{ id: 'purchase', label: 'Purchase rates' }, { id: 'job', label: 'Job-work rates' }], st.kind, 'Purchase and job work')}</select>
    <select id="rt-vendor" aria-label="Vendor">${opts(d.vendors.map((v) => ({ id: v.id, label: v.name })), st.vendor, 'All vendors')}</select>
    <select id="rt-status" aria-label="Which rates">${opts([{ id: 'current', label: 'In force, waiting or coming' }, { id: 'proposed', label: 'Waiting for approval' }, { id: '', label: 'All, with history' }], st.status)}</select>
    <label class="inline">In force on <input id="rt-on" type="date" value="${on}" /></label></div>`;
  const table = list.length ? html`<div class="scroll"><table class="mini"><thead><tr><th>Vendor</th><th>Kind</th><th>Material</th><th>Process</th><th class="r">Rate</th><th class="r">From qty</th><th>From</th><th>To</th><th>State</th><th>Quotation</th><th></th></tr></thead><tbody>${list.map((r) => {
    const [tone, label] = stateOf(r, on);
    return html`<tr><td>${r.vendor}<br><small class="mono">${r.vendor_code}</small></td><td><span class="chip ${r.kind === 'job' ? 'warn' : 'neutral'}">${r.kind === 'job' ? 'Job work' : 'Purchase'}</span></td>
      <td><b class="mono">${r.item_code}</b><br><small>${r.item_name}</small>${r.n_colours ? html`<br><small class="muted">all ${r.n_colours} colours</small>` : r.colour_code ? html`<br><small class="muted">this colour only (of ${r.base_code})</small>` : ''}</td>
      <td>${r.process ?? '–'}</td><td class="r"><b>${money(r.rate)}</b> / ${r.unit}</td><td class="r">${Number(r.min_qty) ? qty(r.min_qty) : '–'}</td><td>${r.effective_from}</td><td>${r.effective_to ?? 'open'}</td>
      <td><span class="chip ${tone}">${label}</span>${r.quote_ref ? html`<br><small>Ref ${r.quote_ref}</small>` : ''}</td>
      <td>${(r.docs as Row[]).map((x) => html`<button class="sm ghost" data-act="rt-view" data-id="${x.id}" title="${esc(x.file)}">${x.mime === 'application/pdf' ? 'PDF' : 'Image'}</button> `)}${d.propose ? html`<label class="sm" style="cursor:pointer"><input type="file" data-rtquote="${r.id}" accept="image/*,application/pdf" hidden /><span class="link">+ attach</span></label>` : ''}</td>
      <td>${r.status === 'proposed' && d.approve && r.proposed_by !== uid() ? html`<button class="sm primary" data-act="rt-approve" data-id="${r.id}">Approve</button>` : r.status === 'proposed' && r.proposed_by === uid() ? html`<small class="muted">someone else approves</small>` : ''}</td></tr>`;
  })}</tbody></table></div>` : html`<p class="empty">No rates match.</p>`;
  const vendorsFor = d.vendors.filter((v) => (st.newKind === 'job' ? v.is_subcontractor : v.is_vendor));
  const form = st.newOpen && d.propose ? html`<form class="card form" data-form="rt-new"><h2>New rate</h2>
    <p class="sub">A rate on a base material covers all its colours. Give a colour its own rate when that colour costs more or less: it wins over the base. A newer approved rate ends the old one the day before it starts.</p>
    <div class="grid2"><label>Kind<select id="rt-nkind"><option value="purchase" ${st.newKind === 'purchase' ? raw('selected') : ''}>Purchase: buying the material</option><option value="job" ${st.newKind === 'job' ? raw('selected') : ''}>Job work: a process done on it</option></select></label>
      <label>${st.newKind === 'job' ? 'Sub-contracting vendor' : 'Purchase vendor'}<select id="rt-nvendor">${opts(vendorsFor.map((v) => ({ id: v.id, label: `${v.code} · ${v.name}` })))}</select></label>
      <label>Material <small>(a base material = all its colours)</small><select id="rt-nitem">${opts(d.items.map((i) => ({ id: i.id, label: `${i.colour_code ? '  ↳ ' : ''}${i.code} · ${i.name}${i.n_colours ? ` (all ${i.n_colours} colours)` : ''} · per ${i.stock_unit}` })))}</select></label>
      ${st.newKind === 'job' ? html`<label>Process<input id="rt-nproc" list="rt-procs" placeholder="Dyeing" required /><datalist id="rt-procs">${PROCESSES.map((p) => html`<option value="${p}"></option>`)}</datalist></label>` : ''}
      <label>Rate (₹, per the material's unit)<input id="rt-nrate" inputmode="decimal" required /></label><label>From quantity <small>(optional: this rate from that much)</small><input id="rt-nmin" inputmode="decimal" /></label>
      <label>From date<input id="rt-nfrom" type="date" value="${todayIso()}" required /></label><label>To date <small>(optional)</small><input id="rt-nto" type="date" /></label>
      <label>Quotation number or date <small>(optional)</small><input id="rt-nref" placeholder="Q-2026-114, 02 Nov" /></label><label>Note <small>(optional)</small><input id="rt-nnote" /></label>
      <label>Quotation image or PDF <small>(optional, up to 3 MB)</small><input id="rt-nfile" type="file" accept="image/*,application/pdf" /></label></div>
    <div class="row"><button class="primary" type="submit">Propose rate</button><button type="button" data-act="rt-new">Cancel</button></div></form>` : '';
  const viewer = st.viewer ? html`<div class="rt-viewer" data-act="rt-close" role="dialog" aria-label="Quotation"><div class="rt-viewer-box" data-act="rt-noop"><div class="row between"><b>${st.viewer.name}</b><button class="sm" data-act="rt-close">Close</button></div>
    ${st.viewer.mime === 'application/pdf' ? html`<iframe src="${st.viewer.url}" title="${st.viewer.name}"></iframe>` : html`<img src="${st.viewer.url}" alt="${st.viewer.name}" />`}</div></div>` : '';
  return html`${head('Vendor rates', 'Purchase rates and job-work (sub-contracting) rates in one place: material-wise or colour-wise, by date, with the vendor\'s quotation. One person proposes, another approves.', d.propose ? html`<button class="primary" data-act="rt-new">New rate</button>` : undefined)}
  ${tiles}${form}<section class="card">${filters}${table}</section>${viewer}`;
}

const readFile = (f: File) => new Promise<string>((ok, bad) => { const r = new FileReader(); r.onload = () => ok(String(r.result)); r.onerror = () => bad(r.error); r.readAsDataURL(f); });
async function upload(rateId: string, f: File) {
  if (f.size > rates.QUOTE_MAX) { toast('That file is over 3 MB. Take a smaller photo or scan', 'bad'); return; }
  const data = await readFile(f);
  await act('Quotation attached', (c) => rates.attachQuote(c, { rateId, fileName: f.name, mime: f.type, dataBase64: data }));
}

export async function onClick(t: HTMLElement): Promise<boolean> {
  const b = t.closest('[data-act]') as HTMLElement | null; if (!b) return false;
  const a = b.dataset.act!, id = b.dataset.id ?? '';
  switch (a) {
    case 'rt-new': st.newOpen = !st.newOpen; await R.render(); return true;
    case 'rt-approve': await act('Rate approved', (c) => masters.approveRate(c, { rateId: id })); return true;
    case 'rt-view': {
      const q = await read((db) => rates.getQuote(db, uid(), id));
      const bytes = Uint8Array.from(atob(q.data), (ch) => ch.charCodeAt(0));
      if (st.viewer) URL.revokeObjectURL(st.viewer.url);
      st.viewer = { url: URL.createObjectURL(new Blob([bytes], { type: q.mime })), mime: q.mime, name: q.file_name }; await R.render(); return true;
    }
    case 'rt-close': if (t.closest('[data-act="rt-noop"]') && !t.closest('button')) return true; if (st.viewer) URL.revokeObjectURL(st.viewer.url); st.viewer = null; await R.render(); return true;
    case 'rt-noop': return true;
  }
  return false;
}

export async function onSubmit(form: string): Promise<boolean> {
  if (form !== 'rt-new') return false;
  const file = (document.getElementById('rt-nfile') as HTMLInputElement | null)?.files?.[0];
  if (file && file.size > rates.QUOTE_MAX) { toast('That file is over 3 MB. Take a smaller photo or scan', 'bad'); return true; }
  const data = file ? await readFile(file) : null;
  const r = await act('Rate proposed. Someone else approves it', async (c) => {
    const rt = await masters.proposeRate(c, { kind: st.newKind, partnerId: val('rt-nvendor'), itemId: val('rt-nitem'), process: st.newKind === 'job' ? val('rt-nproc') : undefined, rate: val('rt-nrate'),
      minQty: val('rt-nmin') || undefined, effectiveFrom: val('rt-nfrom'), effectiveTo: val('rt-nto') || null, quoteRef: val('rt-nref') || undefined, note: val('rt-nnote') || undefined });
    if (file && data) await rates.attachQuote(c, { rateId: rt.id, fileName: file.name, mime: file.type, dataBase64: data });
    return rt;
  });
  if (r) { st.newOpen = false; await R.render(); }
  return true;
}

export async function onChange(t: HTMLInputElement): Promise<boolean> {
  if (t.dataset.rtquote && t.files?.[0]) { await upload(t.dataset.rtquote, t.files[0]); return true; }
  const set: Record<string, () => void> = {
    'rt-kind': () => { st.kind = t.value as typeof st.kind; }, 'rt-vendor': () => { st.vendor = t.value; }, 'rt-status': () => { st.status = t.value; }, 'rt-on': () => { st.on = t.value; },
    'rt-nkind': () => { st.newKind = t.value as typeof st.newKind; },
  };
  if (!set[t.id]) return false;
  set[t.id](); await R.render(); return true;
}
export async function onInput(t: HTMLInputElement): Promise<boolean> {
  if (t.id !== 'rt-q') return false;
  st.q = t.value; await R.render(); const el = document.getElementById('rt-q') as HTMLInputElement | null; if (el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length); } return true;
}
