// Sub-contracting rates: what job workers charge. Stitching is paid per piece of an article; dyeing per kilo or metre of
// a fabric. One person proposes a rate, another approves it (Approvals → Sub-contracting rates).
import { html, raw, money, dateOnly, type Raw } from './lib.js';
import { uid, read, val, act, head, denied, R, opts, todayIso } from './ctx.js';
import * as masters from '../src/domain/masters.js';
import * as rates from '../src/domain/rates.js';
import * as bom from '../src/domain/bom.js';
import { can } from '../src/core/permissions.js';

const ANY = { anySite: true } as const;
type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
type Proc = 'Stitching' | 'Dyeing' | 'Other';
const PROCS: Proc[] = ['Stitching', 'Dyeing', 'Other'];
const MAIN = ['stitching', 'dyeing', 'cutting'];
const perArticle = (p: Proc) => p === 'Stitching';
/** Is this job-work rate on this tab? "Other" holds processes on materials such as compacting or printing. */
const onTab = (r: Row, p: Proc) => { const x = (r.process ?? '').toLowerCase(); return p === 'Other' ? !MAIN.includes(x) && !r.style_id : x === p.toLowerCase() && (perArticle(p) ? !!r.style_id : !r.style_id); };
const st = { ntype: '', nwhat: '', draft: {} as Record<string, string>, open: new Set<string>(), proc: 'Stitching' as Proc, vendor: '', brand: '', art: '', q: '', newOpen: false, all: false };


export async function jobRatesView(): Promise<Raw> {
  const d = await read(async (db) => {
    const list = await rates.listRates(db, uid(), { kind: 'job' }) as Row[] | null;
    if (!list) return null;
    const vendors = (await db.query(`SELECT id, code, name FROM partner WHERE is_subcontractor AND status <> 'inactive' ORDER BY name`)).rows as Row[];
    const styles = (await bom.listStyles(db, uid()).catch(() => [])).filter((s: Row) => !s.combo_of) as Row[];
    const fabrics = (await db.query(`SELECT id, code, name, stock_unit, material_type_id FROM item WHERE kind <> 'FG' AND colour_code IS NULL AND status IN ('active','draft','submitted') ORDER BY code`)).rows as Row[];
    const types = (await db.query(`SELECT id, name FROM material_type WHERE kind <> 'FG' AND status='active' ORDER BY name`)).rows as Row[];
    return { list, vendors, styles, fabrics, types, propose: await can(db, uid(), 'rate.propose', ANY) };
  });
  if (!d) return denied('Sub-contracting rates', 'What job workers charge.', 'Your role cannot see vendor rates.');
  const p = st.proc; const art = perArticle(p);
  const styleOf = new Map(d.styles.map((s) => [s.id as string, s]));
  const q = st.q.trim().toLowerCase();
  // every rate of this tab (history too), filtered; then one line per article (or material and process), with each job worker under Details
  const mine = d.list.filter((r) => onTab(r, p) && (!st.vendor || r.partner_id === st.vendor) && (!st.art || r.style_id === st.art || r.item_id === st.art)
    && (!st.brand || styleOf.get(r.style_id)?.brand_id === st.brand) && (!q || `${r.item_code} ${r.item_name} ${r.vendor}`.toLowerCase().includes(q)));
  const groups = new Map<string, Row[]>();
  for (const r of mine) { const k = `${r.style_id ?? r.item_id}|${p === 'Other' ? r.process : ''}`; groups.set(k, [...(groups.get(k) ?? []), r]); }
  const live = (rs: Row[]) => rs.filter((r) => r.in_force || r.status === 'proposed' || r.effective_from > todayIso());
  const list = [...groups.entries()].filter(([, rs]) => live(rs).length).sort((a, b) => String(a[1][0].item_code).localeCompare(String(b[1][0].item_code)));
  const count = (x: Proc) => d.list.filter((r) => onTab(r, x) && (r.in_force || r.status === 'proposed')).length;
  const brands = [...new Map(d.styles.filter((s) => s.brand_id).map((s) => [s.brand_id as string, s.brand as string])).entries()].map(([id, label]) => ({ id, label }));
  const tabs = html`<div class="tabs">${PROCS.map((x) => html`<button class="${p === x ? 'on' : ''}" data-act="jr-tab" data-id="${x}">${x === 'Other' ? 'Other processes' : x} <small>(${count(x)})</small></button>`)}</div>`;
  const filters = html`<div class="row"><input id="jr-q" type="search" placeholder="${art ? 'Article' : 'Material'} or vendor" value="${st.q}" style="flex:1;min-width:150px" />
    ${art ? html`<select id="jr-brand" aria-label="Brand">${opts(brands, st.brand, 'All brands')}</select>` : ''}
    <select id="jr-art" aria-label="${art ? 'Article' : 'Material'}">${opts(art ? d.styles.filter((s) => !st.brand || s.brand_id === st.brand).map((s) => ({ id: s.id, label: `${s.code} · ${s.name}` })) : d.fabrics.map((f) => ({ id: f.id, label: `${f.code} · ${f.name}` })), st.art, art ? 'All articles' : 'All materials')}</select>
    <select id="jr-vendor" aria-label="Job worker">${opts(d.vendors.map((v) => ({ id: v.id, label: v.name })), st.vendor, 'All job workers')}</select>
</div>`;
  const pct = (a: number, b: number) => html`<small class="${b > a ? 'bad-t' : 'ok-t'}">${b > a ? '+' : ''}${(((b - a) / a) * 100).toFixed(1)}%</small>`;
  const detail = (rs: Row[]) => { const byV = new Map<string, Row[]>(); for (const r of rs) byV.set(r.partner_id, [...(byV.get(r.partner_id) ?? []), r]);
    return html`<tr class="rt-sub"><td colspan="6"><table class="mini"><thead><tr><th>Job worker</th><th class="r">Rate now</th><th>Since</th><th class="r">Last rate</th><th>Last rate period</th><th>New rate waiting</th><th>Quotation</th></tr></thead><tbody>${[...byV.values()].map((vs) => {
      const sorted = [...vs].sort((a, b) => String(b.effective_from).localeCompare(String(a.effective_from)));
      const cur = sorted.find((r) => r.in_force); const last = sorted.find((r) => r !== cur && (r.status === 'approved' || r.status === 'superseded') && (!cur || r.effective_from < cur.effective_from));
      const wait = sorted.filter((r) => r.status === 'proposed' || (r.status === 'approved' && !r.in_force && r.effective_from > todayIso()));
      return html`<tr><td>${vs[0].vendor}<br><small class="mono">${vs[0].vendor_code}</small></td><td class="r">${cur ? html`<b>${money(cur.rate)}</b> / ${cur.unit}` : html`<small class="muted">none</small>`}${cur && last ? html`<br>${pct(Number(last.rate), Number(cur.rate))}` : ''}</td><td>${cur ? dateOnly(cur.effective_from) : '–'}</td>
        <td class="r">${last ? html`${money(last.rate)} / ${last.unit}` : html`<small class="muted">–</small>`}</td><td><small>${last ? `${dateOnly(last.effective_from)} – ${last.effective_to ? dateOnly(last.effective_to) : 'open'}` : ''}</small></td>
        <td>${wait.map((w) => html`<span class="chip warn">${money(w.rate)} from ${dateOnly(w.effective_from)}${w.status === 'proposed' ? ', waiting for approval' : ''}</span> `)}</td><td><small>${cur?.quote_ref ? 'Ref ' + cur.quote_ref : ''}</small></td></tr>`; })}</tbody></table></td></tr>`; };
  const table = list.length ? html`<div class="scroll"><table class="mini"><thead><tr><th>${art ? 'Article' : 'Material'}</th><th>Job workers</th><th class="r">Rate now</th><th>Waiting</th><th></th><th></th></tr></thead><tbody>${list.map(([k, rs]) => {
    const f = rs[0]; const s = styleOf.get(f.style_id); const now = rs.filter((r) => r.in_force).map((r) => Number(r.rate)); const lo = Math.min(...now), hi = Math.max(...now);
    const workers = [...new Set(rs.filter((r) => r.in_force || r.status === 'proposed').map((r) => r.vendor as string))]; const waiting = rs.filter((r) => r.status === 'proposed').length; const o = st.open.has(k);
    return html`<tr><td><b class="mono">${f.item_code}</b><br><small>${f.item_name}${s?.brand ? ' · ' + s.brand : ''}</small>${p === 'Other' ? html`<br><span class="chip warn">${f.process}</span>` : ''}</td>
      <td>${workers.length} <small>${workers.join(', ')}</small></td><td class="r">${now.length ? html`<b>${lo === hi ? money(String(lo)) : `${money(String(lo))} – ${money(String(hi))}`}</b> / ${f.unit}` : html`<small class="muted">none in force</small>`}</td>
      <td>${waiting ? html`<span class="chip warn">${waiting} waiting</span>` : ''}</td><td></td><td><button class="sm ${o ? 'primary' : ''}" data-act="jr-open" data-id="${k}">${o ? 'Hide' : 'Details'}</button></td></tr>${o ? detail(rs) : ''}`; })}</tbody></table></div>`
    : html`<p class="empty">No ${p === 'Other' ? 'other job-work' : p.toLowerCase()} rates${st.vendor || st.art || st.brand || q ? ' match' : ' yet'}.</p>`;
  const form = st.newOpen && d.propose ? html`<form class="card form" data-form="jr-new"><h2>New ${p === 'Other' ? 'job-work' : p.toLowerCase()} rate</h2>
    <div class="grid2">${art ? '' : html`<label>Material type<select id="jr-n-type">${opts(d.types.map((t) => ({ id: t.id, label: t.name })), st.ntype, 'Choose a type…')}</select></label>`}
      <label>${art ? 'Article' : 'Material'}<select id="jr-n-what" required ${!art && !st.ntype ? raw('disabled') : ''}>${opts(art ? d.styles.map((s) => ({ id: s.id, label: `${s.code} · ${s.name}` })) : d.fabrics.filter((f) => f.material_type_id === st.ntype).map((f) => ({ id: f.id, label: `${f.code} · ${f.name} · per ${f.stock_unit}` })), st.nwhat || st.art, art ? 'Choose…' : st.ntype ? 'Choose…' : 'Pick the type first')}</select></label>
      <label>Job worker<select id="jr-n-vendor" required>${opts(d.vendors.map((v) => ({ id: v.id, label: `${v.code} · ${v.name}` })), st.vendor, 'Choose…')}</select></label>
      ${p === 'Other' ? html`<label>Process<input id="jr-n-proc" list="jr-procs" placeholder="Compacting" required /><datalist id="jr-procs">${['Compacting', 'Bleaching', 'Printing', 'Peach finish', 'Stentering', 'Embroidery'].map((x) => html`<option value="${x}"></option>`)}</datalist></label>` : ''}
      <label>Rate (₹ ${art ? 'per piece' : 'per the material\'s unit'})<input id="jr-n-rate" inputmode="decimal" required /></label>
      <label>From date<input id="jr-n-from" type="date" value="${todayIso()}" required /></label>
      <label>Quotation number <small>(optional)</small><input id="jr-n-ref" /></label><label>Note <small>(optional)</small><input id="jr-n-note" /></label></div>
    <p class="sub">The rate is used once someone else approves it under Approvals → Sub-contracting rates. A newer approved rate ends the old one the day before it starts.</p>
    <div class="row"><button class="primary" type="submit">Propose rate</button><button type="button" data-act="jr-new">Cancel</button></div></form>` : '';
  return html`${head('Sub-contracting rates', 'What job workers charge: stitching per piece of an article, dyeing and other processes (compacting, printing…) per kilo or metre of fabric. One person proposes a rate, another approves it.', d.propose ? html`<button class="primary" data-act="jr-new">New ${p === 'Other' ? 'job-work' : p.toLowerCase()} rate</button>` : undefined)}
    ${tabs}${form}<section class="card">${filters}${table}</section>`;
}

export async function onClick(t: HTMLElement): Promise<boolean> {
  const b = t.closest('[data-act^="jr-"]') as HTMLElement | null; if (!b) return false;
  if (b.dataset.act === 'jr-tab') { st.proc = b.dataset.id as Proc; st.art = ''; st.ntype = ''; st.nwhat = ''; st.newOpen = false; await R.render(); return true; }
  if (b.dataset.act === 'jr-open') { const k = b.dataset.id ?? ''; if (st.open.has(k)) st.open.delete(k); else st.open.add(k); await R.render(); return true; }
  if (b.dataset.act === 'jr-new') { st.newOpen = !st.newOpen; await R.render(); return true; }
  return false;
}
export async function onSubmit(form: string): Promise<boolean> {
  if (form !== 'jr-new') return false;
  const what = val('jr-n-what'); const art = perArticle(st.proc);
  const r = await act('Rate proposed. Someone else approves it', (c) => masters.proposeRate(c, { kind: 'job', process: st.proc === 'Other' ? val('jr-n-proc') : st.proc, partnerId: val('jr-n-vendor'), itemId: art ? null : what, styleId: art ? what : null,
    rate: val('jr-n-rate'), effectiveFrom: val('jr-n-from'), quoteRef: val('jr-n-ref') || undefined, note: val('jr-n-note') || undefined }));
  if (r) { st.newOpen = false; st.ntype = ''; st.nwhat = ''; st.draft = {}; await R.render(); }
  return true;
}
export async function onChange(t: HTMLInputElement): Promise<boolean> {
  if (t.id === 'jr-n-type' || t.id === 'jr-n-what') {
    for (const k of ['jr-n-vendor', 'jr-n-rate', 'jr-n-from', 'jr-n-ref', 'jr-n-note', 'jr-n-proc']) st.draft[k] = val(k);
    if (t.id === 'jr-n-type') { st.ntype = t.value; st.nwhat = ''; } else st.nwhat = t.value;
    await R.render();
    for (const [k, v] of Object.entries(st.draft)) { const e = document.getElementById(k) as HTMLInputElement | null; if (e && v) e.value = v; }
    return true;
  }
  const set: Record<string, () => void> = { 'jr-vendor': () => { st.vendor = t.value; }, 'jr-art': () => { st.art = t.value; }, 'jr-brand': () => { st.brand = t.value; st.art = ''; }, 'jr-all': () => { st.all = t.checked; } };
  if (!set[t.id]) return false; set[t.id](); await R.render(); return true;
}
export async function onInput(t: HTMLInputElement): Promise<boolean> {
  if (t.id !== 'jr-q') return false;
  st.q = t.value; await R.render(); const el = document.getElementById('jr-q') as HTMLInputElement | null; if (el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length); } return true;
}
