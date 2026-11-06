// Stock management: MSL (minimum stock, reorder level and quantity for every material) and the warehouse layout
// (rows, racks and shelves, and which article sits on which shelf in what quantity).
import { html, qty, esc, type Raw } from './lib.js';
import { uid, read, val, act, head, denied, R, opts, S } from './ctx.js';
import * as wh from '../src/domain/warehouses.js';
import * as lv from '../src/domain/stock-levels.js';
import { can } from '../src/core/permissions.js';

const ANY = { anySite: true } as const;
type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const st = { lvl: '' as string, q: '', wh: '', shelf: '', find: '' };
const TONE: Record<string, [string, string]> = { below_msl: ['bad', 'Below MSL'], reorder: ['warn', 'Reorder'], ok: ['ok', 'OK'], unset: ['neutral', 'No levels'] };
const chip = (s: string) => html`<span class="chip ${TONE[s][0]}">${TONE[s][1]}</span>`;

// ───────────── MSL ─────────────
export async function mslView(): Promise<Raw> {
  const d = await read(async (db) => ({ levels: await lv.stockLevels(db, uid()), edit: await can(db, uid(), 'item.edit', ANY) }));
  if (!d.levels) return denied('MSL', 'Minimum stock.', 'Your role cannot see stock levels.');
  type L = (typeof d.levels)[number]; type C = L['colours'][number];
  const all = d.levels.flatMap((x) => [x as L | C, ...x.colours]);
  const n = (s: string) => all.filter((x) => x.status === s).length;
  const q = st.q.toLowerCase();
  const show = d.levels.filter((x) => (!q || `${x.code} ${x.name}`.toLowerCase().includes(q) || x.colours.some((c) => `${c.code} ${c.name}`.toLowerCase().includes(q)))
    && (!st.lvl || x.status === st.lvl || x.colours.some((c) => c.status === st.lvl)));
  const box = (r: L | C, k: 'msl' | 'rl' | 'rq', v: number | null) => d.edit ? html`<input class="nm" data-lv="${r.id}|${k}" value="${v ?? ''}" inputmode="decimal" aria-label="${k} ${esc(r.code)}" />` : html`${v ?? '–'}`;
  const line = (r: L | C, sub: boolean) => html`<tr class="${sub ? 'sub-row' : ''}"><td>${sub ? html`<span class="muted">↳</span> ` : ''}<b class="mono">${r.code}</b><br><small>${r.name}${'base' in r && r.base ? ' · all colours' : ''}</small></td>
    <td class="r">${qty(String(r.stock))} ${r.unit}</td><td class="r">${qty(String(r.on_order + r.hold))}</td><td>${box(r, 'msl', r.msl)}</td><td>${box(r, 'rl', r.reorder_level)}</td><td>${box(r, 'rq', r.reorder_qty)}</td>
    <td>${chip(r.status)}</td><td class="r">${r.buy ? html`<b>${qty(String(r.buy))}</b>` : '–'}</td></tr>`;
  return html`${head('MSL · minimum stock', 'For every material: stock that passed quality, what is coming (on order or on quality hold), the MSL (never go below it), the reorder level (buy when stock plus coming falls to it) and how much to buy then. A material split into colours is checked on all its colours added up and on each colour.',
    d.edit ? html`<button class="primary" data-act="sm-lv-save">Save levels</button>` : undefined)}
    <section class="card crm-sum">${(['below_msl', 'reorder', 'ok', 'unset'] as const).map((s) => html`<button class="crm-k tile-btn ${st.lvl === s ? 'on' : ''}" data-act="sm-lvl" data-id="${st.lvl === s ? '' : s}"><span>${TONE[s][1]}</span><b class="${s === 'below_msl' && n(s) ? 'bad-t' : s === 'reorder' && n(s) ? 'warn-t' : ''}">${n(s)}</b></button>`)}</section>
    <section class="card"><div class="row"><input id="sm-q" type="search" placeholder="Material code or name" value="${st.q}" style="flex:1;min-width:180px" aria-label="Search materials" />${st.lvl ? html`<button class="sm" data-act="sm-lvl" data-id="">Show all</button>` : ''}</div>
    <div class="scroll"><table class="mini"><thead><tr><th>Material</th><th class="r">Stock</th><th class="r">Coming</th><th>MSL</th><th>Reorder at</th><th>Reorder qty</th><th>Level</th><th class="r">Buy</th></tr></thead>
    <tbody>${show.map((x) => html`${line(x, false)}${x.colours.map((c) => line(c, true))}`)}</tbody></table></div>${show.length ? '' : html`<p class="empty">Nothing matches.</p>`}</section>`;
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
  const addBtn = (p: Row, what: string) => d.edit ? html`<span class="wh-tools"><input type="number" min="1" max="50" value="1" id="wh-n-${p.id}" aria-label="How many" /><button class="sm" data-act="sm-add" data-id="${p.id}">+ ${what}</button></span>` : '';
  const placeTools = (p: Row) => d.edit ? html`<button class="sm ghost" data-act="sm-rename" data-id="${p.id}" data-v="${p.version}" data-name="${p.name}">Rename</button><button class="sm ghost" data-act="sm-off" data-id="${p.id}" data-v="${p.version}">Switch off</button>` : '';
  const shelf = (s: Row) => { const a = on(s.id); return html`<button class="wh-shelf ${a.length ? 'full' : ''} ${st.shelf === s.id ? 'sel' : ''}" data-act="sm-shelf" data-id="${s.id}" title="${s.code}${a.length ? ' · ' + a.map((x) => `${x.code} ${x.qty}`).join(', ') : ' · empty'}">
    <b>${s.code.split('-').pop()}</b>${a.length ? html`<small>${a.length === 1 ? a[0].code : `${a.length} articles`}</small><small>${a.length === 1 ? qty(String(a[0].qty)) + ' ' + a[0].unit : ''}</small>` : html`<small class="muted">empty</small>`}</button>`; };
  const rack = (k: Row) => html`<div class="wh-rack"><div class="wh-line"><b>${k.name}</b> <small class="mono">${k.code}</small>${addBtn(k, 'Shelf')}${placeTools(k)}</div><div class="wh-shelves">${kids(k.id).length ? kids(k.id).map(shelf) : html`<small class="muted">No shelves yet</small>`}</div></div>`;
  const row = (r: Row) => html`<div class="wh-row"><div class="wh-line"><b>${r.name}</b> <small class="mono">${r.code}</small> <small>${kids(r.id).length} racks</small>${addBtn(r, 'Rack')}${placeTools(r)}</div><div class="wh-racks">${kids(r.id).map(rack)}</div></div>`;
  const sel = places.find((p) => p.id === st.shelf && p.level === 'SHELF');
  const panel = sel ? html`<section class="card wh-panel"><div class="row between"><h2>Shelf <span class="mono">${sel.code}</span></h2><button class="sm" data-act="sm-shelf" data-id="">Close</button></div>
    ${on(sel.id).length ? html`<table class="mini"><thead><tr><th>Article</th><th class="r">Quantity</th><th>Note</th><th></th></tr></thead><tbody>${on(sel.id).map((a) => html`<tr><td><b class="mono">${a.code}</b><br><small>${a.name}</small></td>
      <td class="r">${d.allot ? html`<input class="nm" id="sm-q-${a.item_id}" value="${a.qty}" inputmode="decimal" aria-label="Quantity of ${esc(a.code)}" /> ${a.unit}` : html`${qty(String(a.qty))} ${a.unit}`}</td><td><small>${a.note ?? ''}</small><br><small class="muted">${a.who}</small></td>
      <td>${d.allot ? html`<button class="sm" data-act="sm-set" data-id="${a.item_id}">Save</button> <button class="sm ghost" data-act="sm-remove" data-id="${a.item_id}">Take off</button>` : ''}</td></tr>`)}</tbody></table>` : html`<p class="empty">Nothing on this shelf yet.</p>`}
    ${d.allot ? html`<form class="form" data-form="sm-allot"><h3>Put an article on this shelf</h3><div class="grid2"><label>Article<input id="sm-item" list="sm-items" required placeholder="Type a code or name" /><datalist id="sm-items">${(d.items as Row[]).map((i) => html`<option value="${i.code} · ${i.name}"></option>`)}</datalist></label>
      <label>Quantity<input id="sm-qty" inputmode="decimal" required /></label><label>Note <small>(optional)</small><input id="sm-note" placeholder="Lot, carton or roll numbers" /></label></div><div class="row"><button class="primary" type="submit">Allot</button></div></form>` : ''}</section>` : '';
  const found = d.found ? html`<div class="scroll"><table class="mini"><thead><tr><th>Article</th><th>Warehouse</th><th>Shelf</th><th class="r">Quantity</th></tr></thead><tbody>${(d.found as Row[]).map((f) => html`<tr class="pick" data-act="sm-goto" data-id="${f.warehouse_id}" data-shelf="${f.shelf}"><td><b class="mono">${f.code}</b> <small>${f.name}</small></td><td>${f.warehouse}</td><td class="mono">${f.shelf}</td><td class="r">${qty(String(f.qty))} ${f.unit}</td></tr>`)}</tbody></table></div>${(d.found as Row[]).length ? '' : html`<p class="empty">Not on any shelf.</p>`}` : '';
  const total = places.filter((p) => p.level === 'SHELF' && p.status === 'active');
  return html`${head('Warehouse management', 'Rows, racks and shelves of each warehouse, and which article sits on which shelf in what quantity. Click a shelf to see or change what is on it.')}
    <section class="card"><div class="row"><label>Warehouse <select id="sm-wh">${opts(d.active.map((r: Row) => ({ id: r.id, label: `${r.name} · ${r.department ?? ''}` })), st.wh)}</select></label>
      <input id="sm-find" type="search" placeholder="Where is an article? code or name" value="${st.find}" style="flex:1;min-width:200px" aria-label="Find an article" /></div>${found}</section>
    <section class="card crm-sum"><div class="crm-k"><span>Rows</span><b>${places.filter((p) => p.level === 'ROW' && p.status === 'active').length}</b></div><div class="crm-k"><span>Racks</span><b>${places.filter((p) => p.level === 'RACK' && p.status === 'active').length}</b></div>
      <div class="crm-k"><span>Shelves</span><b>${total.length}</b></div><div class="crm-k"><span>Shelves in use</span><b>${total.filter((s) => on(s.id).length).length}</b></div><div class="crm-k"><span>Articles</span><b>${new Set(allot.map((a) => a.item_id)).size}</b></div></section>
    ${panel}
    <section class="card"><div class="wh-line"><h2>${w.name}</h2>${addBtn(w, 'Row')}</div><div class="wh-rows">${kids(w.id).length ? kids(w.id).map(row) : html`<p class="empty">No rows yet. Add rows, then racks in each row, then shelves in each rack.</p>`}</div></section>`;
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
    case 'sm-add': { const n = Number((document.getElementById(`wh-n-${id}`) as HTMLInputElement).value); await act('Added', (c) => wh.addPlaces(c, { parentId: id, count: n })); return true; }
    case 'sm-rename': { const name = prompt('New name', b.dataset.name ?? ''); if (name) await act('Renamed', (c) => wh.updatePlace(c, { id, expectedVersion: v, name })); return true; }
    case 'sm-off': if (confirm('Switch this off? Everything inside it is switched off too.')) await act('Switched off', (c) => wh.updatePlace(c, { id, expectedVersion: v, active: false })); return true;
    case 'sm-shelf': st.shelf = st.shelf === id ? '' : id; await R.render(); return true;
    case 'sm-set': { const q = (document.getElementById(`sm-q-${id}`) as HTMLInputElement).value; await act('Saved', (c) => wh.allot(c, { shelfId: st.shelf, itemId: id, qty: q })); return true; }
    case 'sm-remove': await act('Taken off the shelf', (c) => wh.allot(c, { shelfId: st.shelf, itemId: id, qty: 0 })); return true;
    case 'sm-goto': { st.wh = id; const code = b.dataset.shelf; const s = await read(async (db) => (await db.query('SELECT id FROM location WHERE code=$1', [code])).rows[0]?.id); st.shelf = s ?? ''; await R.render(); return true; }
  }
  return false;
}
export async function onChange(t: HTMLElement): Promise<boolean> {
  if (t.id === 'sm-wh') { st.wh = (t as HTMLSelectElement).value; st.shelf = ''; await R.render(); return true; }
  return false;
}
export async function onInput(t: HTMLElement): Promise<boolean> {
  if (t.id === 'sm-q') { st.q = (t as HTMLInputElement).value; R.scheduleRender(); return true; }
  if (t.id === 'sm-find') { st.find = (t as HTMLInputElement).value; R.scheduleRender(); return true; }
  return false;
}
export async function onSubmit(form: string): Promise<boolean> {
  if (form !== 'sm-allot') return false;
  const typed = val('sm-item'); const code = typed.split(' · ')[0].trim();
  const item = await read(async (db) => (await db.query('SELECT id FROM item WHERE code=$1 OR lower(name)=lower($2) LIMIT 1', [code, typed])).rows[0]?.id as string | undefined);
  if (!item) { await act('', async () => { throw new Error('Pick an article from the list'); }); return true; }
  await act('Allotted', (c) => wh.allot(c, { shelfId: st.shelf, itemId: item, qty: val('sm-qty'), note: val('sm-note') }));
  return true;
}
