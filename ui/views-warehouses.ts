// Warehouse master: warehouses, their rows, the racks in each row and the shelves in each rack.
import { html, type Raw } from './lib.js';
import { uid, read, val, act, head, denied, R, opts } from './ctx.js';
import * as wh from '../src/domain/warehouses.js';

type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const st = { adding: false, open: new Set<string>(), showOff: false };

export async function warehousesView(): Promise<Raw> {
  const d = await read((db) => wh.listWarehouses(db, uid()));
  if (!d) return denied('Warehouses', 'Warehouses, rows, racks and shelves.', 'Your role cannot see warehouses.');
  const all = (d.rows as Row[]).filter((r) => st.showOff || r.status === 'active');
  const kids = (id: string) => all.filter((r) => r.parent_id === id);
  const off = (r: Row) => (r.status === 'active' ? '' : html` <span class="chip neutral">off</span>`);
  const tools = (r: Row, child?: string) => d.edit ? html`<span class="wh-tools">
    ${child ? html`<input type="number" min="1" max="50" value="1" id="wh-n-${r.id}" aria-label="How many ${child.toLowerCase()}s" /><button class="sm" data-act="wh-add" data-id="${r.id}">+ ${child}</button>` : ''}
    <button class="sm ghost" data-act="wh-rename" data-id="${r.id}" data-v="${r.version}" data-name="${r.name}">Rename</button>
    <button class="sm ghost" data-act="wh-onoff" data-id="${r.id}" data-v="${r.version}" data-to="${r.status === 'active' ? 'off' : 'on'}">${r.status === 'active' ? 'Switch off' : 'Switch on'}</button></span>` : '';
  const shelf = (s: Row) => html`<span class="wh-shelf ${s.status === 'active' ? '' : 'off'}" title="${s.name}${s.n_stock ? ` · ${s.n_stock} item(s) kept here` : ' · empty'}">${s.code.split('-').pop()}${s.n_stock ? html`<i>${s.n_stock}</i>` : ''}</span>`;
  const rack = (k: Row) => html`<div class="wh-rack"><div class="wh-line"><b>${k.name}</b> <small class="mono">${k.code}</small>${off(k)}${tools(k, 'Shelf')}</div>
    <div class="wh-shelves">${kids(k.id).length ? kids(k.id).map(shelf) : html`<small class="muted">No shelves yet</small>`}</div></div>`;
  const row = (r: Row) => html`<div class="wh-row"><div class="wh-line"><b>${r.name}</b> <small class="mono">${r.code}</small> <small>${kids(r.id).length} racks · ${kids(r.id).reduce((a, k) => a + kids(k.id).length, 0)} shelves</small>${off(r)}${tools(r, 'Rack')}</div>
    <div class="wh-racks">${kids(r.id).map(rack)}</div></div>`;
  const whs = all.filter((r) => r.level === 'WAREHOUSE');
  const card = (w: Row) => {
    const rows = kids(w.id); const racks = rows.flatMap((r) => kids(r.id)); const shelves = racks.flatMap((k) => kids(k.id));
    const o = st.open.has(w.id) || whs.length === 1;
    return html`<section class="card"><div class="row between"><div><h2>${w.name} <small class="mono">${w.code}</small>${off(w)}</h2><small>${w.site}${w.address ? ' · ' + w.address : ''}${w.note ? ' · ' + w.note : ''}</small></div>
      <div class="row"><span class="chip info">${rows.length} rows</span><span class="chip info">${racks.length} racks</span><span class="chip info">${shelves.length} shelves</span><button class="sm" data-act="wh-open" data-id="${w.id}">${o ? 'Hide layout' : 'Show layout'}</button></div></div>
      ${d.edit ? html`<div class="row" style="margin-top:8px">${tools(w, 'Row')}<button class="sm ghost" data-act="wh-addr" data-id="${w.id}" data-v="${w.version}" data-addr="${w.address ?? ''}">Address</button></div>` : ''}
      ${o ? html`<div class="wh-rows">${rows.length ? rows.map(row) : html`<p class="empty">No rows yet. Add rows, then racks in each row, then shelves in each rack.</p>`}</div>` : ''}</section>`;
  };
  const form = st.adding && d.edit ? html`<form class="card form" data-form="wh-new"><h2>New warehouse</h2><div class="grid2">
    <label>Site<select id="wh-site">${opts((d.sites as Row[]).map((s) => ({ id: s.id, label: s.name })))}</select></label>
    <label>Code <small>(like FG-WH)</small><input id="wh-code" required /></label><label>Name<input id="wh-name" required placeholder="Trims store" /></label>
    <label>Address or floor <small>(optional)</small><input id="wh-addr" /></label><label>Note <small>(optional)</small><input id="wh-note" placeholder="What is kept here" /></label></div>
    <div class="row"><button class="primary" type="submit">Save</button><button type="button" data-act="wh-new">Cancel</button></div></form>` : '';
  return html`${head('Warehouses', 'Each warehouse has rows, each row has racks, each rack has shelves. Shelf codes are built from their place, like STOREA-R1-K2-S3, so a label says exactly where a roll or box sits. Changes by anyone but the owner wait for the owner\'s approval.',
    d.edit ? html`<button class="primary" data-act="wh-new">New warehouse</button>` : undefined)}
    ${form}<div class="row" style="margin-bottom:10px"><label class="chk"><input type="checkbox" id="wh-off" ${st.showOff ? 'checked' : ''} /> Show switched-off places</label></div>
    ${whs.length ? whs.map(card) : html`<section class="card"><p class="empty">No warehouses yet.</p></section>`}`;
}

export async function onClick(t: HTMLElement): Promise<boolean> {
  const b = t.closest('[data-act^="wh-"]') as HTMLElement | null; if (!b) return false;
  const id = b.dataset.id ?? '', v = Number(b.dataset.v);
  switch (b.dataset.act) {
    case 'wh-new': st.adding = !st.adding; await R.render(); return true;
    case 'wh-open': if (st.open.has(id)) st.open.delete(id); else st.open.add(id); await R.render(); return true;
    case 'wh-add': { const n = Number((document.getElementById(`wh-n-${id}`) as HTMLInputElement).value); st.open.add(id); await act('Added', (c) => wh.addPlaces(c, { parentId: id, count: n })); return true; }
    case 'wh-rename': { const name = prompt('New name', b.dataset.name ?? ''); if (name) await act('Renamed', (c) => wh.updatePlace(c, { id, expectedVersion: v, name })); return true; }
    case 'wh-addr': { const address = prompt('Address or floor', b.dataset.addr ?? ''); if (address !== null) await act('Saved', (c) => wh.updatePlace(c, { id, expectedVersion: v, address })); return true; }
    case 'wh-onoff': await act(b.dataset.to === 'off' ? 'Switched off' : 'Switched on', (c) => wh.updatePlace(c, { id, expectedVersion: v, active: b.dataset.to === 'on' })); return true;
  }
  return false;
}
export async function onChange(t: HTMLElement): Promise<boolean> {
  if (t.id === 'wh-off') { st.showOff = (t as HTMLInputElement).checked; await R.render(); return true; }
  return false;
}
export async function onSubmit(form: string): Promise<boolean> {
  if (form !== 'wh-new') return false;
  const r = await act('Saved', (c) => wh.createWarehouse(c, { siteId: val('wh-site'), code: val('wh-code'), name: val('wh-name'), address: val('wh-addr'), note: val('wh-note') }));
  if (r) { st.adding = false; await R.render(); }
  return true;
}
