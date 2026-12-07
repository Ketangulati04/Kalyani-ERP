// Finished goods, the same article master as the CRM app, and the Brand, Category and Colour masters it uses.
import { html, raw, money, chip, esc, dateOnly, type Raw } from './lib.js';
import { K, S, uid, read, val, act, head, denied, R, opts, toast, kv } from './ctx.js';
import * as life from '../src/domain/lifecycle.js';
import * as bom from '../src/domain/bom.js';
import * as cat from '../src/domain/catalog.js';
import * as combo from '../src/domain/combo.js';
import * as plan from '../src/domain/planning.js';
import { can } from '../src/core/permissions.js';
import { bulkBar } from './views-bulk.js';

const ANY = { anySite: true } as const;
type Kind = 'brand' | 'category' | 'colour';
type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const st = {
  edit: { brand: '', category: '', colour: '' } as Record<Kind, string>, adding: { brand: false, category: false, colour: false } as Record<Kind, boolean>,
  f: { q: '', brand: '', cat: '', status: '' }, sel: '', form: '' as '' | 'new' | 'edit' | 'combo-new', draft: {} as Record<string, string>,
};
const verOf = (table: string, id: string) => read(async (db) => (await db.query(`SELECT version FROM ${table} WHERE id=$1`, [id])).rows[0].version as number);
const rs = (v: unknown) => (v == null || v === '' ? '–' : money(String(v)));
const STATUS_TONE: Record<string, string> = { active: 'ok', close: 'warn', disable: 'bad', inactive: 'neutral' };
const STATUS_LABEL: Record<string, string> = { active: 'Active', close: 'Close', disable: 'Inactive', inactive: 'Switched off' };
const sChip = (s: string) => html`<span class="chip ${STATUS_TONE[s] ?? 'neutral'}">${STATUS_LABEL[s] ?? s}</span>`;
const sizesText = (z: string[]) => (z.length > 4 ? `${z[0]} – ${z[z.length - 1]} (${z.length})` : z.join(', '));

// ───────────────────────── Brands, categories, colours ─────────────────────────
const TITLE: Record<Kind, [string, string, string]> = {
  brand: ['Brands', 'The brands articles are sold under. The CRM app uses the same names.', 'KLY'],
  category: ['Categories', 'What kind of garment an article is. Each category gives new articles a default HSN code and commodity type.', 'BRA'],
  colour: ['Colours', 'Colour codes used by articles and SKUs (BLK, WHT…). A SKU code is article, colour, cup and size.', 'BLK'],
};
async function masterView(kind: Kind): Promise<Raw> {
  const [title, sub, ph] = TITLE[kind];
  const d = await read(async (db) => ({ list: await cat.listMasters(db, uid(), kind).catch(() => null) as Row[] | null, manage: await can(db, uid(), 'catalog.manage', ANY) }));
  if (!d.list) return denied(title, sub, 'Your role cannot see the catalogue masters.');
  const C = kind === 'category';
  const extra = (r: Row = {}) => C ? html`<label>Default HSN<input id="cm-hsn" inputmode="numeric" value="${r.hsn_code ?? ''}" placeholder="62121000" /></label>
    <label>Default commodity type<select id="cm-com">${opts(cat.COMMODITIES.map((x) => ({ id: x, label: x })), r.commodity ?? '', 'None')}</select></label>
    <label>Default GST % <small>(optional)</small><input id="cm-gst" inputmode="decimal" value="${r.gst_rate ?? ''}" /></label>` : '';
  const addForm = st.adding[kind] && d.manage ? html`<form class="card form" data-form="ct-master" data-kind="${kind}"><h2>New ${title.slice(0, -1).toLowerCase().replace(/ie$/, 'y')}</h2>
    <div class="grid2"><label>Code<input id="cm-code" placeholder="${ph}" required /></label><label>Name<input id="cm-name" required /></label>${extra()}</div>
    <div class="row"><button class="primary" type="submit">Save</button><button type="button" data-act="ct-add" data-id="${kind}">Cancel</button></div></form>` : '';
  const rows = d.list.map((r) => st.edit[kind] === r.id && d.manage ? html`<tr><td colspan="${C ? 7 : 5}"><form class="form" data-form="ct-master-edit" data-kind="${kind}" data-id="${r.id}">
      <div class="grid2"><label>Code<input value="${r.code}" disabled /></label><label>Name<input id="cm-name" value="${r.name}" required /></label>${extra(r)}</div>
      <div class="row"><button class="primary" type="submit">Save</button><button type="button" data-act="ct-edit" data-id="${kind}:${r.id}">Cancel</button></div></form></td></tr>`
    : html`<tr><td class="mono">${r.code}</td><td>${r.name}</td>${C ? html`<td class="mono">${r.hsn_code ?? '–'}</td><td>${r.commodity ?? '–'}</td>` : ''}<td class="r">${r.n_articles}</td><td>${sChip(r.status)}</td>
      <td class="r">${d.manage ? html`<button class="sm" data-act="ct-edit" data-id="${kind}:${r.id}">Edit</button> <button class="sm" data-act="ct-toggle" data-id="${kind}:${r.id}:${r.status === 'active' ? 'off' : 'on'}">${r.status === 'active' ? 'Switch off' : 'Switch on'}</button>` : ''}</td></tr>`);
  return html`${head(title, sub, d.manage ? html`<button class="primary" data-act="ct-add" data-id="${kind}">New</button>` : undefined)}${addForm}
  <section class="card">${d.list.length ? html`<div class="scroll"><table class="mini"><thead><tr><th>Code</th><th>Name</th>${C ? html`<th>HSN</th><th>Commodity type</th>` : ''}<th class="r">Articles</th><th>Status</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>`
    : html`<p class="empty">None yet.</p>`}<p class="sub">Switching one off keeps the articles that already use it, but it cannot be picked for new ones.</p></section>`;
}
export const brandsView = () => masterView('brand');
export const categoriesView = () => masterView('category');
export const coloursView = () => masterView('colour');

// ───────────────────────── Finished goods (articles) ─────────────────────────
export async function finishedView(): Promise<Raw> {
  const d = await read(async (db) => {
    const list = await bom.listStyles(db, uid()).catch(() => null) as Row[] | null;
    if (!list) return null;
    const sel = st.sel && list.some((s) => s.id === st.sel) ? await bom.getStyle(db, uid(), st.sel) : null;
    const m = async (k: Kind) => (await cat.listMasters(db, uid(), k).catch(() => [])) as Row[];
    const selRow = list.find((x) => x.id === st.sel);
    const cmb = selRow?.combo_of ? await combo.getCombo(db, uid(), st.sel, K.world.siteId).catch(() => null) : null;
    const packs = await bom.listPacks(db, uid()).catch(() => []);
    const lc = sel && !selRow?.combo_of ? await life.lifecycleOf(db, st.sel) : null;
    return { list, sel, cmb, packs, lc, brands: await m('brand'), cats: await m('category'), colours: await m('colour'), create: await can(db, uid(), 'article.edit', ANY),
      make: await can(db, uid(), 'combo.make', { siteId: K.world.siteId }), planOk: await can(db, uid(), 'plan.manage', ANY) };
  });
  if (!d) return denied('Finished goods', 'Every article you make and sell.', 'Your role cannot see finished goods.');
  const f = st.f; const q = f.q.trim().toLowerCase();
  const stopped = (x: Row) => !!x.stop_stage || x.n_stopped > 0;
  const list = d.list.filter((x) => (!f.brand || x.brand_id === f.brand) && (!f.cat || x.category_id === f.cat) && (!f.status || (f.status === 'stopped' ? stopped(x) : f.status === 'closed' ? x.n_closed > 0 : x.status === f.status))
    && (!q || x.code.toLowerCase().includes(q) || x.name.toLowerCase().includes(q) || (x.colours as { name: string }[]).some((c) => c.name.toLowerCase().includes(q))));
  const n = (s: string) => d.list.filter((x) => x.status === s).length;
  const tiles = html`<section class="card crm-sum"><div class="crm-k"><span>Articles</span><b>${d.list.filter((x) => !x.combo_of).length}</b></div><div class="crm-k"><span>Active</span><b>${n('active')}</b></div>
    <div class="crm-k"><span>Inactive</span><b class="${n('disable') ? 'bad-t' : ''}">${n('disable')}</b></div><div class="crm-k"><span>Production stopped</span><b class="${d.list.filter(stopped).length ? 'warn-t' : ''}">${d.list.filter(stopped).length}</b></div>
    <div class="crm-k"><span>Colours closed</span><b>${d.list.reduce((a, x) => a + (x.n_closed ?? 0), 0)}</b></div>
    <div class="crm-k"><span>Packs</span><b>${d.packs.length}</b></div></section>`;
  const filters = html`<div class="row"><input id="ct-q" type="search" placeholder="Code, name or colour" value="${f.q}" style="flex:1;min-width:160px" aria-label="Search articles" />
    <select id="ct-fb" aria-label="Brand">${opts(d.brands.map((b) => ({ id: b.id, label: b.name })), f.brand, 'All brands')}</select>
    <select id="ct-fc" aria-label="Category">${opts(d.cats.map((c) => ({ id: c.id, label: c.name })), f.cat, 'All categories')}</select>
    <select id="ct-fs" aria-label="Status">${opts([...Object.keys(cat.ARTICLE_STATUS).map((s) => ({ id: s, label: STATUS_LABEL[s] })), { id: 'stopped', label: 'Production stopped' }, { id: 'closed', label: 'Has a closed colour' }], f.status, 'Any status')}</select></div>`;
  const table = list.length ? html`<div class="scroll"><table class="mini fg-table"><thead><tr><th>Article</th><th>Brand</th><th>Category</th><th class="r">WSP</th><th class="r">MRP</th>
      <th>Colours</th><th>Cups</th><th>Sizes</th><th>BOM versions</th><th>Status</th><th></th></tr></thead><tbody>${list.map((x) => html`<tr class="pick ${x.id === st.sel ? 'on' : ''}" tabindex="0" data-act="ct-pick" data-id="${x.id}">
        <td><b class="mono">${x.code}</b>${x.combo_of ? html` <span class="chip info">Combo</span>` : ''}<br>${x.name}</td><td>${x.brand ?? '–'}</td><td>${x.category_name ?? x.category ?? '–'}</td>
        <td class="r">${rs(x.rate)}</td><td class="r"><b>${rs(x.mrp)}</b></td><td>${x.combo_of ? mixText(x) : (x.colours as { name: string }[]).map((c) => c.name).join(', ')}</td><td>${(x.cups as string[]).join(', ') || '–'}</td>
        <td>${sizesText(x.sizes)}</td>
        <td>${x.n_boms ? html`${x.n_boms} version${x.n_boms === 1 ? '' : 's'}<br><small>${x.active_version ? `v${x.active_version} in use` : x.open_status ? `being prepared` : 'none approved'}</small>` : html`<small class="muted">none</small>`}</td><td>${sChip(x.status)}${x.stop_stage ? html`<br><span class="chip warn">Stopped from ${life.STOP_LABEL[x.stop_stage as life.StopStage]}</span>` : x.n_stopped ? html`<br><span class="chip warn">${x.n_stopped} colour${x.n_stopped === 1 ? '' : 's'} stopped</span>` : ''}${x.n_closed ? html`<br><small class="muted">${x.n_closed} colour${x.n_closed === 1 ? '' : 's'} closed</small>` : ''}</td>
        <td class="r"><button class="sm" data-act="ct-view" data-id="${x.id}">View</button>${d.create ? html` <button class="sm" data-act="ct-editrow" data-id="${x.id}">Edit</button>` : ''}</td></tr>`)}</tbody></table></div>` : html`<p class="empty">No articles match.</p>`;
  const packs = html`<section class="card"><div class="row between"><h2>Packs</h2><a href="#products" data-view="products" class="link">Make packs in Products → BOM &amp; packs →</a></div>
    <p class="sub">Final boxes made on the BOM &amp; packs screen: a pack holds one or more SKUs and is sold as one item. Each gets its own barcode when it is made.</p>
    ${d.packs.length ? html`<div class="scroll"><table class="mini"><thead><tr><th>Pack</th><th class="r">Pieces</th><th>Contents</th><th>Barcode</th><th>Status</th></tr></thead><tbody>${(d.packs as Row[]).map((p) => html`<tr><td><b class="mono">${p.code}</b><br>${p.name}</td><td class="r">${p.pieces}</td>
      <td><small>${(p.lines as { kind: string; code: string; qty: string }[]).map((l) => `${Number(l.qty)} × ${l.code}`).join(', ')}</small></td><td class="mono">${p.ean ?? '–'}</td><td>${chip(p.status)}</td></tr>`)}</tbody></table></div>` : html`<p class="empty">No packs yet.</p>`}</section>`;
  return html`${head('Finished goods', 'Every article: brand, category, HSN, commodity, GST, WSP and MRP, colours, cups and sizes, launch date and BOM versions. Packs made on the BOM screen are listed below. SKUs and their barcodes are under Products → SKU and barcodes; the CRM app uses the same list.', d.create ? html`<button class="primary" data-act="ct-new">New article</button>` : undefined)}
  ${bulkBar('skus', d.create)}${tiles}${st.form === 'new' && d.create ? articleForm(d, null) : ''}
  ${d.sel ? (d.cmb ? comboDetail(d, d.list.find((x) => x.id === st.sel)!, d.cmb, d.sel) : detail(d, d.sel, d.list.find((x) => x.id === st.sel)!)) : ''}
  <section class="card">${filters}${table}</section>${packs}`;
}

type FD = { brands: Row[]; cats: Row[]; colours: Row[]; lc?: Awaited<ReturnType<typeof life.lifecycleOf>> | null };
const stageOpts = life.STOP_STAGES.map((x) => ({ id: x, label: `${life.STOP_LABEL[x]} onwards` }));
/** Close a colour (with the colour that replaces it), stop production of the article or a colour from a stage, and undo either. */
function lifecyclePanel(d: FD, s: Row): Raw {
  const lc = d.lc; if (!lc || s.combo_of) return html``;
  const open = lc.colours.filter((c) => !c.closed_at);
  const inArt = new Set((s.colours as { code: string }[]).map((c) => c.code));
  const state = (c: (typeof lc.colours)[number]) => html`${c.closed_at ? html`<span class="chip neutral">Closed ${dateOnly(c.closed_at)}</span>${c.replaced_by ? html` <small>→ ${c.replaced_name} (${c.replaced_by})</small>` : ''}` : ''}
    ${c.stop_stage ? html` <span class="chip warn">Stopped from ${life.STOP_LABEL[c.stop_stage as life.StopStage]}</span>` : ''}${!c.closed_at && !c.stop_stage ? html`<span class="chip ok">In production</span>` : ''}`;
  return html`<section class="card" id="ct-life"><h2>Colours and production</h2>
    <p class="sub">Close a colour that is being dropped (its stock can still be sold, nothing new is planned or cut) and name the colour that takes its place. Stop production of the whole article or one colour from a stage: that stage and every later one is blocked. Changes go to the owner for approval.</p>
    <div class="scroll"><table class="mini"><thead><tr><th>Colour</th><th class="r">SKUs</th><th>State</th><th>Why</th><th></th></tr></thead><tbody>
      <tr><td><b>Whole article</b></td><td class="r">${lc.colours.reduce((a, c) => a + c.skus, 0)}</td><td>${lc.stop ? html`<span class="chip warn">Stopped from ${life.STOP_LABEL[lc.stop]}</span> <small>${lc.stoppedAt ? dateOnly(lc.stoppedAt) : ''}</small>` : html`<span class="chip ok">In production</span>`}</td><td><small>${lc.reason ?? ''}</small></td>
        <td>${lc.stop ? html`<button class="sm" data-act="lc-resume" data-id="">Start production again</button>` : ''}</td></tr>
      ${lc.colours.map((c) => html`<tr><td>${c.name} <small class="mono">${c.code}</small></td><td class="r">${c.skus}</td><td>${state(c)}</td><td><small>${c.reason ?? ''}</small></td>
        <td>${c.closed_at ? html`<button class="sm" data-act="lc-reopen" data-id="${c.code}">Open again</button> ` : ''}${c.stop_stage ? html`<button class="sm" data-act="lc-resume" data-id="${c.code}">Start again</button>` : ''}</td></tr>`)}</tbody></table></div>
    <div class="grid2">
      <fieldset><legend>Close a colour</legend>
        <label>Colour to close<select id="lc-close-col">${opts(open.map((c) => ({ id: c.code, label: `${c.name} · ${c.code}` })), '', 'Choose…')}</select></label>
        <label>New colour in its place <small>(optional)</small><select id="lc-close-new">${opts(d.colours.filter((c) => c.status === 'active').map((c) => ({ id: c.code, label: `${c.name} · ${c.code}${inArt.has(c.code) ? ' (already in the article)' : ''}` })), '', 'No new colour')}</select></label>
        <label>Why<input id="lc-close-why" placeholder="e.g. colour not selling" /></label>
        <div class="row"><button data-act="lc-close">Close colour</button></div></fieldset>
      <fieldset><legend>Stop production</legend>
        <label>What<select id="lc-stop-what">${opts(lc.colours.map((c) => ({ id: c.code, label: `Colour ${c.name} · ${c.code}` })), '', 'Complete article')}</select></label>
        <label>Block from stage<select id="lc-stop-stage">${opts(stageOpts, 'PLANNING')}</select></label>
        <label>Why<input id="lc-stop-why" placeholder="e.g. fabric quality issue" /></label>
        <div class="row"><button data-act="lc-stop">Stop production</button></div></fieldset></div></section>`;
}
function articleForm(d: FD, s: Row | null): Raw {
  const v = (k: string, dflt: unknown = '') => st.draft[k] ?? String(dflt ?? '');
  const on = (list: Row[], keep: string[]) => list.filter((x) => x.status === 'active' || keep.includes(x.id) || keep.includes(x.code));
  const picked = (k: string, from: string[]) => (st.draft[k] !== undefined ? st.draft[k].split(',').filter(Boolean) : from);
  const sizesNow = picked('ct-size', (s?.sizes ?? []) as string[]);
  const otherSizes = [...new Set([...((s?.sizes ?? []) as string[]), ...sizesNow])].filter((z) => !(cat.SIZES as readonly string[]).includes(z));
  const cols = picked('ct-col', ((s?.colours ?? []) as { code: string }[]).map((c) => c.code)); const cups = picked('ct-cup', (s?.cups ?? []) as string[]);
  const pcs = cat.packPcs(v('ct-pack', s?.packing ?? 'Single piece'));
  return html`<form class="card form" data-form="ct-article" data-id="${s?.id ?? ''}"><h2>${s ? `Change ${s.code}` : 'New article'}</h2>
    <div class="grid2">${s ? html`<label>Article code<input value="${s.code}" disabled /></label>` : html`<label>Article code<input id="ct-code" placeholder="KL-101" value="${v('ct-code')}" required /></label>`}
      <label>Article name<input id="ct-name" value="${v('ct-name', s?.name)}" required /></label>
      <label>Brand<select id="ct-brand">${opts(on(d.brands, [s?.brand_id]).map((b) => ({ id: b.id, label: b.name })), v('ct-brand', s?.brand_id), 'Choose…')}</select></label>
      <label>Category<select id="ct-cat">${opts(on(d.cats, [s?.category_id]).map((c) => ({ id: c.id, label: c.name })), v('ct-cat', s?.category_id), 'Choose…')}</select></label>
      <label>HSN code <small>(blank = the category's)</small><input id="ct-hsn" inputmode="numeric" value="${v('ct-hsn', s?.hsn_code)}" /></label>
      <label>Commodity type <small>(blank = the category's)</small><select id="ct-com">${opts(cat.COMMODITIES.map((x) => ({ id: x, label: x })), v('ct-com', s?.commodity), 'From the category')}</select></label>
      <label>GST <small>(blank = the category's)</small><select id="ct-gst">${opts(['0', '5', '12', '18', '28'].map((g) => ({ id: g, label: g + ' %' })), v('ct-gst', s?.gst_rate != null ? String(Number(s.gst_rate)) : ''), 'From the category')}</select></label>
      <input type="hidden" id="ct-pack" value="${v('ct-pack', s?.packing ?? 'Single piece')}" />
      <label>WSP (₹ per piece) <small>(wholesale price)</small><input id="ct-rate" inputmode="decimal" value="${v('ct-rate', s?.rate)}" /></label>
      <label>MRP per piece (₹)<input id="ct-mrp" inputmode="decimal" value="${v('ct-mrp', s?.mrp)}" placeholder="Printed MRP of one piece" /></label>
      <label>Launched on <small>(optional)</small><input id="ct-launch" type="date" value="${v('ct-launch', s?.launched_on)}" /></label>
      <label>Status<select id="ct-status">${opts([{ id: 'active', label: 'Active' }, { id: 'disable', label: 'Inactive' }], v('ct-status', s?.status === 'disable' ? 'disable' : 'active'))}</select></label></div>
    ${pcs > 1 ? '' : ''}
    <fieldset><legend>Colours <small>(from the Colours master)</small></legend>
      <div class="row"><select id="ct-col-add" aria-label="Add a colour">${opts(on(d.colours, cols).filter((c) => !cols.includes(c.code)).map((c) => ({ id: c.code, label: `${c.name} · ${c.code}` })), '', 'Add a colour…')}</select>
        <small class="muted">Pick one to add it; it appears below.</small></div>
      <div class="col-chips">${cols.length ? cols.map((code) => { const c = d.colours.find((x) => x.code === code); return html`<span class="col-chip"><input type="checkbox" name="ct-col" value="${code}" checked hidden />${c?.name ?? code} <small class="mono">${code}</small><button type="button" class="ghost sm" data-act="ct-col-del" data-id="${code}" aria-label="Remove ${c?.name ?? code}">✕</button></span>`; }) : html`<small class="muted">No colours added yet.</small>`}</div></fieldset>
    <fieldset><legend>Cups <small>(bras only; leave all unticked for other garments)</small></legend><div class="row">${cat.CUPS.map((c) => html`<label class="chk"><input type="checkbox" name="ct-cup" value="${c}" ${cups.includes(c) ? raw('checked') : ''} /> ${c}</label>`)}</div></fieldset>
    <fieldset><legend>Sizes</legend><div class="row">${[...cat.SIZES, ...otherSizes].map((z) => html`<label class="chk"><input type="checkbox" name="ct-size" value="${z}" ${sizesNow.includes(z) ? raw('checked') : ''} /> ${z}</label>`)}</div>
      <label>Other sizes <small>(not in the list above, separated by commas, up to 8 characters each)</small><input id="ct-size-other" value="${v('ct-size-other')}" placeholder="26/XXS, 54" /></label></fieldset>
    <p class="sub">Saving makes a SKU for every colour · cup · size and gives each a piece barcode and a box barcode automatically (see Products → SKU and barcodes). Packs are made on the BOM &amp; packs screen. A size, colour or cup that SKUs already use cannot be removed.</p>
    <div class="row"><button class="primary" type="submit">Save article</button><button type="button" data-act="ct-cancel">Cancel</button></div></form>`;
}

/** Everything about one article, shown above the list: its details, then every SKU with its barcodes. */
function detail(d: FD & { create: boolean }, sel: Awaited<ReturnType<typeof bom.getStyle>>, row: Row): Raw {
  const s = sel.style as Row; const pk = s.pcs_per_pack > 1;
  const colName = new Map((s.colours as { code: string; name: string }[]).map((c) => [c.code, c.name]));
  const missing = (s.colours as unknown[]).length * Math.max(1, (s.cups as string[]).length) * (s.sizes as string[]).length - sel.skus.length;
  const noBc = sel.skus.filter((k: Row) => !k.ean_piece || !k.ean_box).length;
  if (st.form === 'edit' && d.create) return html`<div id="ct-detail">${articleForm(d, s)}${lifecyclePanel(d, s)}</div>`;
  if (st.form === 'combo-new' && d.create) return comboForm(row, null, false);
  const boms = (sel.boms ?? []) as Row[];
  const info = html`<div class="kvs">${kv('Brand', row.brand ?? '–')}${kv('Category', row.category_name ?? s.category ?? '–')}${kv('HSN code', s.hsn_code ?? '–')}${kv('Commodity', s.commodity ?? '–')}
    ${kv('GST', s.gst_rate != null ? `${Number(s.gst_rate)} %` : '–')}${kv('WSP (per piece)', rs(s.rate))}${kv('MRP (per piece)', rs(s.mrp))}
    ${kv('Colours', (s.colours as { code: string; name: string }[]).map((c) => `${c.name} (${c.code})`).join(', ') || '–')}${kv('Cups', (s.cups as string[]).join(', ') || 'None')}
    ${kv('Sizes', (s.sizes as string[]).join(', '))}${kv('Launched on', s.launched_on ? dateOnly(String(s.launched_on).slice(0, 10)) : '–')}${kv('Added by', sel.style.creator ?? '–')}</div>
    ${s.description ? html`<p>${s.description}</p>` : ''}`;
  const versions = html`<h3>BOM versions</h3>${boms.length ? html`<table class="mini"><thead><tr><th>Version</th><th>Status</th><th class="r">Lines</th><th>Made by</th><th>Approved</th></tr></thead><tbody>${boms.map((b) => html`<tr><td>v${b.version}</td><td>${chip(b.status === 'active' ? 'active' : b.status === 'superseded' ? 'closed' : b.status, b.status === 'active' ? 'in use' : b.status === 'superseded' ? 'old' : b.status === 'submitted' ? 'waiting for approval' : b.status)}</td><td class="r">${b.n_lines}</td><td>${b.creator ?? ''}</td><td>${b.approved_at ? `${dateOnly(String(b.effective_from ?? '').slice(0, 10))} by ${b.approver}` : '–'}</td></tr>`)}</tbody></table>` : html`<p class="empty">No BOM yet.</p>`}
    <div class="row"><a href="#products" data-act="ct-bom" data-id="${s.id}" class="link">Open the BOM →</a><a href="#skubarcodes" data-view="skubarcodes" class="link">SKUs and barcodes (${sel.skus.length}) →</a></div>`;
  return html`<section class="card" id="ct-detail"><div class="row between"><h2>${s.code} · ${s.name} ${sChip(s.status)}</h2>
    <div class="row">${d.create ? html`<button class="primary" data-act="ct-edit-art">Edit article</button>` : ''}<button data-act="ct-close">Close</button></div></div>
    ${info}${d.create ? '' : html`<p class="sub">Only the business owner, the master-data steward or the engineer can change articles.</p>`}
    ${d.create && missing > 0 && s.status !== 'disable' ? html`<div class="row"><button data-act="ct-skus">Make ${missing} missing SKU${missing === 1 ? '' : 's'}</button></div>` : ''}${noBc && d.create ? html`<div class="row"><button data-act="ct-bc">Make missing barcodes</button></div>` : ''}
    <p class="sub">Status: ${STATUS_LABEL[s.status]} — ${cat.ARTICLE_STATUS[s.status] ?? ''}.${d.lc?.stop ? ` Production stopped from ${life.STOP_LABEL[d.lc.stop]}${d.lc.reason ? ` (${d.lc.reason})` : ''}.` : ''}
      ${(d.lc?.colours ?? []).filter((c) => c.closed_at || c.stop_stage).map((c) => ` ${c.name}: ${c.closed_at ? `closed${c.replaced_name ? `, replaced by ${c.replaced_name}` : ''}` : ''}${c.closed_at && c.stop_stage ? ', ' : ''}${c.stop_stage ? `stopped from ${life.STOP_LABEL[c.stop_stage as life.StopStage]}` : ''}.`).join('')}</p>${versions}</section>`;
}

// ───────────────────────── events ─────────────────────────
/** Bring the open article (details or edit form) into view. */
const toDetail = () => requestAnimationFrame(() => document.getElementById('ct-detail')?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
const checks = (name: string) => [...document.querySelectorAll(`input[name="${name}"]:checked`)].map((e) => (e as HTMLInputElement).value);
const capture = () => {
  document.querySelectorAll('form[data-form=ct-article] input[id], form[data-form=ct-article] select[id]').forEach((e) => { const i = e as HTMLInputElement; st.draft[i.id] = i.value; });
  st.draft['ct-col'] = checks('ct-col').join(','); st.draft['ct-cup'] = checks('ct-cup').join(','); st.draft['ct-size'] = checks('ct-size').join(',');
};

export async function onClick(t: HTMLElement): Promise<boolean> {
  const b = t.closest('[data-act]') as HTMLElement | null; if (!b) return false;
  const a = b.dataset.act!, id = b.dataset.id ?? '';
  const done = async () => { await R.render(); return true; };
  const lcAct = async (msg: string, fn: Parameters<typeof act>[1]) => { await act(msg, fn); return true; };
  switch (a) {
    case 'lc-close': return lcAct('Colour closed', (c) => life.closeColour(c, { styleId: st.sel, colour: val('lc-close-col'), replaceWith: val('lc-close-new') || null, reason: val('lc-close-why') }));
    case 'lc-reopen': return lcAct('Colour opened again', (c) => life.reopenColour(c, { styleId: st.sel, colour: id }));
    case 'lc-stop': return lcAct('Production stopped', (c) => life.stopProduction(c, { styleId: st.sel, colour: val('lc-stop-what') || null, stage: val('lc-stop-stage') as life.StopStage, reason: val('lc-stop-why') }));
    case 'lc-resume': return lcAct('Production started again', (c) => life.resumeProduction(c, { styleId: st.sel, colour: id || null }));
    case 'ct-add': { const k = id as Kind; st.adding[k] = !st.adding[k]; return done(); }
    case 'ct-edit': { const [k, rid] = id.split(':') as [Kind, string]; st.edit[k] = st.edit[k] === rid ? '' : rid; return done(); }
    case 'ct-toggle': {
      const [k, rid, to] = id.split(':') as [Kind, string, string];
      const v = await verOf(k === 'category' ? 'product_category' : k, rid);
      await act(to === 'off' ? 'Switched off' : 'Switched on', (c) => cat.updateMaster(c, k, { id: rid, expectedVersion: v, active: to === 'on' })); return true;
    }
    case 'ct-new': st.form = st.form === 'new' ? '' : 'new'; st.draft = {}; return done();
    case 'ct-combo-new': st.form = 'combo-new'; st.draft = {}; await R.render(); toDetail(); return true;
    case 'ct-cancel': st.form = ''; st.draft = {}; await R.render(); toDetail(); return true;
    case 'ct-pick': case 'ct-view': st.sel = a === 'ct-pick' && st.sel === id ? '' : id; if (st.form === 'edit') st.form = ''; await R.render(); toDetail(); return true;
    case 'ct-editrow': st.sel = id; st.form = 'edit'; st.draft = {}; await R.render(); toDetail(); return true;
    case 'ct-edit-art': st.form = 'edit'; st.draft = {}; await R.render(); toDetail(); return true;
    case 'ct-col-del': { capture(); st.draft['ct-col'] = (st.draft['ct-col'] ?? '').split(',').filter((x) => x && x !== id).join(','); await R.render(); return true; }
    case 'ct-bom': { const { gotoStyle } = await import('./views-bom.js'); gotoStyle(id); S.view = 'products'; location.hash = '#products'; await R.render(); return true; }
    case 'ct-close': st.sel = ''; if (st.form === 'edit') st.form = ''; return done();
    case 'ct-skus': { const r = await act('SKUs made', (c) => bom.createSkus(c, { styleId: st.sel })); if (r) toast(`${r.created} SKU${r.created === 1 ? '' : 's'} and ${r.barcodes} barcode${r.barcodes === 1 ? '' : 's'} made`); return true; }
    case 'ct-bc': { const r = await act('Barcodes made', (c) => cat.fillEans(c, st.sel)); if (r) toast(`${r.made} barcode${r.made === 1 ? '' : 's'} made`); return true; }
  }
  return false;
}

export async function onSubmit(form: string, f?: HTMLElement): Promise<boolean> {
  if (form === 'ct-master' || form === 'ct-master-edit') {
    const k = f!.dataset.kind as Kind; const C = k === 'category';
    const extra = C ? { hsnCode: val('cm-hsn') || undefined, commodity: val('cm-com') || undefined, gstRate: val('cm-gst') || undefined } : {};
    if (form === 'ct-master') { const r = await act('Saved', (c) => cat.createMaster(c, k, { code: val('cm-code'), name: val('cm-name'), ...extra })); if (r) { st.adding[k] = false; await R.render(); } return true; }
    const rid = f!.dataset.id!; const v = await verOf(C ? 'product_category' : k, rid);
    const r = await act('Saved', (c) => cat.updateMaster(c, k, { id: rid, expectedVersion: v, name: val('cm-name'), ...(C ? { hsnCode: val('cm-hsn') || null, commodity: val('cm-com') || null, gstRate: val('cm-gst') || null } : {}) }));
    if (r) { st.edit[k] = ''; await R.render(); } return true;
  }
  if (form === 'ct-make') {
    const skuId = f!.dataset.sku!; const q = Number(val(`cb-mk-${skuId}`));
    const r = await act('Combos packed', (c) => combo.makeCombos(c, { siteId: K.world.siteId, comboSkuId: skuId, qty: q }));
    if (r) toast(`${r.number}: ${r.qty} × ${r.sku} packed from ${r.used.map((u: { qty: number; sku: string }) => `${u.qty} ${u.sku}`).join(', ')}`); return true;
  }
  if (form === 'ct-combo') {
    const pid = f!.dataset.parent!, sid = f!.dataset.id || '';
    const lines = [...f!.querySelectorAll('input[data-cbline]')].map((e) => ({ colour: (e as HTMLInputElement).dataset.cbline!, qty: Number((e as HTMLInputElement).value || 0) })).filter((l) => l.qty > 0);
    const common = { name: val('cb-name'), packing: val('cb-pack'), rate: val('cb-rate') || null, mrp: val('cb-mrp') || null, launchedOn: val('cb-launch') || null };
    const sizes = checks('cb-size'); const cups = checks('cb-cup');
    if (!sid) {
      const r = await act('Combo saved with its SKUs and barcodes', (c) => combo.createCombo(c, { parentId: pid, code: val('cb-code'), lines, sizes, cups, ...common }));
      if (r) { st.form = ''; st.draft = {}; st.sel = r.id; await R.render(); toDetail(); } return true;
    }
    const v = await verOf('product_style', sid); const status = (val('cb-status') || undefined) as 'active' | 'disable' | undefined;
    const r = await act('Combo saved', (c) => combo.saveCombo(c, { styleId: sid, lines: f!.querySelector('input[data-cbline]') ? lines : undefined, ...common, sizes, status }));
    if (r) { st.form = ''; st.draft = {}; await R.render(); toDetail(); } return true;
  }
  if (form !== 'ct-article') return false;
  const sid = f!.dataset.id || '';
  const fields = {
    name: val('ct-name'), brandId: val('ct-brand') || null, categoryId: val('ct-cat') || null, hsnCode: val('ct-hsn') || undefined, commodity: val('ct-com') || null,
    gstRate: val('ct-gst') || undefined, packing: val('ct-pack'), rate: val('ct-rate') || null, mrp: val('ct-mrp') || null, launchedOn: val('ct-launch') || null,
    sizes: [...new Set([...checks('ct-size'), ...val('ct-size-other').split(',').map((x) => x.trim()).filter(Boolean)])], colours: checks('ct-col'), cups: checks('ct-cup'),
  };
  if (!sid) {
    const r = await act('Article saved with its SKUs and barcodes', (c) => bom.createArticle(c, { code: val('ct-code'), ...fields, status: (val('ct-status') || 'active') as 'active' | 'disable' }));
    if (r) { st.form = ''; st.draft = {}; st.sel = r.id; await R.render(); } return true;
  }
  const v = await verOf('product_style', sid); const status = (val('ct-status') || undefined) as 'active' | 'disable' | undefined;
  const r = await act('Article saved', (c) => bom.saveArticle(c, { styleId: sid, expectedVersion: v, ...fields, status }));
  if (r) { st.form = ''; st.draft = {}; await R.render(); toDetail(); } return true;
}

export async function onChange(t: HTMLInputElement): Promise<boolean> {
  if (t.id === 'ct-col-add' && t.value) { capture(); const now = (st.draft['ct-col'] ?? '').split(',').filter(Boolean); if (!now.includes(t.value)) now.push(t.value); st.draft['ct-col'] = now.join(','); await R.render(); return true; }
  if (t.dataset.ctbc) {
    const [skuId, kind] = t.dataset.ctbc.split('|') as [string, 'piece' | 'box'];
    if (!t.value.trim()) { await R.render(); return true; }
    await act(`${kind === 'piece' ? 'Piece' : 'Box'} barcode saved`, (c) => cat.setEan(c, { skuId, kind, code: t.value.trim() })); return true;
  }
  if (t.id === 'ct-pack') { capture(); await R.render(); return true; }
  if (t.dataset.ctplan) {
    const v = t.value.trim();
    await act(v ? 'Combo sales a month saved; the plan makes its colour SKUs for them' : 'Combo sales cleared', (c) => plan.setItemPlan(c, { itemId: t.dataset.ctplan!, monthlyDemand: v || null })); return true;
  }
  const set: Record<string, () => void> = { 'ct-fb': () => { st.f.brand = t.value; }, 'ct-fc': () => { st.f.cat = t.value; }, 'ct-fs': () => { st.f.status = t.value; } };
  if (!set[t.id]) return false;
  set[t.id](); await R.render(); return true;
}
export async function onInput(t: HTMLInputElement): Promise<boolean> {
  if (t.dataset.cbline !== undefined) { comboCalc(); return true; }
  if (t.id === 'cb-rate' || t.id === 'cb-mrp') { t.dataset.auto = t.value.trim() ? '0' : '1'; if (t.dataset.auto === '1') comboCalc(); return true; }
  if (t.id !== 'ct-q') return false;
  st.f.q = t.value; await R.render(); const el = document.getElementById('ct-q') as HTMLInputElement | null; if (el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length); } return true;
}

// ───────────────────────── combos ─────────────────────────
const inr2 = (n: number) => '₹' + n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
/** "3 pieces · rate ₹68.00 × 3 = ₹204.00 · MRP ₹125.00 × 3 = ₹375.00", from the parent's piece rate and MRP. */
function comboCalcText(pcs: number, parent: { code?: string; rate?: string | null; mrp?: string | null }) {
  if (!pcs) return 'Enter how many pieces of each colour go in one combo. Rate and MRP per combo are then worked out from the parent\'s piece rate and MRP.';
  const part = (label: string, v?: string | null) => (v ? `${label} ${inr2(Number(v))} × ${pcs} = ${inr2(Number(v) * pcs)}` : `${label}: the parent has none`);
  return `${pcs} piece${pcs === 1 ? '' : 's'} in one combo · ${part('rate', parent.rate)} · ${part('MRP', parent.mrp)}. Change either if the combo is priced differently.`;
}
/** Work the pieces, rate and MRP out again while the contents are typed. A rate or MRP typed by hand is kept. */
function comboCalc() {
  const f = document.querySelector('form[data-form=ct-combo]') as HTMLElement | null; if (!f) return;
  const boxes = [...f.querySelectorAll('input[data-cbline]')] as HTMLInputElement[];
  const pcs = boxes.length ? boxes.reduce((a, e) => a + Math.max(0, Math.floor(Number(e.value) || 0)), 0) : Number(f.dataset.pcs || 0);
  const set = (id: string, per: string | undefined) => { const el = document.getElementById(id) as HTMLInputElement | null; if (el && el.dataset.auto === '1') el.value = per && pcs ? (Number(per) * pcs).toFixed(2) : ''; };
  (document.getElementById('cb-pcs') as HTMLInputElement | null)?.setAttribute('value', String(pcs));
  const pc = document.getElementById('cb-pcs') as HTMLInputElement | null; if (pc) pc.value = String(pcs);
  set('cb-rate', f.dataset.prate); set('cb-mrp', f.dataset.pmrp);
  const c = document.getElementById('cb-calc'); if (c) c.textContent = comboCalcText(pcs, { rate: f.dataset.prate, mrp: f.dataset.pmrp });
}
type CD = FD & { create: boolean; make: boolean; planOk: boolean; list: Row[] };
/** "1 Black + 1 White + 1 Navy" */
export const mixText = (row: Row) => ((row.combo_lines ?? []) as { colour: string; qty: number }[]).map((l) => `${l.qty} ${(row.colours as { code: string; name: string }[]).find((c) => c.code === l.colour)?.name ?? l.colour}`).join(' + ');

/** New combo of a parent article, or a change to an existing combo. */
function comboForm(parent: Row, s: Row | null, packed: boolean): Raw {
  const v = (k: string, dflt: unknown = '') => st.draft[k] ?? String(dflt ?? '');
  const lines = new Map(((s?.combo_lines ?? []) as { colour: string; qty: number }[]).map((l) => [l.colour, l.qty]));
  const sizes = (s?.sizes ?? parent.sizes) as string[]; const cups = (s?.cups ?? parent.cups) as string[];
  const pcs = [...lines.values()].reduce((a, q) => a + q, 0);
  return html`<form class="card form" data-form="ct-combo" data-parent="${parent.id}" data-id="${s?.id ?? ''}" data-prate="${parent.rate ?? ''}" data-pmrp="${parent.mrp ?? ''}" data-pcs="${pcs}" id="ct-detail"><h2>${s ? `Change combo ${s.code}` : `New combo of ${parent.code} · ${parent.name}`}</h2>
    <p class="sub">A combo is made from the colour SKUs of ${parent.code}, size by size. It is an article of its own, with its own code, rate, MRP and barcodes. Brand, category and HSN come from ${parent.code}.</p>
    <div class="grid2">${s ? html`<label>Combo code<input value="${s.code}" disabled /></label>` : html`<label>Combo code<input id="cb-code" placeholder="${parent.code}-C3" value="${v('cb-code')}" required /></label>`}
      <label>Combo name<input id="cb-name" value="${v('cb-name', s?.name)}" placeholder="${parent.name} 3-pack" required /></label>
      <label>Packing of the combo<select id="cb-pack">${opts(cat.PACKINGS.map((p) => ({ id: p.name, label: p.pcs > 1 ? `${p.name} (${p.pcs} combos)` : p.name })), v('cb-pack', s?.packing ?? 'Single piece'))}</select></label>
      <label>Pieces in one combo <small>· auto</small><input id="cb-pcs" value="${pcs}" disabled /></label>
      <label>Rate per combo (₹) <small>· auto, can change</small><input id="cb-rate" inputmode="decimal" data-auto="${s ? '0' : '1'}" value="${v('cb-rate', s?.rate)}" /></label>
      <label>MRP per combo (₹) <small>· auto, can change</small><input id="cb-mrp" inputmode="decimal" data-auto="${s ? '0' : '1'}" value="${v('cb-mrp', s?.mrp)}" placeholder="Printed MRP of one combo" /></label>
      <label>Launched on <small>(optional)</small><input id="cb-launch" type="date" value="${v('cb-launch', s?.launched_on)}" /></label>
      ${s ? html`<label>Status<select id="cb-status">${opts(Object.entries(cat.ARTICLE_STATUS).map(([k, t]) => ({ id: k, label: `${STATUS_LABEL[k]}: ${t}` })), v('cb-status', s.status))}</select></label>` : ''}</div>
    <fieldset><legend>What goes in one combo <small>(pieces of each colour; 0 = not in the combo)</small></legend>
      ${packed ? html`<p class="sub">Combos of this kind have been packed, so the contents are fixed: ${mixText(s!)}. Make a new combo article for different contents.</p>` : html`<div class="row">${(parent.colours as { code: string; name: string }[]).map((c) => html`<label class="chk">${c.name} <small class="mono">${c.code}</small> <input class="nm" type="number" min="0" max="50" data-cbline="${c.code}" value="${st.draft['cbl-' + c.code] ?? lines.get(c.code) ?? 0}" aria-label="Pieces of ${c.name}" /></label>`)}</div>`}</fieldset>
    <p class="sub" id="cb-calc">${comboCalcText(pcs, parent)}</p>
    <fieldset><legend>Sizes the combo comes in <small>(from ${parent.code})</small></legend><div class="row">${(parent.sizes as string[]).map((z) => html`<label class="chk"><input type="checkbox" name="cb-size" value="${z}" ${sizes.includes(z) ? raw('checked') : ''} ${s && (s.sizes as string[]).includes(z) ? raw('disabled') : ''} /> ${z}</label>`)}</div></fieldset>
    ${(parent.cups as string[]).length ? html`<fieldset><legend>Cups</legend><div class="row">${(parent.cups as string[]).map((c) => html`<label class="chk"><input type="checkbox" name="cb-cup" value="${c}" ${cups.includes(c) ? raw('checked') : ''} ${s ? raw('disabled') : ''} /> ${c}</label>`)}</div></fieldset>` : ''}
    <p class="sub">Saving makes a combo SKU for every size${(parent.cups as string[]).length ? ' and cup' : ''}, each with its own piece and box barcode.</p>
    <div class="row"><button class="primary" type="submit">Save combo</button><button type="button" data-act="ct-cancel">Cancel</button></div></form>`;
}

function comboDetail(d: CD, row: Row, g: Awaited<ReturnType<typeof combo.getCombo>>, sel: Awaited<ReturnType<typeof bom.getStyle>>): Raw {
  const parent = d.list.find((x) => x.id === row.combo_of);
  if (st.form === 'edit' && d.create && parent) return comboForm(parent, row, g.runs.length > 0);
  const s = g.combo as Row; const pk = s.pcs_per_pack > 1;
  const bc = new Map(sel.skus.map((k: Row) => [k.id, k]));
  const info = html`<div class="kvs">${kv('Combo of', `${s.parent_code} · ${s.parent_name}`)}${kv('In one combo', mixText(row))}${kv('Pieces per combo', String(g.lines.reduce((a, l) => a + l.qty, 0)))}
    ${kv('Brand', row.brand ?? '–')}${kv('Category', row.category_name ?? '–')}${kv('HSN code', s.hsn_code ?? '–')}${kv('Packing', pk ? `${s.packing} (${s.pcs_per_pack} combos)` : s.packing)}
    ${kv('Rate per combo', rs(s.rate))}${kv('MRP per combo', rs(s.mrp))}${kv('Sizes', (s.sizes as string[]).join(', '))}${(s.cups as string[]).length ? kv('Cups', (s.cups as string[]).join(', ')) : ''}${kv('Launched on', s.launched_on ? String(s.launched_on).slice(0, 10) : '–')}</div>`;
  const rows = g.skus.map((k) => { const b = bc.get(k.id) as Row | undefined; return html`<tr><td>${k.size}</td>${(s.cups as string[]).length ? html`<td>${k.cup || '–'}</td>` : ''}<td class="mono">${k.sku}</td>
    <td>${k.parts.map((p) => html`<div><span class="mono">${p.sku ?? p.colour + ' (missing)'}</span> × ${p.qty} <small>· ${p.free} free</small></div>`)}</td>
    <td class="r"><b>${k.canMake}</b></td><td class="r">${k.inStock}</td>
    <td>${d.create ? html`<input class="mono" data-ctbc="${k.id}|piece" value="${b?.ean_piece ?? ''}" inputmode="numeric" placeholder="Scan piece barcode" aria-label="Piece barcode ${esc(k.sku)}" style="width:140px" /><br><input class="mono" data-ctbc="${k.id}|box" value="${b?.ean_box ?? ''}" inputmode="numeric" placeholder="Scan box barcode" aria-label="Box barcode ${esc(k.sku)}" style="width:140px" />` : html`<span class="mono">${b?.ean_piece ?? '–'}</span><br><span class="mono">${b?.ean_box ?? '–'}</span>`}</td>
    ${d.planOk ? html`<td><input class="nm" inputmode="numeric" data-ctplan="${k.itemId}" value="${k.monthly ? Number(k.monthly) : ''}" placeholder="–" aria-label="Combos sold a month, ${esc(k.sku)}" /></td>` : ''}
    ${d.make ? html`<td><form class="row" data-form="ct-make" data-sku="${k.id}"><input class="nm" id="cb-mk-${k.id}" inputmode="numeric" placeholder="Qty" aria-label="How many ${esc(k.sku)} to pack" /><button class="sm" type="submit" ${k.canMake ? '' : raw('disabled')}>Pack</button></form></td>` : ''}</tr>`; });
  return html`<section class="card" id="ct-detail"><div class="row between"><h2>${s.code} · ${s.name} <span class="chip info">Combo</span> ${sChip(s.status)}</h2>
    <div class="row">${d.create ? html`<button class="primary" data-act="ct-edit-art">Edit combo</button>` : ''}${parent ? html`<button data-act="ct-view" data-id="${parent.id}">Open ${parent.code}</button>` : ''}<button data-act="ct-close">Close</button></div></div>
    ${info}${d.create ? '' : html`<p class="sub">Only the business owner, the master-data steward or the engineer can change combos.</p>`}
    <h3>Combo SKUs, their colour SKUs and stock</h3>
    <p class="sub">Each combo SKU is packed from the colour SKUs of the same size. <b>Can pack</b> is how many the free stock at ${'this site'} allows. Packing takes the colour pieces out of stock and puts the combos into the store, in one movement.${d.planOk ? ' <b>Sold / month</b> feeds the production plan: the colour SKUs are planned for it.' : ''}</p>
    ${g.skus.length ? html`<div class="scroll"><table class="mini"><thead><tr><th>Size</th>${(s.cups as string[]).length ? html`<th>Cup</th>` : ''}<th>Combo SKU</th><th>Made from</th><th class="r">Can pack</th><th class="r">In stock</th><th>Piece / box barcode</th>${d.planOk ? html`<th>Sold / month</th>` : ''}${d.make ? html`<th>Pack combos</th>` : ''}</tr></thead><tbody>${rows}</tbody></table></div>` : html`<p class="empty">No combo SKUs yet.</p>`}
    ${g.runs.length ? html`<h3>Packed</h3><div class="scroll"><table class="mini"><thead><tr><th>No.</th><th>Combo SKU</th><th class="r">Combos</th><th>By</th><th>When</th></tr></thead><tbody>${g.runs.map((r: Row) => html`<tr><td class="mono">${r.number}</td><td class="mono">${r.sku}</td><td class="r">${r.qty}</td><td>${r.who ?? ''}</td><td>${new Date(r.made_at).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })}</td></tr>`)}</tbody></table></div>` : ''}</section>`;
}
