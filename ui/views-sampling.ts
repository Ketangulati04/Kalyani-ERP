// Sampling: fabric and trim samples from vendors, and new product samples being developed.
import { html, money, dateOnly, type Raw } from './lib.js';
import { uid, read, val, act, head, denied, R, opts, toast } from './ctx.js';
import * as sm from '../src/domain/sampling.js';
import * as vp from '../src/domain/vendor-portal.js';
import { can } from '../src/core/permissions.js';

const ANY = { anySite: true } as const;
type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const st = { vendor: '', type: '', status: '', q: '', adding: false, pq: '', pstatus: '', padding: false, psource: 'in_house', open: '', viewer: null as null | { url: string; name: string } };
const MST: Record<string, [string, string]> = { sent: ['info', 'On the way'], received: ['warn', 'Received, to decide'], approved: ['accepted', 'Approved'], rejected: ['rejected', 'Rejected'], resubmit: ['held', 'Asked for another'] };
const PST: Record<string, string> = { development: 'info', review: 'warn', approved: 'accepted', rejected: 'rejected', dropped: 'neutral' };
const readFile = (f: File) => new Promise<string>((ok, bad) => { const r = new FileReader(); r.onload = () => ok(String(r.result)); r.onerror = () => bad(r.error); r.readAsDataURL(f); });
async function picture(id: string) {
  const f = (document.getElementById(id) as HTMLInputElement | null)?.files?.[0]; if (!f) return undefined;
  if (f.size > 3 * 1024 * 1024) { toast('That picture is over 3 MB', 'bad'); throw new Error('too big'); }
  return { mime: f.type, dataBase64: await readFile(f) };
}
const viewer = () => (st.viewer ? html`<div class="rt-viewer" data-act="sp-close" role="dialog" aria-label="Picture"><div class="rt-viewer-box"><div class="row between"><b>${st.viewer.name}</b><button class="sm" data-act="sp-close">Close</button></div><img src="${st.viewer.url}" alt="${st.viewer.name}" /></div></div>` : '');
const pic = (kind: 'm' | 'p', id: string, has: boolean, name: string) => has ? html`<button class="sample-pic" data-act="sp-photo" data-id="${kind}:${id}" aria-label="See the picture of ${name}"><img data-sp-img="${kind}:${id}" alt="" /></button>` : html`<div class="sample-pic none">No picture</div>`;

// ───────────── fabric and trim samples ─────────────
export async function fabricSamplesView(): Promise<Raw> {
  const d = await read(async (db) => ({
    list: await sm.materialSamples(db, uid(), { partnerId: st.vendor, type: st.type, status: st.status, q: st.q }),
    vendors: (await db.query(`SELECT id, code, name FROM partner WHERE (is_vendor OR is_subcontractor) AND status <> 'inactive' ORDER BY name`)).rows as Row[],
    record: (await can(db, uid(), 'sample.manage', ANY)) || (await can(db, uid(), 'vendor.inbox', ANY)), decide: await can(db, uid(), 'vendor.inbox', ANY),
  }));
  if (!d.list) return denied('Fabric and trim samples', 'Samples of new materials from vendors.', 'Your role cannot see samples.');
  const list = d.list as Row[]; const n = (s: string) => list.filter((x) => x.status === s).length;
  const form = st.adding && d.record ? html`<form class="card form" data-form="sp-record"><h2>Record a sample</h2><p class="sub">For a sample a vendor handed over or emailed. Samples sent through the vendor app appear here by themselves.</p><div class="grid2">
    <label>Vendor<select id="sp-vendor" required>${opts(d.vendors.map((v) => ({ id: v.id, label: `${v.name} · ${v.code}` })), st.vendor, 'Choose…')}</select></label>
    <label>Sample name<input id="sp-name" required placeholder="e.g. Modal jersey 200 GSM" /></label>
    <label>Type<input id="sp-type" list="sp-types" placeholder="Knit fabric, lace, elastic…" /><datalist id="sp-types">${vp.SAMPLE_TYPES.map((x) => html`<option value="${x}"></option>`)}</datalist></label>
    <div class="grid2"><label>Price (₹)<input id="sp-price" inputmode="decimal" /></label><label>Per<input id="sp-unit" placeholder="KG, M, PC" /></label></div>
    <label>Picture <small>(up to 3 MB)</small><input id="sp-photo" type="file" accept="image/*" /></label><label>Remarks<input id="sp-remarks" placeholder="Width, GSM, MOQ, lead time…" /></label></div>
    <div class="row"><button class="primary" type="submit">Save sample</button><button type="button" data-act="sp-add">Cancel</button></div></form>` : '';
  return html`${head('Fabric and trim samples', 'Samples of new fabrics and trims from vendors: name, type, picture, price and remarks. Approve one, reject it, or ask the vendor for another; the vendor sees your answer in the vendor app.', d.record ? html`<button class="primary" data-act="sp-add">Record a sample</button>` : undefined)}
    <section class="card crm-sum"><div class="crm-k"><span>Samples</span><b>${list.length}</b></div><div class="crm-k"><span>On the way</span><b>${n('sent')}</b></div><div class="crm-k"><span>To decide</span><b class="${n('received') ? 'warn-t' : ''}">${n('received')}</b></div><div class="crm-k"><span>Approved</span><b>${n('approved')}</b></div><div class="crm-k"><span>Asked for another</span><b>${n('resubmit')}</b></div></section>
    ${form}
    <section class="card"><div class="row"><input id="sp-q" type="search" placeholder="Sample or vendor name" value="${st.q}" style="flex:1;min-width:160px" aria-label="Search samples" />
      <select id="sp-fv" aria-label="Vendor">${opts(d.vendors.map((v) => ({ id: v.id, label: v.name })), st.vendor, 'All vendors')}</select>
      <select id="sp-ft" aria-label="Type">${opts(vp.SAMPLE_TYPES.map((x) => ({ id: x, label: x })), st.type, 'All types')}</select>
      <select id="sp-fs" aria-label="Status">${opts(Object.entries(MST).map(([k, v]) => ({ id: k, label: v[1] })), st.status, 'Any status')}</select></div>
    ${list.length ? html`<div class="sample-grid">${list.map((x) => html`<article class="sample-card">${pic('m', x.id, x.has_photo, x.sample_name ?? x.number)}
      <div class="sample-body"><div class="row between"><b>${x.sample_name ?? x.description}</b><span class="chip ${MST[x.status]?.[0] ?? 'neutral'}">${MST[x.status]?.[1] ?? x.status}</span></div>
        <small><b>${x.vendor}</b> · ${x.sample_type ?? 'type not given'}</small><small><span class="mono">${x.number}</span> · ${dateOnly(x.sent_on)}${x.courier && x.courier !== 'By hand' ? ` · ${x.courier}${x.tracking_no ? ' ' + x.tracking_no : ''}` : ' · handed over'}</small>
        <div class="sample-price">${x.price != null ? html`<b>${money(String(x.price))}</b>${x.price_unit ? ' / ' + x.price_unit : ''}` : html`<small class="muted">no price given</small>`}</div>
        ${x.description && x.description !== x.sample_name ? html`<p class="sub">${x.description}</p>` : ''}${x.response ? html`<p><small class="muted">Our remarks${x.decided_by_name ? ' (' + x.decided_by_name + ')' : ''}:</small> ${x.response}</p>` : ''}
        ${d.decide && ['sent', 'received'].includes(x.status) ? html`<form class="row" data-form="vi-decide" data-id="${x.id}"><input id="vi-c-${x.id}" placeholder="Remarks for the vendor" style="flex:1;min-width:120px" /><select id="vi-d-${x.id}"><option value="approved">Approve</option><option value="resubmit">Ask for another</option><option value="rejected">Reject</option></select><button class="sm primary" type="submit">Save</button></form>` : ''}</div></article>`)}</div>` : html`<p class="empty">No samples match.</p>`}</section>${viewer()}`;
}

// ───────────── new product samples ─────────────
export async function productSamplesView(): Promise<Raw> {
  const d = await read(async (db) => ({
    list: await sm.listProductSamples(db, uid(), { status: st.pstatus, q: st.pq }),
    cats: (await db.query(`SELECT id, name FROM product_category WHERE status='active' ORDER BY name`)).rows as Row[], brands: (await db.query(`SELECT id, name FROM brand WHERE status='active' ORDER BY name`)).rows as Row[],
    vendors: (await db.query(`SELECT id, name FROM partner WHERE (is_vendor OR is_subcontractor) AND status='active' ORDER BY name`)).rows as Row[],
    manage: await can(db, uid(), 'sample.manage', ANY), approve: await can(db, uid(), 'sample.approve', ANY),
  }));
  if (!d.list) return denied('New product samples', 'Garments being developed.', 'Your role cannot see samples.');
  const list = d.list as Row[]; const n = (s: string) => list.filter((x) => x.status === s).length;
  const margin = (x: Row) => (x.cost_price && x.target_mrp ? html`<small>${Math.round((1 - x.cost_price / x.target_mrp) * 100)}% below MRP</small>` : '');
  const form = st.padding && d.manage ? html`<form class="card form" data-form="ps-new"><h2>New product sample</h2><div class="grid2">
    <label>Sample name<input id="ps-name" required placeholder="e.g. Seamless T-shirt bra, moulded cups" /></label>
    <label>Category<select id="ps-cat">${opts(d.cats.map((c) => ({ id: c.id, label: c.name })), '', 'Choose…')}</select></label><label>Brand<select id="ps-brand">${opts(d.brands.map((b) => ({ id: b.id, label: b.name })), '', 'Choose…')}</select></label>
    <label>Made<select id="ps-source"><option value="in_house" ${st.psource === 'in_house' ? 'selected' : ''}>In house</option><option value="vendor" ${st.psource === 'vendor' ? 'selected' : ''}>By a vendor</option></select></label>
    ${st.psource === 'vendor' ? html`<label>Vendor<select id="ps-vendor" required>${opts(d.vendors.map((v) => ({ id: v.id, label: v.name })), '', 'Choose…')}</select></label>` : ''}
    <label>Colours<input id="ps-colours" placeholder="Black, skin, navy" /></label><label>Sizes<input id="ps-sizes" placeholder="32B–38C or S–XL" /></label>
    <label>Fabric and trims<input id="ps-fabric" placeholder="Modal jersey 200 GSM, 10 mm plush elastic" /></label>
    <label>Cost price (₹ per piece)<input id="ps-cost" inputmode="decimal" /></label><label>Target MRP (₹)<input id="ps-mrp" inputmode="decimal" /></label>
    <label>Picture <small>(up to 3 MB)</small><input id="ps-photo" type="file" accept="image/*" /></label><label>Remarks<input id="ps-remarks" placeholder="Fit notes, what to change…" /></label></div>
    <div class="row"><button class="primary" type="submit">Save sample</button><button type="button" data-act="ps-add">Cancel</button></div></form>` : '';
  const card = (x: Row) => { const o = st.open === x.id; const closed = ['approved', 'rejected', 'dropped'].includes(x.status);
    return html`<article class="sample-card">${pic('p', x.id, x.has_photo, x.name)}
      <div class="sample-body"><div class="row between"><b>${x.name}</b><span class="chip ${PST[x.status]}">${sm.PRODUCT_STATUS[x.status]}</span></div>
        <small><span class="mono">${x.number}</span>${x.category ? ' · ' + x.category : ''}${x.brand ? ' · ' + x.brand : ''}</small>
        <small>${x.source === 'vendor' ? `Made by ${x.vendor}` : 'Made in house'} · by ${x.created_by_name}, ${dateOnly(x.created_on)}</small>
        ${x.colours || x.sizes ? html`<small>${[x.colours, x.sizes].filter(Boolean).join(' · ')}</small>` : ''}${x.fabric ? html`<small>${x.fabric}</small>` : ''}
        <div class="sample-price">${x.cost_price != null ? html`Cost <b>${money(String(x.cost_price))}</b>` : html`<small class="muted">no cost yet</small>`}${x.target_mrp != null ? html` · MRP <b>${money(String(x.target_mrp))}</b>` : ''} ${margin(x)}</div>
        ${x.remarks ? html`<p class="sub">${x.remarks}</p>` : ''}${x.decision ? html`<p><small class="muted">Decision (${x.decided_by_name}):</small> ${x.decision}</p>` : ''}
        ${d.manage && !closed ? (o ? html`<form class="form" data-form="ps-move" data-id="${x.id}" data-v="${x.version}"><div class="grid2"><label>Cost price (₹)<input id="pm-cost" value="${x.cost_price ?? ''}" inputmode="decimal" /></label><label>Target MRP (₹)<input id="pm-mrp" value="${x.target_mrp ?? ''}" inputmode="decimal" /></label></div>
            <label>Remarks<input id="pm-remarks" value="${x.remarks ?? ''}" /></label><label>Stage<select id="pm-status">${opts(Object.entries(sm.PRODUCT_STATUS).filter(([k]) => d.approve || !['approved', 'rejected'].includes(k)).map(([k, v]) => ({ id: k, label: v })), x.status)}</select></label>
            <label>Decision remarks <small>(when approving, rejecting or dropping)</small><input id="pm-decision" /></label><div class="row"><button class="sm primary" type="submit">Save</button><button type="button" class="sm" data-act="ps-open" data-id="">Cancel</button></div></form>`
          : html`<div class="row"><button class="sm" data-act="ps-open" data-id="${x.id}">Update</button></div>`) : ''}</div></article>`; };
  return html`${head('New product samples', 'Garments being developed, in house or by a vendor: picture, colours, sizes, fabric, cost and target MRP. Move a sample to review; the owner approves or rejects it.', d.manage ? html`<button class="primary" data-act="ps-add">New product sample</button>` : undefined)}
    <section class="card crm-sum">${Object.entries(sm.PRODUCT_STATUS).map(([k, v]) => html`<div class="crm-k"><span>${v}</span><b class="${k === 'review' && n(k) ? 'warn-t' : ''}">${n(k)}</b></div>`)}</section>
    ${form}
    <section class="card"><div class="row"><input id="ps-q" type="search" placeholder="Sample name, number or fabric" value="${st.pq}" style="flex:1;min-width:160px" aria-label="Search product samples" />
      <select id="ps-fs" aria-label="Stage">${opts(Object.entries(sm.PRODUCT_STATUS).map(([k, v]) => ({ id: k, label: v })), st.pstatus, 'Any stage')}</select></div>
    ${list.length ? html`<div class="sample-grid">${list.map(card)}</div>` : html`<p class="empty">No product samples yet.</p>`}</section>${viewer()}`;
}

// ───────────── events ─────────────
const cache = new Map<string, string>();
const photoOf = async (key: string) => { if (!cache.has(key)) { const [k, id] = key.split(':'); const p = await read((db) => (k === 'm' ? vp.parcelPhoto(db, uid(), id) : sm.productSamplePhoto(db, uid(), id))); cache.set(key, `data:${p.mime};base64,${p.data}`); } return cache.get(key)!; };
export async function loadImages() { for (const el of document.querySelectorAll<HTMLImageElement>('img[data-sp-img]')) { const u = await photoOf(el.dataset.spImg!).catch(() => ''); if (u) el.src = u; } }
export async function onClick(t: HTMLElement): Promise<boolean> {
  const b = t.closest('[data-act^="sp-"], [data-act^="ps-"]') as HTMLElement | null; if (!b) return false;
  const id = b.dataset.id ?? '';
  switch (b.dataset.act) {
    case 'sp-add': st.adding = !st.adding; await R.render(); return true;
    case 'ps-add': st.padding = !st.padding; await R.render(); return true;
    case 'ps-open': st.open = id; await R.render(); return true;
    case 'sp-photo': st.viewer = { url: await photoOf(id), name: 'Sample' }; await R.render(); return true;
    case 'sp-close': if (t.closest('.rt-viewer-box') && !t.closest('button')) return true; st.viewer = null; await R.render(); return true;
  }
  return false;
}
export async function onChange(t: HTMLElement): Promise<boolean> {
  const v = (t as HTMLInputElement).value;
  if (t.id === 'sp-fv') st.vendor = v; else if (t.id === 'sp-ft') st.type = v; else if (t.id === 'sp-fs') st.status = v; else if (t.id === 'ps-fs') st.pstatus = v; else if (t.id === 'ps-source') st.psource = v; else return false;
  await R.render(); return true;
}
export async function onInput(t: HTMLElement): Promise<boolean> {
  if (t.id === 'sp-q') { st.q = (t as HTMLInputElement).value; R.scheduleRender(); return true; }
  if (t.id === 'ps-q') { st.pq = (t as HTMLInputElement).value; R.scheduleRender(); return true; }
  return false;
}
export async function onSubmit(form: string, f?: HTMLElement): Promise<boolean> {
  if (form === 'sp-record') {
    const photo = await picture('sp-photo').catch(() => null); if (photo === null) return true;
    const r = await act('Sample saved', (c) => vp.recordSample(c, { partnerId: val('sp-vendor'), sampleName: val('sp-name'), sampleType: val('sp-type'), price: val('sp-price'), priceUnit: val('sp-unit'), remarks: val('sp-remarks'), photo }));
    if (r) { st.adding = false; await R.render(); } return true;
  }
  if (form === 'ps-new') {
    const photo = await picture('ps-photo').catch(() => null); if (photo === null) return true;
    const r = await act('Product sample saved', (c) => sm.createProductSample(c, { name: val('ps-name'), categoryId: val('ps-cat') || null, brandId: val('ps-brand') || null, source: val('ps-source') as 'in_house' | 'vendor',
      partnerId: (document.getElementById('ps-vendor') as HTMLSelectElement | null)?.value || null, colours: val('ps-colours'), sizes: val('ps-sizes'), fabric: val('ps-fabric'), costPrice: val('ps-cost'), targetMrp: val('ps-mrp'), remarks: val('ps-remarks'), photo }));
    if (r) { st.padding = false; await R.render(); } return true;
  }
  if (form === 'ps-move' && f) {
    const r = await act('Saved', (c) => sm.updateProductSample(c, { id: f.dataset.id!, expectedVersion: Number(f.dataset.v), status: val('pm-status'), decision: val('pm-decision'), costPrice: val('pm-cost'), targetMrp: val('pm-mrp'), remarks: val('pm-remarks') }));
    if (r) { st.open = ''; await R.render(); } return true;
  }
  return false;
}
