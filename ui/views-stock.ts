// Stock management: MSL (minimum stock, reorder level and quantity for every material) and the warehouse layout
// (rows, racks and shelves, and which article sits on which shelf in what quantity).
import { html, qty, esc, dateOnly, type Raw } from './lib.js';
import { uid, read, val, act, head, denied, R, opts, S, toast } from './ctx.js';
import * as wh from '../src/domain/warehouses.js';
import * as lv from '../src/domain/stock-levels.js';
import * as mm from '../src/domain/material-msl.js';
import JsBarcode from 'jsbarcode';
import { can } from '../src/core/permissions.js';

const ANY = { anySite: true } as const;
type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const st = { lvl: '' as string, q: '', wh: '', shelf: '', find: '', open: new Set<string>() };
const TONE: Record<string, [string, string]> = { below_msl: ['bad', 'Below MSL'], reorder: ['warn', 'Reorder'], ok: ['ok', 'OK'], unset: ['neutral', 'No levels'] };
const chip = (s: string) => html`<span class="chip ${TONE[s][0]}">${TONE[s][1]}</span>`;

// ───────────── MSL ─────────────
const tiles = (n: (s: string) => number) => html`<section class="card crm-sum">${(['below_msl', 'reorder', 'ok', 'unset'] as const).map((s) => html`<button class="crm-k tile-btn ${st.lvl === s ? 'on' : ''}" data-act="sm-lvl" data-id="${st.lvl === s ? '' : s}"><span>${TONE[s][1]}</span><b class="${s === 'below_msl' && n(s) ? 'bad-t' : s === 'reorder' && n(s) ? 'warn-t' : ''}">${n(s)}</b></button>`)}</section>`;
const levelBox = (edit: boolean, key: string, k: string, v: number | null, what: string) => edit ? html`<input class="nm" data-lvx="${key}|${k}" value="${v ?? ''}" inputmode="decimal" aria-label="${k} ${esc(what)}" />` : html`${v ?? '–'}`;
const searchBox = (ph: string) => html`<div class="row"><input id="sm-q" type="search" placeholder="${ph}" value="${st.q}" style="flex:1;min-width:180px" aria-label="Search" />${st.lvl ? html`<button class="sm" data-act="sm-lvl" data-id="">Show all</button>` : ''}</div>`;
const collect = () => { const m = new Map<string, Record<string, string>>(); document.querySelectorAll('input[data-lvx]').forEach((e) => { const x = e as HTMLInputElement; const [id, k] = x.dataset.lvx!.split('|'); m.set(id, { ...(m.get(id) ?? {}), [k]: x.value.trim() }); }); return m; };
const same = (a: string, n: number | null) => (a === '' ? n == null : n != null && Number(a) === n);

/** Material type MSL: all materials of a type and their colours added up. */
export async function mslTypeView(): Promise<Raw> {
  const d = await read(async (db) => ({ rows: await lv.typeLevels(db, uid()), edit: await can(db, uid(), 'mtype.manage', ANY) }));
  if (!d.rows) return denied('Material type MSL', 'Minimum stock by type.', 'Your role cannot see stock levels.');
  const q = st.q.toLowerCase();
  const rows = (d.rows as Row[]).filter((r) => (!q || `${r.code} ${r.name}`.toLowerCase().includes(q)) && (!st.lvl || r.status === st.lvl));
  return html`${head('Material type MSL', 'One level for a whole material type: every material of the type and all their colours added up, e.g. all knit fabric together. Use it to watch the total; set levels for single materials and colours on the colour-wise tab.', d.edit ? html`<button class="primary" data-act="sm-type-save">Save levels</button>` : undefined)}
    ${tiles((s) => (d.rows as Row[]).filter((r) => r.status === s).length)}
    <section class="card">${searchBox('Type code or name')}<div class="scroll"><table class="mini"><thead><tr><th>Material type</th><th class="r">Materials</th><th class="r">Stock</th><th class="r">Coming</th><th>MSL</th><th>Reorder at</th><th>Reorder qty</th><th>Level</th><th class="r">Buy</th></tr></thead>
    <tbody>${rows.map((r) => html`<tr><td><b>${r.name}</b><br><small class="mono">${r.code} · ${r.kind.toLowerCase()}</small></td><td class="r">${r.n_materials}${r.n_colours ? html`<br><small>${r.n_colours} colours</small>` : ''}</td>
      <td class="r">${qty(String(r.stock))} ${r.unit}</td><td class="r">${qty(String(r.on_order + r.hold))}</td><td>${levelBox(d.edit, r.id, 'msl', r.msl, r.name)}</td><td>${levelBox(d.edit, r.id, 'rl', r.rl, r.name)}</td><td>${levelBox(d.edit, r.id, 'rq', r.rq, r.name)}</td>
      <td>${chip(r.status)}</td><td class="r">${r.buy ? html`<b>${qty(String(r.buy))}</b>` : '–'}</td></tr>`)}</tbody></table></div>${rows.length ? '' : html`<p class="empty">Nothing matches.</p>`}</section>`;
}

/** Finished goods MSL: one line per article (cups, colours, sizes, stock, MSL, sales, pending orders); Details shows it cup, colour and size wise. */
export async function mslFgView(): Promise<Raw> {
  const d = await read(async (db) => ({ rows: await lv.fgLevels(db, uid()), edit: await can(db, uid(), 'item.edit', ANY) }));
  if (!d.rows) return denied('Finished goods MSL', 'Minimum stock of finished goods.', 'Your role cannot see stock levels.');
  const all = d.rows as Row[];
  const uniq = (k: string, n: string) => [...new Map(all.filter((a) => a[k]).map((a) => [a[k] as string, a[n] as string])).entries()].map(([id, label]) => ({ id, label })).sort((x, y) => x.label.localeCompare(y.label));
  const inBC = (a: Row) => (!fg.brand || a.brand_id === fg.brand) && (!fg.cat || a.category_id === fg.cat);
  const rows = all.filter((a) => inBC(a) && (!fg.art || a.style_id === fg.art) && (!st.lvl || a.status === st.lvl || (a.skus as Row[]).some((k) => k.status === st.lvl)));
  const skus = rows.flatMap((a) => a.skus as Row[]);
  const list = (xs: string[]) => (xs.length ? html`<small>${xs.join(', ')}</small>` : html`<small class="muted">–</small>`);
  const detail = (a: Row) => { const ks = a.skus as Row[]; const hasCup = ks.some((k) => k.cup); const se = a.seasons as Row;
    const n = (x: number) => (x ? qty(String(x)) : html`<small class="muted">0</small>`);
    return html`<tr class="rt-sub"><td colspan="10"><div class="scroll"><table class="mini msl-detail"><thead>
      <tr><th rowspan="2">Colour</th>${hasCup ? html`<th rowspan="2">Cup</th>` : ''}<th rowspan="2">Size</th><th rowspan="2">SKU</th><th colspan="2" class="c">${se.summer.label}</th><th colspan="2" class="c">${se.winter.label}</th>
        <th rowspan="2" class="r">Current MSL</th><th rowspan="2" class="r">Last MSL</th><th rowspan="2">Revised on</th><th rowspan="2" class="r" title="Sale during the lead time (${a.lead} days) at last year's pace for the season coming up">Suggested MSL</th><th rowspan="2">New MSL</th></tr>
      <tr><th class="r">Order</th><th class="r">Sale</th><th class="r">Order</th><th class="r">Sale</th></tr></thead>
    <tbody>${ks.map((k) => html`<tr><td>${k.colour_name}</td>${hasCup ? html`<td>${k.cup || '–'}</td>` : ''}<td>${k.size}</td><td><small class="mono">${k.code}</small></td>
      <td class="r">${n(k.ord_s)}</td><td class="r">${n(k.sale_s)}</td><td class="r">${n(k.ord_w)}</td><td class="r">${n(k.sale_w)}</td>
      <td class="r"><b>${k.msl ?? '–'}</b></td><td class="r">${k.msl_prev ?? '–'}</td><td>${k.msl_revised_on ? dateOnly(k.msl_revised_on) : '–'}</td>
      <td class="r">${k.suggested ?? '–'}${k.suggested != null && k.suggested !== k.msl ? html` <button class="sm ghost" data-act="sm-fg-use" data-id="${k.id}" data-v="${k.suggested}" title="Put the suggestion in the New MSL box">use</button>` : ''}</td>
      <td>${d.edit ? html`<input class="nm" data-lvx="${k.id}|msl" value="${k.msl ?? ''}" inputmode="decimal" aria-label="New MSL ${esc(k.code)}" />` : html`${k.msl ?? '–'}`}</td></tr>`)}</tbody></table></div>
      ${d.edit ? html`<div class="row"><button class="sm" data-act="sm-fg-useall" data-id="${a.style_id}">Use all suggestions</button><button class="sm primary" data-act="sm-fg-save">Save new MSL</button><small class="sub">Order: pieces customers ordered in the season. Sale: pieces dispatched. Suggested MSL covers ${a.lead} days of sale (the production lead time) at last year's pace for the season coming up.</small></div>` : ''}</td></tr>`; };
  return html`${head('Finished goods MSL', 'Each article with its cups, colours and sizes: stock that passed quality, the MSL, the average monthly sale (dispatches over the last 6 months) and customer orders not yet dispatched. Details shows every cup, colour and size, where the levels are set.', d.edit ? html`<button class="primary" data-act="sm-fg-save">Save levels</button>` : undefined)}
    ${tiles((s) => skus.filter((k) => k.status === s).length)}
    <section class="card"><div class="row"><select id="fg-brand" aria-label="Brand">${opts(uniq('brand_id', 'brand'), fg.brand, 'All brands')}</select>
      <select id="fg-cat" aria-label="Category">${opts(uniq('category_id', 'category'), fg.cat, 'All categories')}</select>
      <select id="fg-art" aria-label="Article">${opts(all.filter(inBC).map((a) => ({ id: a.style_id, label: `${a.code} · ${a.name}` })), fg.art, 'All articles')}</select>
      ${st.lvl ? html`<button class="sm" data-act="sm-lvl" data-id="">Show all</button>` : ''}</div>
    <div class="scroll"><table class="mini"><thead><tr><th>Article</th><th>Cups</th><th>Colours</th><th>Sizes</th><th class="r">Stock</th><th class="r">MSL</th><th class="r">Avg monthly sale</th><th class="r">Pending orders</th><th>Level</th><th></th></tr></thead>
    <tbody>${rows.map((a) => { const o = st.open.has(a.style_id); return html`<tr><td><b class="mono">${a.code}</b><br><small>${a.name}</small>${a.brand ? html`<br><small class="muted">${a.brand}${a.category ? ' · ' + a.category : ''}</small>` : ''}</td>
      <td>${list(a.cups)}</td><td>${list(a.colours)}</td><td>${list(a.sizes)}</td><td class="r"><b>${qty(String(a.stock))}</b>${a.hold ? html`<br><small>${qty(String(a.hold))} on QC hold</small>` : ''}</td>
      <td class="r">${a.msl ?? '–'}</td><td class="r">${a.avg_sale ? qty(String(a.avg_sale)) : '–'}</td><td class="r">${a.pending ? html`<b>${qty(String(a.pending))}</b>` : '–'}</td><td>${chip(a.status)}</td>
      <td><button class="sm ${o ? 'primary' : ''}" data-act="sm-fg-open" data-id="${a.style_id}">${o ? 'Hide' : 'Details'}</button></td></tr>${o ? detail(a) : ''}`; })}</tbody></table></div>${rows.length ? '' : html`<p class="empty">Nothing matches.</p>`}</section>`;
}
const fg = { brand: '', cat: '', art: '' };

/** Material MSL: each material with its colours, stock, MSL and monthly usage; Details shows it colour by colour, where it is used, and a suggested MSL. */
const mt = { type: '', open: new Set<string>(), arts: new Set<string>() };
export async function mslView(): Promise<Raw> {
  const d = await read(async (db) => ({ rows: await mm.materialMsl(db, uid()), edit: await can(db, uid(), 'item.edit', ANY) }));
  if (!d.rows) return denied('Material MSL', 'Minimum stock of materials.', 'Your role cannot see stock levels.');
  type M = NonNullable<typeof d.rows>[number];
  const q = st.q.toLowerCase();
  const all = d.rows as M[];
  const types = [...new Set(all.map((x) => x.type_name).filter(Boolean) as string[])].sort().map((t) => ({ id: t, label: t }));
  const rows = all.filter((x) => (!mt.type || x.type_name === mt.type) && (!q || `${x.code} ${x.name}`.toLowerCase().includes(q) || x.colours.some((c) => `${c.code} ${c.name}`.toLowerCase().includes(q)))
    && (!st.lvl || x.status === st.lvl || x.colours.some((c) => c.status === st.lvl)));
  const n = (s: string) => all.flatMap((x): { status: string }[] => (x.colours.length ? x.colours : [x])).filter((x) => x.status === s).length;
  const f2 = (v: number) => (v ? qty(String(Math.round(v * 100) / 100)) : html`<small class="muted">0</small>`);
  const used = (c: Row) => { const arts = (c.articles ?? []) as Row[];
    if (!arts.length) return html`<small class="muted">not in any approved BOM</small>`;
    if (arts.length === 1) return html`<b class="mono">${arts[0].code}</b> <small>${arts[0].name} · ${Math.round(arts[0].per_piece * 10000) / 10000} ${c.unit}/pc</small>`;
    const o = mt.arts.has(c.id); return html`<button class="sm ${o ? 'primary' : ''}" data-act="sm-mt-arts" data-id="${c.id}">${arts.length} articles ${o ? '▴' : '▾'}</button> <small class="muted">${arts.map((a) => a.code).join(', ')}</small>`; };
  /** The articles that use one colour of the material: their SKUs, the SKUs' MSL and sale, and the material that MSL ties up. */
  const artTable = (c: Row) => html`<tr><td></td><td colspan="8"><table class="mini"><thead><tr><th>Article</th><th class="r">SKUs</th><th class="r">Average per piece</th><th class="r">SKU MSL (pcs)</th><th class="r">Average sale / month (pcs)</th><th class="r">Material used / month</th><th class="r">Material for the SKU MSL</th></tr></thead>
    <tbody>${((c.articles ?? []) as Row[]).map((a) => html`<tr><td><b class="mono">${a.code}</b> <small>${a.name}</small></td><td class="r">${a.skus}</td><td class="r">${Math.round(a.per_piece * 10000) / 10000} ${c.unit}</td><td class="r">${a.fg_msl ? qty(String(a.fg_msl)) : '–'}</td>
      <td class="r">${a.sale ? qty(String(Math.round(a.sale))) : '–'}</td><td class="r">${f2(a.monthly)} ${a.monthly ? c.unit : ''}</td><td class="r">${a.need_msl ? html`${f2(a.need_msl)} ${c.unit}` : '–'}</td></tr>`)}</tbody></table></td></tr>`;
  const detail = (x: M) => { const lines: Row[] = x.colours.length ? (x.colours as Row[]) : [x as Row];
    return html`<tr class="rt-sub"><td colspan="8"><div class="scroll"><table class="mini msl-detail"><thead><tr><th>${x.colours.length ? 'Colour' : 'Material'}</th><th class="r">Stock</th><th class="r">Monthly usage</th><th>Used in (average per piece)</th><th class="r">Current MSL</th><th class="r">Last MSL</th><th>Revised on</th><th class="r" title="Usage during the lead time (${x.lead} days)">Suggested MSL</th><th>New MSL</th></tr></thead>
    <tbody>${lines.map((c) => html`<tr><td>${c.colour ? html`${c.name}` : html`<b>${c.name}</b>`}<br><small class="mono">${c.code}</small></td><td class="r">${qty(String(c.stock))} ${c.unit}</td><td class="r">${f2(c.monthly)} ${c.monthly ? c.unit : ''}</td><td>${used(c)}</td>
      <td class="r"><b>${c.msl ?? '–'}</b></td><td class="r">${c.msl_prev ?? '–'}</td><td>${c.msl_revised_on ? dateOnly(c.msl_revised_on) : '–'}</td>
      <td class="r">${c.suggested ?? '–'}${c.suggested != null && c.suggested !== c.msl && d.edit ? html` <button class="sm ghost" data-act="sm-fg-use" data-id="${c.id}" data-v="${c.suggested}" title="Put the suggestion in the New MSL box">use</button>` : ''}</td>
      <td>${d.edit ? html`<input class="nm" data-lvx="${c.id}|msl" value="${c.msl ?? ''}" inputmode="decimal" aria-label="New MSL ${esc(c.code)}" />` : html`${c.msl ?? '–'}`}</td></tr>${mt.arts.has(c.id) ? artTable(c) : ''}`)}
      ${x.colours.length ? html`<tr><td><b>All colours</b></td><td class="r"><b>${qty(String(x.stock))} ${x.unit}</b></td><td class="r"><b>${f2(x.monthly)}</b> ${x.monthly ? x.unit : ''}</td><td></td><td class="r"><b>${x.msl ?? '–'}</b></td><td class="r">${x.msl_prev ?? '–'}</td><td>${x.msl_revised_on ? dateOnly(x.msl_revised_on) : '–'}</td><td class="r">${x.suggested ?? '–'}</td><td><small class="muted">adds up the colours</small></td></tr>` : ''}</tbody></table></div>
      ${d.edit ? html`<div class="row"><button class="sm" data-act="sm-fg-useall">Use all suggestions</button><button class="sm primary" data-act="sm-fg-save">Save new MSL</button><small class="sub">Monthly usage: pieces dispatched a month (last 6 months) × the approved BOMs, with wastage. Suggested MSL covers ${x.lead} days of usage (the lead time).${x.colours.length ? ' The material\'s MSL is its colours added up and changes with them.' : ''}</small></div>` : ''}</td></tr>`; };
  return html`${head('Material MSL', 'Each material with its colours: stock that passed quality, the MSL, and how much production uses a month. Details shows it colour by colour, which articles use it, and a suggested MSL.')}
    ${tiles(n)}
    <section class="card"><div class="row"><input id="sm-q" type="search" placeholder="Material or colour" value="${st.q}" style="flex:1;min-width:180px" aria-label="Search materials" />
      <select id="mt-type" aria-label="Type">${opts(types, mt.type, 'All types')}</select>${st.lvl ? html`<button class="sm" data-act="sm-lvl" data-id="">Show all</button>` : ''}</div>
    <div class="scroll"><table class="mini"><thead><tr><th>Material</th><th>Colours</th><th class="r">Stock</th><th class="r">MSL</th><th class="r">Monthly usage</th><th class="r">Coming</th><th>Level</th><th></th></tr></thead>
    <tbody>${rows.map((x) => { const o = mt.open.has(x.id); return html`<tr><td><b>${x.name}</b><br><small class="mono">${x.code}</small>${x.type_name ? html` <small class="muted">· ${x.type_name}</small>` : ''}</td>
      <td>${x.colours.length ? html`<small>${x.colours.map((c) => c.name.replace(x.name, '').replace(/^[,\s]+/, '') || c.colour).join(', ')}</small>` : html`<small class="muted">–</small>`}</td>
      <td class="r"><b>${qty(String(x.stock))}</b> ${x.unit}</td><td class="r">${x.msl ?? '–'}</td><td class="r">${f2(x.monthly)}${x.monthly ? ' ' + x.unit : ''}</td><td class="r">${x.on_order + x.hold ? qty(String(x.on_order + x.hold)) : '–'}</td><td>${chip(x.status)}</td>
      <td><button class="sm ${o ? 'primary' : ''}" data-act="sm-mt-open" data-id="${x.id}">${o ? 'Hide' : 'Details'}</button></td></tr>${o ? detail(x) : ''}`; })}</tbody></table></div>${rows.length ? '' : html`<p class="empty">Nothing matches.</p>`}</section>`;
}

// ───────────── warehouse layout and allotment ─────────────
export async function storageView(): Promise<Raw> {
  const d = await read(async (db) => {
    const list = await wh.listWarehouses(db, uid()); if (!list) return null;
    const active = (list.rows as Row[]).filter((r) => r.status === 'active');
    if (!active.some((r) => r.id === st.wh)) st.wh = active[0]?.id ?? '';
    return { ...list, active, lay: st.wh ? await wh.layout(db, uid(), st.wh) : null, items: list.allot ? await wh.allotable(db) : [], found: st.find ? await wh.whereIs(db, uid(), st.find) : null };
  });
  if (!d) return denied('Warehouse management', 'Rows, racks and shelves.', 'Your role cannot see warehouses.');
  if (!d.active.length) return html`${head('Warehouse management', 'Rows, racks and shelves of each warehouse.')}<section class="card"><p class="empty">Add a warehouse under Masters → Warehouses first.</p></section>`;
  const places = (d.lay?.places ?? []) as Row[]; const allot = (d.lay?.allot ?? []) as Row[];
  const kids = (id: string) => places.filter((p) => p.parent_id === id && p.status === 'active');
  const on = (shelf: string) => allot.filter((a) => a.location_id === shelf);
  const w = places.find((p) => p.level === 'WAREHOUSE')!;
  const rowsOf = kids(w.id); const racksOf = rowsOf.flatMap((r) => kids(r.id)); const shelvesOf = racksOf.flatMap((k) => kids(k.id));
  const most = (xs: Row[], f: (x: Row) => number) => (xs.length ? Math.max(...xs.map(f)) : 0);
  const shelf = (s: Row) => { const a = on(s.id); return html`<button class="wh-shelf ${a.length ? 'full' : ''} ${st.shelf === s.id ? 'sel' : ''}" data-act="sm-shelf" data-id="${s.id}" title="${s.code}${a.length ? ' · ' + a.map((x) => `${x.code} ${x.qty}`).join(', ') : ' · empty'}">
    <b>${s.name.replace('Shelf ', 'S')}</b>${a.length ? html`${a.slice(0, 2).map((x) => html`<small><span class="mono">${x.code}</span> ${qty(String(x.qty))} ${x.unit}</small>`)}${a.length > 2 ? html`<small>+${a.length - 2} more</small>` : ''}` : html`<small class="muted">empty</small>`}</button>`; };
  const rack = (k: Row) => html`<div class="wh-rack"><div class="wh-line"><b>${k.name}</b> <small class="mono">${k.code}</small> <small>${kids(k.id).filter((x) => on(x.id).length).length}/${kids(k.id).length} in use</small></div><div class="wh-shelves">${kids(k.id).length ? kids(k.id).map(shelf) : html`<small class="muted">No shelves</small>`}</div></div>`;
  const row = (r: Row) => html`<div class="wh-row"><div class="wh-line"><b>${r.name}</b> <small class="mono">${r.code}</small> <small>${kids(r.id).length} racks</small><button class="sm ghost" data-act="sm-print" data-id="${r.id}">Print this row's shelf barcodes</button></div><div class="wh-racks">${kids(r.id).map(rack)}</div></div>`;
  const sel = places.find((p) => p.id === st.shelf && p.level === 'SHELF');
  const panel = sel ? html`<section class="card wh-panel"><div class="row between"><h2>Shelf <span class="mono">${sel.code}</span></h2><div class="row"><button class="sm" data-act="sm-print" data-id="${sel.id}">Print barcode</button><button class="sm" data-act="sm-shelf" data-id="">Close</button></div></div>
    ${on(sel.id).length ? html`<table class="mini"><thead><tr><th>Material or article</th><th class="r">Quantity</th><th>Note</th><th>Put by</th></tr></thead><tbody>${on(sel.id).map((a) => html`<tr><td><b class="mono">${a.code}</b><br><small>${a.name}</small></td>
      <td class="r">${qty(String(a.qty))} ${a.unit}</td><td><small>${a.note ?? ''}</small></td><td><small>${a.who}${a.updated_at ? ' · ' + dateOnly(String(a.updated_at).slice(0, 10)) : ''}</small></td></tr>`)}</tbody></table>` : html`<p class="empty">Nothing on this shelf yet.</p>`}
    <p class="sub">The store team puts material on shelves from their app when goods are received: they scan the shelf barcode and the material.</p></section>` : '';
  const found = d.found ? html`<div class="scroll"><table class="mini"><thead><tr><th>Material or article</th><th>Warehouse</th><th>Shelf</th><th class="r">Quantity</th></tr></thead><tbody>${(d.found as Row[]).map((f) => html`<tr class="pick" data-act="sm-goto" data-id="${f.warehouse_id}" data-shelf="${f.shelf}"><td><b class="mono">${f.code}</b> <small>${f.name}</small></td><td>${f.warehouse}</td><td class="mono">${f.shelf}</td><td class="r">${qty(String(f.qty))} ${f.unit}</td></tr>`)}</tbody></table></div>${(d.found as Row[]).length ? '' : html`<p class="empty">Not on any shelf.</p>`}` : '';
  const setup = d.edit ? html`<section class="card"><h2>Rows, racks and shelves</h2><form class="row" data-form="sm-setup">
      <label>Rows <input id="sm-rows" type="number" min="1" max="50" value="${rowsOf.length || 1}" required /></label>
      <label>Racks in each row <input id="sm-racks" type="number" min="1" max="50" value="${most(rowsOf, (r) => kids(r.id).length) || 1}" required /></label>
      <label>Shelves in each rack <input id="sm-shelves" type="number" min="1" max="50" value="${most(racksOf, (k) => kids(k.id).length) || 1}" required /></label>
      <button class="primary" type="submit">Set up</button></form>
    <p class="sub">Shelf codes are made from the warehouse, row, rack and shelf, e.g. <span class="mono">${(shelvesOf[0]?.code as string | undefined) ?? 'WH01-R1-K1-S1'}</span>. Setting up only adds what is missing; nothing is removed.</p></section>` : '';
  return html`${head('Warehouse management', 'Pick a warehouse, set how many rows, racks and shelves it has, print a barcode for each shelf, and see what is kept where. The store team puts material on the shelves from their app.', shelvesOf.length ? html`<button class="primary" data-act="sm-print" data-id="${w.id}">Print all shelf barcodes (${shelvesOf.length})</button>` : undefined)}
    <section class="card"><div class="row"><label>Warehouse <select id="sm-wh">${opts(d.active.map((r: Row) => ({ id: r.id, label: `${r.name} · ${r.department ?? ''}` })), st.wh)}</select></label>
      <input id="sm-find" type="search" placeholder="Where is a material? code or name" value="${st.find}" style="flex:1;min-width:200px" aria-label="Find a material" /></div>${found}</section>
    <section class="card crm-sum"><div class="crm-k"><span>Rows</span><b>${rowsOf.length}</b></div><div class="crm-k"><span>Racks</span><b>${racksOf.length}</b></div>
      <div class="crm-k"><span>Shelves</span><b>${shelvesOf.length}</b></div><div class="crm-k"><span>Shelves in use</span><b>${shelvesOf.filter((x) => on(x.id).length).length}</b></div><div class="crm-k"><span>Materials</span><b>${new Set(allot.map((a) => a.item_id)).size}</b></div></section>
    ${setup}${panel}
    <section class="card"><h2>${w.name}</h2><div class="wh-rows">${rowsOf.length ? rowsOf.map(row) : html`<p class="empty">No rows yet. Set up the rows, racks and shelves above.</p>`}</div></section>`;
}

/** Print a barcode label for every shelf under a place (the warehouse, a row, a rack or one shelf). */
function printShelves(places: Row[], rootId: string, whName: string) {
  const under = (id: string): Row[] => { const p = places.find((x) => x.id === id); if (!p) return []; return p.level === 'SHELF' ? [p] : places.filter((x) => x.parent_id === id && x.status === 'active').flatMap((x) => under(x.id)); };
  const shelves = under(rootId);
  const byId = new Map(places.map((p) => [p.id as string, p]));
  const label = (s: Row) => { const k = byId.get(s.parent_id), r = k ? byId.get(k.parent_id) : null;
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    try { JsBarcode(svg, s.code, { format: 'CODE128', displayValue: false, height: 50, width: 2, margin: 0 }); } catch { return ''; }
    return `<div class="l"><div class="w">${esc(whName)}</div>${svg.outerHTML}<div class="c">${esc(s.code)}</div><div class="p">${esc(r?.name ?? '')} · ${esc(k?.name ?? '')} · ${esc(s.name)}</div></div>`; };
  const f = document.createElement('iframe'); f.style.position = 'fixed'; f.style.width = '0'; f.style.height = '0'; f.style.border = '0'; document.body.appendChild(f);
  const doc = f.contentDocument!;
  doc.open(); doc.write(`<!doctype html><html><head><title>Shelf barcodes</title><style>@page{size:A4;margin:8mm}body{font-family:Arial,sans-serif;margin:0;display:grid;grid-template-columns:repeat(3,1fr);gap:4mm}
    .l{border:1px dashed #999;padding:3mm;text-align:center;break-inside:avoid;height:32mm;box-sizing:border-box}.l svg{width:100%;height:14mm}.w{font-size:8pt;color:#555}.c{font:700 12pt monospace;margin-top:1mm}.p{font-size:8pt}</style></head><body>${shelves.map(label).join('')}</body></html>`);
  doc.close();
  setTimeout(() => { f.contentWindow?.focus(); f.contentWindow?.print(); setTimeout(() => f.remove(), 1000); }, 200);
  return shelves.length;
}

export async function onClick(t: HTMLElement): Promise<boolean> {
  const b = t.closest('[data-act^="sm-"], [data-act="wh-layout"]') as HTMLElement | null; if (!b) return false;
  const id = b.dataset.id ?? '', v = Number(b.dataset.v);
  switch (b.dataset.act) {
    case 'wh-layout': st.wh = id; st.shelf = ''; S.view = 'storage'; location.hash = '#storage'; await R.render(); return true;
    case 'sm-lvl': st.lvl = id; await R.render(); return true;
    case 'sm-lv-save': {
      const vals = new Map<string, Record<string, string>>();
      document.querySelectorAll('input[data-lv]').forEach((e) => { const x = e as HTMLInputElement; const [iid, k] = x.dataset.lv!.split('|'); vals.set(iid, { ...(vals.get(iid) ?? {}), [k]: x.value.trim() }); });
      await act('Stock levels saved', async (c) => {
        let last: unknown;
        for (const [iid, x] of vals) {
          const cur = (await c.db.query('SELECT version, min_stock::float AS msl, reorder_level::float AS rl, reorder_qty::float AS rq FROM item WHERE id=$1', [iid])).rows[0];
          const same = (a: string, n: number | null) => (a === '' ? n == null : n != null && Number(a) === n);
          if (same(x.msl, cur.msl) && same(x.rl, cur.rl) && same(x.rq, cur.rq)) continue;
          last = await lv.setStockLevels(c, { itemId: iid, expectedVersion: cur.version, minStock: x.msl, reorderLevel: x.rl, reorderQty: x.rq });
        }
        return last;
      });
      return true;
    }
    case 'sm-fg-use': { const e = document.querySelector(`input[data-lvx="${id}|msl"]`) as HTMLInputElement | null; if (e) e.value = (t.closest('[data-v]') as HTMLElement).dataset.v ?? ''; return true; }
    case 'sm-fg-useall': { t.closest('tr.rt-sub')?.querySelectorAll('[data-act="sm-fg-use"]').forEach((b) => { const x = b as HTMLElement; const e = document.querySelector(`input[data-lvx="${x.dataset.id}|msl"]`) as HTMLInputElement | null; if (e) e.value = x.dataset.v ?? ''; }); return true; }
    case 'sm-mt-arts': if (mt.arts.has(id)) mt.arts.delete(id); else mt.arts.add(id); await R.render(); return true;
    case 'sm-mt-open': if (mt.open.has(id)) mt.open.delete(id); else mt.open.add(id); await R.render(); return true;
    case 'sm-fg-open': if (st.open.has(id)) st.open.delete(id); else st.open.add(id); await R.render(); return true;
    case 'sm-type-save': {
      const vals = collect();
      await act('Stock levels saved', async (c) => { let last: unknown; for (const [tid, x] of vals) {
        const cur = (await c.db.query('SELECT min_stock::float AS msl, reorder_level::float AS rl, reorder_qty::float AS rq FROM material_type WHERE id=$1', [tid])).rows[0];
        if (same(x.msl, cur.msl) && same(x.rl, cur.rl) && same(x.rq, cur.rq)) continue;
        last = await lv.setTypeLevels(c, { typeId: tid, minStock: x.msl, reorderLevel: x.rl, reorderQty: x.rq }); } return last; });
      return true;
    }
    case 'sm-fg-save': {
      const vals = collect();
      await act('Stock levels saved', async (c) => { let last: unknown; for (const [iid, x] of vals) {
        const cur = (await c.db.query('SELECT version, min_stock::float AS msl, reorder_level::float AS rl, reorder_qty::float AS rq FROM item WHERE id=$1', [iid])).rows[0];
        if (same(x.msl ?? '', cur.msl) && (x.rl === undefined || same(x.rl, cur.rl)) && (x.rq === undefined || same(x.rq, cur.rq))) continue;
        // a higher MSL lifts the make-at level with it, so stock is made before it falls below the minimum
        const rl = x.rl ?? (x.msl && cur.rl != null && cur.rl < Number(x.msl) ? x.msl : undefined);
        last = await lv.setStockLevels(c, { itemId: iid, expectedVersion: cur.version, minStock: x.msl, reorderLevel: rl, reorderQty: x.rq }); } return last; });
      return true;
    }
    case 'sm-add': { const n = Number((document.getElementById(`wh-n-${id}`) as HTMLInputElement).value); await act('Added', (c) => wh.addPlaces(c, { parentId: id, count: n })); return true; }
    case 'sm-rename': { const name = prompt('New name', b.dataset.name ?? ''); if (name) await act('Renamed', (c) => wh.updatePlace(c, { id, expectedVersion: v, name })); return true; }
    case 'sm-off': if (confirm('Switch this off? Everything inside it is switched off too.')) await act('Switched off', (c) => wh.updatePlace(c, { id, expectedVersion: v, active: false })); return true;
    case 'sm-shelf': st.shelf = st.shelf === id ? '' : id; await R.render(); return true;
    case 'sm-print': { const lay = await read((db) => wh.layout(db, uid(), st.wh)); if (!lay) return true; const w = (lay.places as Row[]).find((p) => p.level === 'WAREHOUSE');
      const n = printShelves(lay.places as Row[], id, w?.name ?? ''); if (!n) toast('No shelves to print here', 'bad'); return true; }
    case 'sm-set': { const q = (document.getElementById(`sm-q-${id}`) as HTMLInputElement).value; await act('Saved', (c) => wh.allot(c, { shelfId: st.shelf, itemId: id, qty: q })); return true; }
    case 'sm-remove': await act('Taken off the shelf', (c) => wh.allot(c, { shelfId: st.shelf, itemId: id, qty: 0 })); return true;
    case 'sm-goto': { st.wh = id; const code = b.dataset.shelf; const s = await read(async (db) => (await db.query('SELECT id FROM location WHERE code=$1', [code])).rows[0]?.id); st.shelf = s ?? ''; await R.render(); return true; }
  }
  return false;
}
export async function onChange(t: HTMLElement): Promise<boolean> {
  if (t.id === 'mt-type') { mt.type = (t as HTMLSelectElement).value; await R.render(); return true; }
  if (t.id === 'fg-brand' || t.id === 'fg-cat' || t.id === 'fg-art') { const v = (t as HTMLSelectElement).value; if (t.id === 'fg-brand') { fg.brand = v; fg.art = ''; } else if (t.id === 'fg-cat') { fg.cat = v; fg.art = ''; } else fg.art = v; await R.render(); return true; }
  if (t.id === 'sm-wh') { st.wh = (t as HTMLSelectElement).value; st.shelf = ''; await R.render(); return true; }
  return false;
}
export async function onInput(t: HTMLElement): Promise<boolean> {
  if (t.id === 'sm-q') { st.q = (t as HTMLInputElement).value; R.scheduleRender(); return true; }
  if (t.id === 'sm-find') { st.find = (t as HTMLInputElement).value; R.scheduleRender(); return true; }
  return false;
}
export async function onSubmit(form: string): Promise<boolean> {
  if (form === 'sm-setup') {
    const n = (k: string) => Number(val(k));
    const r = await act('Rows, racks and shelves set up', (c) => wh.setupLayout(c, { warehouseId: st.wh, rows: n('sm-rows'), racks: n('sm-racks'), shelves: n('sm-shelves') }));
    if (r) toast(`Added ${r.rows} rows, ${r.racks} racks and ${r.shelves} shelves`);
    return true;
  }
  if (form !== 'sm-allot') return false;
  const typed = val('sm-item'); const code = typed.split(' · ')[0].trim();
  const item = await read(async (db) => (await db.query('SELECT id FROM item WHERE code=$1 OR lower(name)=lower($2) LIMIT 1', [code, typed])).rows[0]?.id as string | undefined);
  if (!item) { await act('', async () => { throw new Error('Pick an article from the list'); }); return true; }
  await act('Allotted', (c) => wh.allot(c, { shelfId: st.shelf, itemId: item, qty: val('sm-qty'), note: val('sm-note') }));
  return true;
}
