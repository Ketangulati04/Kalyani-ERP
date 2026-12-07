// Warehouse master: location, department, store name and address. Rows, racks, shelves and what sits on them are under Stock management.
import { html, type Raw } from './lib.js';
import { uid, read, val, act, head, denied, R, opts } from './ctx.js';
import * as wh from '../src/domain/warehouses.js';

type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const st = { form: '' as '' | 'new' | string };

export async function warehousesView(): Promise<Raw> {
  const d = await read((db) => wh.listWarehouses(db, uid()));
  if (!d) return denied('Warehouses', 'Your stores.', 'Your role cannot see warehouses.');
  const rows = d.rows as Row[];
  const cur = st.form && st.form !== 'new' ? rows.find((r) => r.id === st.form) : null;
  const form = st.form && d.edit ? html`<form class="card form" data-form="wh-save" data-id="${cur?.id ?? ''}" data-v="${cur?.version ?? ''}"><h2>${cur ? `Edit ${cur.name}` : 'Add warehouse'}</h2><div class="grid2">
    <label>Location <small>(town, area or plant)</small><input id="wh-place" required value="${cur?.place ?? ''}" placeholder="Plant 1, Peenya" /></label>
    <label>Department<select id="wh-dept">${opts(wh.DEPARTMENTS.map((x) => ({ id: x, label: x })), cur?.department ?? 'Fabric')}</select></label>
    <label>Store name<input id="wh-name" required value="${cur?.name ?? ''}" placeholder="Trims store" /></label>
    <label>Address<input id="wh-addr" value="${cur?.address ?? ''}" placeholder="Building, floor, street" /></label></div>
    <div class="row"><button class="primary" type="submit">Save</button><button type="button" data-act="wh-form" data-id="">Cancel</button></div></form>` : '';
  const table = rows.length ? html`<div class="scroll"><table class="mini"><thead><tr><th>Code</th><th>Store name</th><th>Location</th><th>Department</th><th>Address</th><th>Layout</th><th></th></tr></thead><tbody>${rows.map((r) => html`<tr class="${r.status === 'active' ? '' : 'muted'}">
    <td class="mono">${r.code}</td><td><b>${r.name}</b>${r.status === 'active' ? '' : html` <span class="chip neutral">off</span>`}</td><td>${r.place ?? '–'}</td><td>${r.department ?? '–'}</td><td><small>${r.address ?? '–'}</small></td>
    <td><small>${r.n_rows} rows · ${r.n_racks} racks · ${r.n_shelves} shelves${r.n_articles ? ` · ${r.n_articles} articles` : ''}</small><br><a href="#storage" data-act="wh-layout" data-id="${r.id}" class="link">Open in stock management</a></td>
    <td>${d.edit ? html`<button class="sm" data-act="wh-form" data-id="${r.id}">Edit</button> <button class="sm ghost" data-act="wh-onoff" data-id="${r.id}" data-v="${r.version}" data-to="${r.status === 'active' ? 'off' : 'on'}">${r.status === 'active' ? 'Switch off' : 'Switch on'}</button>` : ''}</td></tr>`)}</tbody></table></div>` : html`<p class="empty">No warehouses yet.</p>`;
  return html`${head('Warehouses', 'Your stores: where each is, which department uses it, its name and address. Set up rows, racks and shelves, and put articles on them, under Stock management.', d.edit ? html`<button class="primary" data-act="wh-form" data-id="new">Add warehouse</button>` : undefined)}
    ${form}<section class="card">${table}</section>`;
}

export async function onClick(t: HTMLElement): Promise<boolean> {
  const b = t.closest('[data-act^="wh-"]') as HTMLElement | null; if (!b) return false;
  const id = b.dataset.id ?? '';
  switch (b.dataset.act) {
    case 'wh-form': st.form = id; await R.render(); return true;
    case 'wh-onoff': await act(b.dataset.to === 'off' ? 'Switched off' : 'Switched on', (c) => wh.updateWarehouse(c, { id, expectedVersion: Number(b.dataset.v), active: b.dataset.to === 'on' })); return true;
    case 'wh-layout': return false; // handled by stock management
  }
  return false;
}
export async function onSubmit(form: string, f?: HTMLFormElement): Promise<boolean> {
  if (form !== 'wh-save') return false;
  const v = { place: val('wh-place'), department: val('wh-dept'), name: val('wh-name'), address: val('wh-addr') };
  const id = f?.dataset.id;
  const r = await act('Saved', (c) => (id ? wh.updateWarehouse(c, { id, expectedVersion: Number(f!.dataset.v), ...v }) : wh.createWarehouse(c, v)));
  if (r) { st.form = ''; await R.render(); }
  return true;
}
