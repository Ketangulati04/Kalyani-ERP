import { html, raw, money, qty, when, chip, dateOnly, esc, type Raw } from './lib.js';
import { S, uid, read, val, act, head, denied, R, opts, toast, todayIso } from './ctx.js';
import * as VPD from '../src/domain/vendor-portal.js';
import * as VPV from './views-vendor.js';
import * as md from '../src/domain/master-data.js';
import * as masters from '../src/domain/masters.js';
import * as admin from '../src/domain/admin.js';
import { can } from '../src/core/permissions.js';
import { bulkBar } from './views-bulk.js';
import * as lv from '../src/domain/stock-levels.js';
import * as cat from '../src/domain/catalog.js';

const ANY = { anySite: true } as const;
const st = {
  matQ: '', matType: '', matStatus: '', mat: '', lvl: '' as '' | 'below_msl' | 'reorder', newType: '', draft: {} as Record<string, string>, typ: '', unitForm: false,
  q: { vendor: '' } as Record<string, string>, vtype: '' as string, ptab: 'account' as 'account' | 'contacts' | 'materials' | 'samples' | 'history', sampleOpen: false, stat: { vendor: '' } as Record<string, string>, sel: { vendor: '' } as Record<string, string>,
  importRes: null as null | { created: number; errors: { row: number; message: string }[]; dryRun: boolean; what: string },
};
const open = new Set<string>();
const toggle = (k: string) => (open.has(k) ? open.delete(k) : open.add(k));
const verOf = (table: string, id: string) => read(async (db) => (await db.query(`SELECT version FROM ${table} WHERE id=$1`, [id])).rows[0].version as number);
const inr = (n: number) => '₹' + n.toLocaleString('en-IN', { maximumFractionDigits: 0 });
const STATE_TONE: Record<string, string> = { draft: 'neutral', verification: 'warn', active: 'ok', suspended: 'bad', inactive: 'neutral', submitted: 'warn' };
/** Purchase / Sub-contracting / Both */
const vChip = (t: string) => html`<span class="chip ${t === 'subcontract' ? 'warn' : t === 'both' ? 'info' : 'neutral'}">${t === 'subcontract' ? 'Sub-contracting' : t === 'both' ? 'Both' : 'Purchase'}</span>`;
const sChip = (s: string, label?: string) => html`<span class="chip ${STATE_TONE[s] ?? 'neutral'}">${label ?? (s === 'verification' ? 'waiting for checks' : s === 'submitted' ? 'waiting for approval' : s)}</span>`;
const KIND_LABEL: Record<string, string> = { FABRIC: 'Fabric', TRIM: 'Trims', CUP: 'Cups', PACKING: 'Packing', PROCESS: 'Process', WIP: 'Work in progress', FG: 'Finished goods' };
const INDIAN_STATES = md.INDIAN_STATES;
type Addr = { id?: string; kind?: string; label?: string | null; line1?: string; line2?: string | null; city?: string | null; state?: string | null; pincode?: string | null; contact_name?: string | null; phone?: string | null; gstin?: string | null; is_default?: boolean };
const addrFields = (pre: string, a: Addr = {}) => html`<div class="grid2"><label>Label <small>(optional)</small><input id="${pre}label" value="${a.label ?? ''}" placeholder="Head office, Godown…" /></label><label>Address line 1<input id="${pre}line" value="${a.line1 ?? ''}" /></label><label>Address line 2<input id="${pre}line2" value="${a.line2 ?? ''}" /></label><label>City<input id="${pre}city" value="${a.city ?? ''}" /></label><label>State<select id="${pre}state">${opts(INDIAN_STATES.map((x) => ({ id: x, label: x })), a.state ?? '', 'Choose…')}</select></label><label>Pincode<input id="${pre}pin" inputmode="numeric" maxlength="6" value="${a.pincode ?? ''}" /></label><label>Contact at this address<input id="${pre}cname" value="${a.contact_name ?? ''}" /></label><label>Phone<input id="${pre}phone" inputmode="tel" value="${a.phone ?? ''}" /></label><label>GSTIN <small>(if different)</small><input id="${pre}gstin" value="${a.gstin ?? ''}" /></label></div>`;
const readAddr = (pre: string) => ({ label: val(pre + 'label') || undefined, line1: val(pre + 'line'), line2: val(pre + 'line2') || undefined, city: val(pre + 'city') || undefined, state: val(pre + 'state') || undefined, pincode: val(pre + 'pin') || undefined, contactName: val(pre + 'cname') || undefined, phone: val(pre + 'phone') || undefined, gstin: val(pre + 'gstin') || undefined });

/** Remember what was typed in an open form before the page redraws (e.g. when a dropdown changes the form). */
function capture(formSel: string) { document.querySelectorAll(`${formSel} input, ${formSel} select, ${formSel} textarea`).forEach((e) => { const i = e as HTMLInputElement; if (i.id) st.draft[i.id] = i.value; }); }
const dv = (id: string, d = '') => st.draft[id] ?? d;

function importBox(kind: 'materials' | 'parties', sample: string, header: string): Raw {
  const r = st.importRes?.what === kind ? st.importRes : null;
  return html`<form class="card form" data-form="import-${kind}"><h2>Bulk add</h2>
    <p class="sub">Paste rows from a spreadsheet, first line is the column names. Every row is checked; nothing is saved unless all rows are good.</p>
    <label>Columns: <code>${header}</code><textarea id="imp-text" rows="6" placeholder="${sample}">${st.draft['imp-text'] ?? ''}</textarea></label>
    <div class="row"><button type="submit" data-check="1">Check only</button><button class="primary" type="submit">Add all rows</button><button type="button" data-act="mx-import-close">Close</button></div>
    ${r ? (r.errors.length ? html`<div class="note bad-t"><b>${r.errors.length} row${r.errors.length > 1 ? 's' : ''} need fixing. Nothing was saved.</b><ul>${r.errors.map((e) => html`<li>Row ${e.row}: ${e.message}</li>`)}</ul></div>` : html`<p class="note">${r.dryRun ? `All ${r.created} rows look good. Press “Add all rows” to save them.` : `${r.created} rows added.`}</p>`) : ''}</form>`;
}

// ───────────────────────── Materials ─────────────────────────
// ── stock levels: MSL, reorder level and reorder quantity, for a base material (all colours added up) and each colour ──
type Lv = NonNullable<Awaited<ReturnType<typeof lv.stockLevels>>>[number];
type LvRow = Lv | Lv['colours'][number];
const LV_TONE: Record<string, [string, string]> = { below_msl: ['bad', 'Below MSL'], reorder: ['warn', 'Reorder'], ok: ['ok', 'OK'], unset: ['neutral', 'No levels'] };
const lvChip = (s?: string) => (s ? html`<span class="chip ${LV_TONE[s][0]}">${LV_TONE[s][1]}</span>` : '');
const lvBase = (levels: Lv[], id: string) => levels.find((x) => x.id === id && x.base);
const lvOf = (levels: Lv[], id: string): LvRow | undefined => levels.find((x) => x.id === id) ?? levels.flatMap((x) => x.colours).find((x) => x.id === id);
const lvAll = (levels: Lv[]) => levels.flatMap((x) => [x as LvRow, ...x.colours]);
const lvCount = (levels: Lv[], s: string) => lvAll(levels).filter((x) => x.status === s).length;
/** Bases first with their colours under them; a level filter keeps a row when it, or one of its colours, needs attention. */
function grouped<T extends { id: string; parent_id?: string | null; colour_code?: string | null }>(list: T[], levels: Lv[]): T[] {
  const want = (x: T) => !st.lvl || lvOf(levels, x.id)?.status === st.lvl || (lvBase(levels, x.id)?.colours.some((c) => c.status === st.lvl) ?? false);
  const out: T[] = []; const seen = new Set<string>();
  for (const m of list.filter((x) => !x.colour_code)) { if (!want(m)) continue; out.push(m); seen.add(m.id); for (const c of list.filter((x) => x.parent_id === m.id && x.colour_code)) { if (!st.lvl || lvOf(levels, c.id)?.status === st.lvl || lvOf(levels, m.id)?.status === st.lvl) { out.push(c); seen.add(c.id); } } }
  for (const c of list.filter((x) => x.colour_code && !seen.has(x.id))) if (!st.lvl || lvOf(levels, c.id)?.status === st.lvl) out.push(c);
  return out;
}
const lvInputs = (r: LvRow, editable: boolean) => editable ? html`<td><input class="nm" data-lv="${r.id}|msl" value="${r.msl ?? ''}" inputmode="decimal" aria-label="MSL ${esc(r.code)}" /></td><td><input class="nm" data-lv="${r.id}|rl" value="${r.reorder_level ?? ''}" inputmode="decimal" aria-label="Reorder level ${esc(r.code)}" /></td><td><input class="nm" data-lv="${r.id}|rq" value="${r.reorder_qty ?? ''}" inputmode="decimal" aria-label="Reorder quantity ${esc(r.code)}" /></td>`
  : html`<td class="r">${r.msl ?? '–'}</td><td class="r">${r.reorder_level ?? '–'}</td><td class="r">${r.reorder_qty ?? '–'}</td>`;
/** The levels of this material; for a base, of every colour too; and the controls to add colours or put it under a base. */
function levelsPanel(it: Record<string, any>, levels: Lv[], colours: { code: string; name: string; status: string }[], all: Record<string, any>[], create: boolean, edit: boolean): Raw {
  const me = lvOf(levels, it.id); if (!me) return html``;
  const base = lvBase(levels, it.id); const parent = it.parent_id ? all.find((x) => x.id === it.parent_id) : null;
  const head = html`<thead><tr><th>${base ? 'Colour' : 'Material'}</th><th class="r">Stock</th><th class="r">Coming</th><th>MSL</th><th>Reorder at</th><th>Reorder qty</th><th>Level</th><th class="r">Buy</th></tr></thead>`;
  const line = (r: LvRow, label: Raw | string) => html`<tr><td>${label}</td><td class="r">${qty(String(r.stock))} ${r.unit}</td><td class="r">${qty(String(r.on_order + r.hold))}${r.hold ? html`<br><small>${qty(String(r.hold))} on QC hold</small>` : ''}</td>${lvInputs(r, edit)}<td>${lvChip(r.status)}</td><td class="r">${r.buy ? qty(String(r.buy)) : '–'}</td></tr>`;
  const have = new Set(base?.colours.map((c) => c.colour) ?? []);
  const free = colours.filter((c) => c.status === 'active' && !have.has(c.code));
  const bases = all.filter((x) => x.id !== it.id && !x.colour_code && x.material_type_id === it.material_type_id && x.stock_unit === it.stock_unit);
  return html`<h3>Stock levels</h3>
    <p class="sub">MSL: the minimum usable stock, never go below it. Reorder at: buy when stock plus what is coming (on order, or received and still on quality hold) falls to it. Reorder qty: how much to buy then (rounded to whole packs).${base ? ' The first row is all colours added up; each colour has its own levels below it.' : ''}</p>
    ${parent ? html`<p class="note">A colour of <a href="#materials" data-act="mat-pick" data-id="${parent.id}">${parent.code} · ${parent.name}</a>. Its stock also counts toward ${parent.code}'s levels.</p>` : ''}
    <div class="scroll"><table class="mini">${head}<tbody>${line(me, base ? html`<b>All colours</b>` : html`<span class="mono">${me.code}</span>`)}${base ? base.colours.map((c) => line(c, html`${colours.find((x) => x.code === c.colour)?.name ?? c.colour} <small class="mono">${c.code}</small>`)) : ''}</tbody></table></div>
    ${edit ? html`<div class="row"><button data-act="lv-save">Save levels</button><small class="sub">Leave a box empty for no level.</small></div>` : ''}
    ${create && !it.colour_code && it.kind !== 'FG' && free.length ? html`<form class="form" data-form="lv-colours"><b>${base ? 'Add more colours' : 'Split into colours'}</b> <small>${base ? '' : '(stock and buying then go colour by colour; this material becomes their base)'}</small><div class="row">${free.map((c) => html`<label class="chk"><input type="checkbox" name="lv-col" value="${c.code}" /> ${c.name}</label>`)}</div><div class="row"><button type="submit">Make colour materials</button></div></form>` : ''}
    ${edit && !it.colour_code && !base && bases.length ? html`<form class="row" data-form="lv-attach"><span>Or make this a colour of</span><select id="lv-base">${opts(bases.map((b) => ({ id: b.id, label: `${b.code} · ${b.name}` })))}</select><select id="lv-colour">${opts(colours.filter((c) => c.status === 'active').map((c) => ({ id: c.code, label: c.name })))}</select><button type="submit">Make it a colour</button></form>` : ''}`;
}

/** Keep what is typed in the new-material form across re-renders. */
const capMat = () => document.querySelectorAll('form[data-form=newmat] input[id], form[data-form=newmat] select[id]').forEach((e) => { const x = e as HTMLInputElement; if (x.id !== 'mat-col-add') st.draft[x.id] = x.value; });
/** Materials and their types on one screen: a tab for each. */
let matTab: 'materials' | 'types' = 'materials';
export const setMatTab = (t: 'materials' | 'types') => { matTab = t; };
const matTabs = () => html`<div class="tabs"><button class="${matTab === 'materials' ? 'on' : ''}" data-act="mat-tab" data-id="materials">Materials</button><button class="${matTab === 'types' ? 'on' : ''}" data-act="mat-tab" data-id="types">Material types</button></div>`;
export const materialsView = async () => html`${matTabs()}${matTab === 'types' ? await typesView() : await itemsView('materials')}`;
const priceOpen = new Set<string>();
/** Materials as one list: a base material with its colours on one line, priced as a range over every vendor and colour; click the price for vendor × colour. */
function matList(d: { list: Record<string, any>[]; all: Record<string, any>[]; types: Record<string, any>[]; colours: { code: string; name: string }[]; prices: Record<string, any>[] }): Raw {
  const byId = new Map(d.all.map((m) => [m.id as string, m]));
  const kidsOf = new Map<string, Record<string, any>[]>(); for (const m of d.all) if (m.colour_code && m.parent_id) { if (!kidsOf.has(m.parent_id)) kidsOf.set(m.parent_id, []); kidsOf.get(m.parent_id)!.push(m); }
  const bases: Record<string, any>[] = []; const seen = new Set<string>();
  for (const m of d.list) { const b = m.colour_code && m.parent_id ? byId.get(m.parent_id) ?? m : m; if (!seen.has(b.id)) { seen.add(b.id); bases.push(b); } }
  const cname = (code: string) => d.colours.find((c) => c.code === code)?.name ?? code;
  const rateOf = (itemId: string, vendor: string) => d.prices.find((r) => r.item_id === itemId && r.partner_id === vendor);
  const rows = bases.map((m) => {
    const kids = kidsOf.get(m.id) ?? []; const ids = [m.id, ...kids.map((k) => k.id)];
    const vendors = [...new Map(d.prices.filter((r) => ids.includes(r.item_id)).map((r) => [r.partner_id as string, r.vendor as string])).entries()];
    // each vendor × colour: the colour's own rate, else the vendor's rate for the base (which covers all colours)
    const grid = vendors.map(([vid, vname]) => ({ vid, vname, cells: (kids.length ? kids : [m]).map((k) => { const own = rateOf(k.id, vid); const r = own ?? (k.id === m.id ? undefined : rateOf(m.id, vid)); return { k, r, own: !!own || k.id === m.id }; }) }));
    const nums = grid.flatMap((g) => g.cells.map((c) => (c.r ? Number(c.r.rate) : NaN))).filter((x) => !Number.isNaN(x));
    const unit = d.prices.find((r) => ids.includes(r.item_id))?.unit ?? m.stock_unit;
    const lo = Math.min(...nums), hi = Math.max(...nums);
    const range = nums.length ? (lo === hi ? money(String(lo)) : `${money(String(lo))} – ${money(String(hi))}`) : '';
    const o = priceOpen.has(m.id);
    const gsm = m.attributes?.gsm, width = m.attributes?.width ?? m.attributes?.widthCm;
    const row = html`<tr class="pick ${m.id === st.mat ? 'on' : ''}" data-act="mat-pick" data-id="${m.id}" tabindex="0"><td><small>${m.type_name ?? 'no type'}</small></td>
      <td><b>${m.name}</b><br><small class="mono">${m.code}</small></td>
      <td>${kids.length ? html`<small>${kids.map((k) => cname(k.colour_code)).join(', ')}</small>` : html`<small class="muted">–</small>`}</td>
      <td>${m.purchase_unit && m.purchase_unit !== m.stock_unit ? html`${m.purchase_unit} <small class="muted">→ ${m.stock_unit}</small>` : m.stock_unit}</td>
      <td>${m.vendor_name ?? html`<small class="muted">–</small>`}</td><td class="r">${gsm ?? '–'}</td><td class="r">${width ? width + (m.kind === 'FABRIC' ? ' cm' : ' mm') : '–'}</td>
      <td class="r">${range ? html`<button class="link" data-act="mat-price" data-id="${m.id}" title="Vendor and colour-wise prices"><b>${range}</b> / ${unit}</button>` : html`<small class="muted">no price</small>`}</td>
      <td class="r">${vendors.length || '–'}</td><td>${sChip(m.status)}</td></tr>`;
    if (!o || !grid.length) return row;
    const cols = kids.length ? kids : [m];
    const sub = html`<tr class="rt-sub"><td></td><td colspan="9"><table class="mini"><thead><tr><th>Vendor</th>${cols.map((k) => html`<th class="r">${kids.length ? cname(k.colour_code) : 'Price'}</th>`)}</tr></thead><tbody>${grid.map((g) => html`<tr><td>${g.vname}</td>${g.cells.map((c) => html`<td class="r">${c.r ? html`<b>${money(c.r.rate)}</b>${kids.length && !c.own ? html`<br><small class="muted">base rate</small>` : ''}<br><small class="muted">from ${c.r.effective_from}</small>` : html`<small class="muted">–</small>`}</td>`)}</tr>`)}</tbody></table></td></tr>`;
    return html`${row}${sub}`;
  });
  return html`<section class="card"><div class="row"><input id="mat-q" type="search" placeholder="Search code or name" value="${st.matQ}" style="flex:1;min-width:140px" />
    <select id="mat-tf" aria-label="Type">${opts(d.types.filter((t) => t.items > 0).map((t) => ({ id: t.id, label: t.name })), st.matType, 'All types')}</select>
    <select id="mat-sf" aria-label="Status">${opts([{ id: 'active', label: 'Active' }, { id: 'draft', label: 'Draft' }, { id: 'submitted', label: 'Waiting for approval' }, { id: 'inactive', label: 'Inactive' }], st.matStatus, 'Any status')}</select></div>
    ${rows.length ? html`<div class="scroll"><table class="mini"><thead><tr><th>Type</th><th>Material</th><th>Colours</th><th>UOM</th><th>Vendor name</th><th class="r">GSM</th><th class="r">Width</th><th class="r">Price</th><th class="r">Vendors</th><th>Status</th></tr></thead><tbody>${rows}</tbody></table></div>` : html`<p class="empty">Nothing matches.</p>`}</section>`;
}
async function itemsView(mode: 'materials' | 'finished'): Promise<Raw> {
  const FGM = mode === 'finished'; const keep = (k: string) => (k === 'FG') === FGM;
  const d = await read(async (db) => {
    const types = (await md.listMaterialTypes(db, uid())).filter((t) => keep(t.kind));
    const all = (await md.listMaterials(db, uid())).filter((m) => keep(m.kind));
    const list = (await md.listMaterials(db, uid(), { q: st.matQ, typeId: st.matType, status: st.matStatus })).filter((m) => keep(m.kind));
    const made = new Set((await db.query('SELECT item_id FROM sku UNION SELECT item_id FROM sku_pack')).rows.map((r) => r.item_id as string));
    const sel = st.mat ? await md.getMaterial(db, uid(), st.mat).catch(() => null) : null;
    const c = (p: string) => can(db, uid(), p, ANY);
    const levels = keep('FABRIC') ? ((await lv.stockLevels(db, uid())) ?? []) : [];
    const colours = (await cat.listMasters(db, uid(), 'colour').catch(() => [])) as { code: string; name: string; status: string }[];
    const whs = (await db.query(`SELECT id, code, name, department FROM location WHERE level='WAREHOUSE' AND status='active' ORDER BY name`)).rows as { id: string; code: string; name: string; department: string | null }[];
    const prices = FGM ? [] : (await db.query(`SELECT r.item_id, r.partner_id, p.name AS vendor, r.rate::text, r.unit, r.effective_from::text FROM rate r JOIN partner p ON p.id=r.partner_id
       WHERE r.kind='purchase' AND r.status IN ('approved','superseded') AND r.effective_from <= CURRENT_DATE AND (r.effective_to IS NULL OR r.effective_to >= CURRENT_DATE) ORDER BY p.name, r.effective_from DESC`)).rows as Record<string, any>[];
    return { types, all, list, sel, made, levels, colours, whs, prices, units: await md.listUnits(db), create: await c('item.create'), edit: await c('item.edit'), submit: await c('item.submit'), approve: await c('item.approve'), deact: await c('item.deactivate') };
  });
  if (!d.types.length && !d.all.length) return denied('Materials', 'Everything you buy, make or sell.', 'Your role cannot see the materials list.');
  const low = d.all.filter((m) => m.status === 'active' && m.reorder_level && Number(m.on_hand) < Number(m.reorder_level));
  const waiting = d.all.filter((m) => ['draft', 'submitted'].includes(m.status));
  const byType = d.types.filter((t) => t.items > 0);
  const maxN = Math.max(...byType.map((t) => t.items), 1);
  const s = d.sel; const it = s?.item;
  const nt = d.types.find((t) => t.id === st.newType);
  const mine = it && it.created_by === uid();
  const fld = (a: md.AttrDef, cur: unknown, p: string) => html`<label>${a.label}${a.unit ? html` <small>(${a.unit})</small>` : ''}${a.required ? html` <small>required</small>` : ''}<input id="${p}${a.key}" ${a.type === 'number' ? raw('inputmode="decimal"') : ''} value="${cur ?? ''}" /></label>`;
  return html`${head(FGM ? 'Finished goods' : 'Materials', FGM ? 'What you sell: garments made from styles, boxed packs, and anything else you stock for sale.' : 'Everything you buy or make for production. Each belongs to a type, so nothing is described twice.', d.create ? html`<button class="primary" data-act="mat-new">${FGM ? 'New finished good' : 'New material'}</button>` : undefined)}
  ${bulkBar('materials', d.create)}
  ${open.has('newmat') && d.create ? (() => { const unitOpts = d.units.map((u) => ({ id: u.code, label: `${u.name} (${u.code})` })); const pu = dv('mat-pu', 'KG'), bu = dv('mat-bu', 'M');
    const picked = (st.draft['mat-cols'] ?? '').split(',').filter(Boolean); const fab = (pu === 'KG' && bu === 'M') || (pu === 'M' && bu === 'KG');
    return html`<form class="card form" data-form="newmat" id="newmat-form"><h2>New material</h2>
    <div class="grid2"><label>Type<select id="mat-type" required>${opts(d.types.filter((t) => t.status === 'active').map((t) => ({ id: t.id, label: `${t.name} · ${KIND_LABEL[t.kind]}` })), st.newType, 'Choose a type…')}</select></label>
      <label>Name<input id="mat-name" required value="${dv('mat-name')}" placeholder="e.g. Cotton lycra jersey 200 GSM" /></label>
      <label>Purchase unit <small>(what vendors sell in)</small><select id="mat-pu" data-mat="u">${opts(unitOpts, pu)}</select></label>
      <label>BOM unit <small>(stock and BOMs count in it)</small><select id="mat-bu" data-mat="u">${opts(unitOpts, bu)}</select></label>
      ${pu !== bu ? html`<label>${bu} in 1 ${pu} <small>${fab ? '(blank = worked out from GSM and width)' : ''}</small><input id="mat-pf" inputmode="decimal" value="${dv('mat-pf')}" /></label>` : ''}
      <label>Vendor technical name <small>(what the vendor calls it)</small><input id="mat-vn" value="${dv('mat-vn')}" placeholder="e.g. CLJ-200 SJ" /></label>
      <label>HSN code<input id="mat-hsn" inputmode="numeric" value="${dv('mat-hsn')}" /></label><label>GST %<input id="mat-gst" inputmode="decimal" value="${dv('mat-gst')}" /></label>
      <label>GSM<input id="mat-gsm" inputmode="decimal" value="${dv('mat-gsm')}" /></label><label>Width (cm)<input id="mat-width" inputmode="decimal" value="${dv('mat-width')}" /></label>
      <label>Default warehouse<select id="mat-wh">${opts(d.whs.map((w) => ({ id: w.id, label: `${w.name}${w.department ? ' · ' + w.department : ''}` })), dv('mat-wh'), 'None')}</select></label>
      <label>Purchase in pack of <small>(${pu}; blank = any quantity)</small><input id="mat-pack" inputmode="decimal" value="${dv('mat-pack')}" /></label></div>
    <fieldset><legend>Colours <small>(each becomes its own colour material; leave empty for one material)</small></legend>
      <div class="row"><select id="mat-col-add" aria-label="Add a colour">${opts(d.colours.filter((c) => c.status === 'active' && !picked.includes(c.code)).map((c) => ({ id: c.code, label: `${c.name} · ${c.code}` })), '', 'Add a colour…')}</select></div>
      <div class="col-chips">${picked.length ? picked.map((code) => html`<span class="col-chip">${d.colours.find((c) => c.code === code)?.name ?? code} <small class="mono">${code}</small><button type="button" class="ghost sm" data-act="mat-col-del" data-id="${code}" aria-label="Remove">✕</button></span>`) : html`<small class="muted">No colours added.</small>`}</div></fieldset>
    <p class="sub">The code is given from the type. Saved as a draft; send it for approval when ready.</p>
    <div class="row"><button class="primary" type="submit">Save as draft</button><button type="button" data-act="mat-new">Cancel</button></div></form>`; })() : ''}
  ${FGM ? html`<section class="card crm-sum"><div class="crm-k"><span>${FGM ? 'Finished goods' : 'Materials'}</span><b>${d.all.length}</b></div><div class="crm-k"><span>In use</span><b>${d.all.filter((m) => m.status === 'active').length}</b></div>
    <div class="crm-k"><span>Waiting for approval</span><b class="${waiting.length ? 'warn-t' : ''}">${waiting.length}</b></div>${FGM ? html`<div class="crm-k"><span>Below reorder level</span><b class="${low.length ? 'bad-t' : ''}">${low.length}</b></div>` : html`<button class="crm-k tilebtn ${st.lvl === 'below_msl' ? 'on' : ''}" data-act="lv-filter" data-id="below_msl"><span>Below MSL</span><b class="${lvCount(d.levels, 'below_msl') ? 'bad-t' : ''}">${lvCount(d.levels, 'below_msl')}</b></button><button class="crm-k tilebtn ${st.lvl === 'reorder' ? 'on' : ''}" data-act="lv-filter" data-id="reorder"><span>To reorder</span><b class="${lvCount(d.levels, 'reorder') ? 'warn-t' : ''}">${lvCount(d.levels, 'reorder')}</b></button>`}</section>` : ''}
  ${FGM && byType.length ? html`<section class="card"><h2>By type</h2><div class="tbars">${byType.map((t) => html`<button class="tbar ${st.matType === t.id ? 'on' : ''}" data-act="mat-typefilter" data-id="${t.id}" title="Show only ${t.name}"><span>${t.name}</span><i style="width:${Math.max(4, (t.items / maxN) * 100)}%"></i><b>${t.items}</b></button>`)}</div></section>` : ''}
  ${FGM ? html`<section class="split"><div class="card"><h2>${FGM ? 'Finished goods' : 'Materials'}</h2>
    <div class="row"><input id="mat-q" type="search" placeholder="Search code or name" value="${st.matQ}" style="flex:1;min-width:140px" /><select id="mat-sf" aria-label="Status">${opts([{ id: 'active', label: 'In use' }, { id: 'draft', label: 'Draft' }, { id: 'submitted', label: 'Waiting for approval' }, { id: 'inactive', label: 'Switched off' }], st.matStatus, 'Any status')}</select>${st.matType ? html`<button data-act="mat-typefilter" data-id="">Clear type filter</button>` : ''}</div>
    ${d.list.length ? html`<div class="scroll"><table class="mini"><thead><tr><th>Code</th><th>Name</th><th>Type</th><th class="r">In stock</th>${FGM ? '' : html`<th>Level</th>`}<th>Status</th></tr></thead><tbody>${grouped(d.list, d.levels).map((m) => { const lowM = m.status === 'active' && m.reorder_level && Number(m.on_hand) < Number(m.reorder_level);
      return html`<tr class="pick ${m.id === st.mat ? 'on' : ''}" data-act="mat-pick" data-id="${m.id}" tabindex="0"><td>${m.colour_code ? html`<span class="muted">↳</span> ` : ''}${m.code}</td><td>${m.colour_code ? html`<small class="muted">${m.name}</small>` : m.name}${lvBase(d.levels, m.id) ? html`<br><small>${lvBase(d.levels, m.id)!.colours.length} colours</small>` : ''}</td><td><small>${m.type_name ?? 'no type'}${FGM && d.made.has(m.id) ? ' · from a style or pack' : ''}</small></td><td class="r">${lvBase(d.levels, m.id) ? html`<b>${qty(String(lvBase(d.levels, m.id)!.stock))}</b>` : qty(m.on_hand)} ${m.stock_unit}${FGM && lowM ? html` <span class="chip bad">low</span>` : ''}</td>${FGM ? '' : html`<td>${lvChip(lvOf(d.levels, m.id)?.status)}</td>`}<td>${sChip(m.status)}</td></tr>`; })}</tbody></table></div>` : html`<p class="empty">Nothing matches.</p>`}</div>
<div class="card">${s && it ? html`<h2>${it.name} ${sChip(it.status)}</h2><p class="sub">${it.code} · ${it.type_name ?? 'no type'} · counted in ${it.stock_unit} · ${it.tracking === 'ROLL' ? 'tracked by roll' : it.tracking === 'LOT' ? 'tracked by lot' : 'not tracked'}</p>
    ${open.has('editmat') && d.edit && it.status !== 'submitted' ? html`<form class="form" data-form="editmat"><div class="grid2"><label>Name<input id="em-name" value="${it.name}" /></label>
      <label>Purchase unit<select id="em-pu">${opts(d.units.map((u) => ({ id: u.code, label: `${u.name} (${u.code})` })), it.purchase_unit ?? it.stock_unit)}</select></label>
      <label>BOM unit <small>(fixed once stock is counted in it)</small><input value="${it.stock_unit}" disabled /></label>
      <label>${it.stock_unit} in 1 purchase unit <small>(blank = worked out from GSM and width, for fabric)</small><input id="em-pf" inputmode="decimal" value="${it.purchase_factor_src === 'typed' && it.purchase_factor ? Number(it.purchase_factor) : ''}" /></label>
      <label>Vendor technical name<input id="em-vn" value="${it.vendor_name ?? ''}" /></label>
      <label>HSN code<input id="em-hsn" value="${it.hsn_code ?? ''}" /></label><label>GST %<input id="em-gst" value="${it.gst_rate ?? ''}" /></label>
      <label>GSM<input id="em-gsm" inputmode="decimal" value="${it.attributes?.gsm ?? ''}" /></label><label>Width (cm)<input id="em-width" inputmode="decimal" value="${it.attributes?.width ?? it.attributes?.widthCm ?? ''}" /></label>
      <label>Default warehouse<select id="em-wh">${opts(d.whs.map((w) => ({ id: w.id, label: w.name })), it.default_location_id ?? '', 'None')}</select></label>
      <label>Purchase in pack of<input id="em-pack" inputmode="decimal" value="${it.purchase_pack ? Number(it.purchase_pack) : ''}" /></label><label>Notes<input id="em-desc" value="${it.description ?? ''}" /></label></div>
      ${it.status === 'active' ? html`<p class="sub">This material is in use, so the change goes to the owner for approval; the current details stay until then.</p>` : ''}
      <div class="row"><button class="primary" type="submit">Save changes</button><button type="button" data-act="mat-edit">Cancel</button></div></form>` : html`
    ${(() => { const ty = d.types.find((x) => x.id === it.material_type_id); return ty ? html`<p class="note">${unitsText(effectiveUnits(ty, it))}${it.purchase_factor ? (it.purchase_factor_src === 'auto' ? ' The conversion is worked out from this material\'s width and GSM.' : ' This material has its own conversion.') : ''}</p>` : ''; })()}
    <div class="kvs"><div class="kv"><span>Purchase unit</span><b>${it.purchase_unit ?? it.stock_unit}${it.purchase_unit && it.purchase_factor ? ` (1 = ${Number(it.purchase_factor)} ${it.stock_unit})` : ''}</b></div><div class="kv"><span>BOM unit</span><b>${it.stock_unit}</b></div>
      <div class="kv"><span>Vendor technical name</span><b>${it.vendor_name ?? '–'}</b></div><div class="kv"><span>GSM · width</span><b>${it.attributes?.gsm ?? '–'} · ${it.attributes?.width ?? it.attributes?.widthCm ?? '–'} cm</b></div>
      <div class="kv"><span>Default warehouse</span><b>${d.whs.find((w) => w.id === it.default_location_id)?.name ?? '–'}</b></div><div class="kv"><span>Purchase in pack of</span><b>${it.purchase_pack ? Number(it.purchase_pack) : '–'}</b></div>
      <div class="kv"><span>HSN code</span><b>${it.hsn_code ?? '–'}</b></div><div class="kv"><span>GST</span><b>${it.gst_rate ? Number(it.gst_rate) + '%' : '–'}</b></div><div class="kv"><span>Reorder level</span><b>${it.reorder_level ? qty(it.reorder_level) + ' ' + it.stock_unit : '–'}</b></div>
      ${(it.attr_schema ?? []).map((a: md.AttrDef) => html`<div class="kv"><span>${a.label}</span><b>${it.attributes?.[a.key] ?? '–'}${it.attributes?.[a.key] && a.unit ? ' ' + a.unit : ''}</b></div>`)}</div>
    ${it.description ? html`<p>${it.description}</p>` : ''}`}
    <div class="row">${d.edit && it.status !== 'submitted' && !open.has('editmat') && !(FGM && d.made.has(it.id)) ? html`<button data-act="mat-edit">Edit</button>` : ''}${FGM && d.made.has(it.id) ? html`<small class="sub">Made from a style or pack. Change it on the Products screen.</small>` : ''}
      ${it.status === 'draft' && d.submit ? html`<button class="primary" data-act="mat-submit">Send for approval</button>` : ''}
      ${it.status === 'submitted' && d.approve && !mine ? html`<button class="primary" data-act="mat-approve">Approve</button>` : ''}${it.status === 'submitted' && mine ? html`<small class="sub">Waiting for someone else to approve. You cannot approve what you made.</small>` : ''}
      ${it.status === 'active' && d.deact ? html`<button data-act="mat-offopen">Make inactive…</button>` : ''}${it.status === 'inactive' && d.deact ? html`<button data-act="mat-on">Make active</button>` : ''}</div>
    ${open.has('matoff') ? html`<form class="row" data-form="mat-off"><input id="mat-reason" placeholder="Why is it being made inactive? (the owner approves)" style="flex:1" /><button type="submit">Confirm</button></form>` : ''}
    ${!FGM ? levelsPanel(it, d.levels, d.colours, d.all, d.create, d.edit) : ''}
    <h3>In stock</h3>${s.stock.length ? html`<table class="mini"><thead><tr><th>Roll / lot</th><th>Where</th><th>State</th><th class="r">Qty</th></tr></thead><tbody>${s.stock.map((r) => html`<tr><td>${r.label}</td><td>${r.location}</td><td>${chip(r.status.toLowerCase() === 'accepted' ? 'accepted' : r.status.toLowerCase() === 'hold' ? 'held' : 'rejected')}</td><td class="r">${qty(r.qty)}</td></tr>`)}</tbody></table>` : html`<p class="empty">None on hand.</p>`}
    <h3>Vendor prices</h3>${s.rates.length ? html`<table class="mini"><tbody>${s.rates.map((r) => html`<tr><td>${r.vendor}</td><td class="r">${money(r.rate)} / ${r.unit}${Number(r.min_qty) ? html` <small>from ${qty(r.min_qty)}</small>` : ''}</td><td>${r.status === 'approved' ? chip('approved') : chip(r.status)}</td></tr>`)}</tbody></table>` : html`<p class="empty">No vendor price on file.</p>`}
    <p class="sub">Used on ${s.used.po} purchase order line${s.used.po === 1 ? '' : 's'}.</p>
    <h3>History</h3><ul class="timeline">${s.history.map((h: { at: string; action: string; who: string; reason: string | null }) => html`<li><b>${h.action.replace('item.', '').replace(/\./g, ' ')}</b> by ${h.who ?? 'system'} <small>${when(h.at)}${h.reason ? ' · ' + h.reason : ''}</small></li>`)}</ul>` : html`<p class="empty">Pick a material to see its details.</p>`}</div></section>` : html`${matList(d)}${s && it ? html`<section class="card" id="mat-detail"><div class="row between"><span></span><button class="sm ghost" data-act="mat-pick" data-id="${it.id}">Close</button></div>${s && it ? html`<h2>${it.name} ${sChip(it.status)}</h2><p class="sub">${it.code} · ${it.type_name ?? 'no type'} · counted in ${it.stock_unit} · ${it.tracking === 'ROLL' ? 'tracked by roll' : it.tracking === 'LOT' ? 'tracked by lot' : 'not tracked'}</p>
    ${open.has('editmat') && d.edit && it.status !== 'submitted' ? html`<form class="form" data-form="editmat"><div class="grid2"><label>Name<input id="em-name" value="${it.name}" /></label>
      <label>Purchase unit<select id="em-pu">${opts(d.units.map((u) => ({ id: u.code, label: `${u.name} (${u.code})` })), it.purchase_unit ?? it.stock_unit)}</select></label>
      <label>BOM unit <small>(fixed once stock is counted in it)</small><input value="${it.stock_unit}" disabled /></label>
      <label>${it.stock_unit} in 1 purchase unit <small>(blank = worked out from GSM and width, for fabric)</small><input id="em-pf" inputmode="decimal" value="${it.purchase_factor_src === 'typed' && it.purchase_factor ? Number(it.purchase_factor) : ''}" /></label>
      <label>Vendor technical name<input id="em-vn" value="${it.vendor_name ?? ''}" /></label>
      <label>HSN code<input id="em-hsn" value="${it.hsn_code ?? ''}" /></label><label>GST %<input id="em-gst" value="${it.gst_rate ?? ''}" /></label>
      <label>GSM<input id="em-gsm" inputmode="decimal" value="${it.attributes?.gsm ?? ''}" /></label><label>Width (cm)<input id="em-width" inputmode="decimal" value="${it.attributes?.width ?? it.attributes?.widthCm ?? ''}" /></label>
      <label>Default warehouse<select id="em-wh">${opts(d.whs.map((w) => ({ id: w.id, label: w.name })), it.default_location_id ?? '', 'None')}</select></label>
      <label>Purchase in pack of<input id="em-pack" inputmode="decimal" value="${it.purchase_pack ? Number(it.purchase_pack) : ''}" /></label><label>Notes<input id="em-desc" value="${it.description ?? ''}" /></label></div>
      ${it.status === 'active' ? html`<p class="sub">This material is in use, so the change goes to the owner for approval; the current details stay until then.</p>` : ''}
      <div class="row"><button class="primary" type="submit">Save changes</button><button type="button" data-act="mat-edit">Cancel</button></div></form>` : html`
    ${(() => { const ty = d.types.find((x) => x.id === it.material_type_id); return ty ? html`<p class="note">${unitsText(effectiveUnits(ty, it))}${it.purchase_factor ? (it.purchase_factor_src === 'auto' ? ' The conversion is worked out from this material\'s width and GSM.' : ' This material has its own conversion.') : ''}</p>` : ''; })()}
    <div class="kvs"><div class="kv"><span>Purchase unit</span><b>${it.purchase_unit ?? it.stock_unit}${it.purchase_unit && it.purchase_factor ? ` (1 = ${Number(it.purchase_factor)} ${it.stock_unit})` : ''}</b></div><div class="kv"><span>BOM unit</span><b>${it.stock_unit}</b></div>
      <div class="kv"><span>Vendor technical name</span><b>${it.vendor_name ?? '–'}</b></div><div class="kv"><span>GSM · width</span><b>${it.attributes?.gsm ?? '–'} · ${it.attributes?.width ?? it.attributes?.widthCm ?? '–'} cm</b></div>
      <div class="kv"><span>Default warehouse</span><b>${d.whs.find((w) => w.id === it.default_location_id)?.name ?? '–'}</b></div><div class="kv"><span>Purchase in pack of</span><b>${it.purchase_pack ? Number(it.purchase_pack) : '–'}</b></div>
      <div class="kv"><span>HSN code</span><b>${it.hsn_code ?? '–'}</b></div><div class="kv"><span>GST</span><b>${it.gst_rate ? Number(it.gst_rate) + '%' : '–'}</b></div><div class="kv"><span>Reorder level</span><b>${it.reorder_level ? qty(it.reorder_level) + ' ' + it.stock_unit : '–'}</b></div>
      ${(it.attr_schema ?? []).map((a: md.AttrDef) => html`<div class="kv"><span>${a.label}</span><b>${it.attributes?.[a.key] ?? '–'}${it.attributes?.[a.key] && a.unit ? ' ' + a.unit : ''}</b></div>`)}</div>
    ${it.description ? html`<p>${it.description}</p>` : ''}`}
    <div class="row">${d.edit && it.status !== 'submitted' && !open.has('editmat') && !(FGM && d.made.has(it.id)) ? html`<button data-act="mat-edit">Edit</button>` : ''}${FGM && d.made.has(it.id) ? html`<small class="sub">Made from a style or pack. Change it on the Products screen.</small>` : ''}
      ${it.status === 'draft' && d.submit ? html`<button class="primary" data-act="mat-submit">Send for approval</button>` : ''}
      ${it.status === 'submitted' && d.approve && !mine ? html`<button class="primary" data-act="mat-approve">Approve</button>` : ''}${it.status === 'submitted' && mine ? html`<small class="sub">Waiting for someone else to approve. You cannot approve what you made.</small>` : ''}
      ${it.status === 'active' && d.deact ? html`<button data-act="mat-offopen">Make inactive…</button>` : ''}${it.status === 'inactive' && d.deact ? html`<button data-act="mat-on">Make active</button>` : ''}</div>
    ${open.has('matoff') ? html`<form class="row" data-form="mat-off"><input id="mat-reason" placeholder="Why is it being made inactive? (the owner approves)" style="flex:1" /><button type="submit">Confirm</button></form>` : ''}
    ${!FGM ? levelsPanel(it, d.levels, d.colours, d.all, d.create, d.edit) : ''}
    <h3>In stock</h3>${s.stock.length ? html`<table class="mini"><thead><tr><th>Roll / lot</th><th>Where</th><th>State</th><th class="r">Qty</th></tr></thead><tbody>${s.stock.map((r) => html`<tr><td>${r.label}</td><td>${r.location}</td><td>${chip(r.status.toLowerCase() === 'accepted' ? 'accepted' : r.status.toLowerCase() === 'hold' ? 'held' : 'rejected')}</td><td class="r">${qty(r.qty)}</td></tr>`)}</tbody></table>` : html`<p class="empty">None on hand.</p>`}
    <h3>Vendor prices</h3>${s.rates.length ? html`<table class="mini"><tbody>${s.rates.map((r) => html`<tr><td>${r.vendor}</td><td class="r">${money(r.rate)} / ${r.unit}${Number(r.min_qty) ? html` <small>from ${qty(r.min_qty)}</small>` : ''}</td><td>${r.status === 'approved' ? chip('approved') : chip(r.status)}</td></tr>`)}</tbody></table>` : html`<p class="empty">No vendor price on file.</p>`}
    <p class="sub">Used on ${s.used.po} purchase order line${s.used.po === 1 ? '' : 's'}.</p>
    <h3>History</h3><ul class="timeline">${s.history.map((h: { at: string; action: string; who: string; reason: string | null }) => html`<li><b>${h.action.replace('item.', '').replace(/\./g, ' ')}</b> by ${h.who ?? 'system'} <small>${when(h.at)}${h.reason ? ' · ' + h.reason : ''}</small></li>`)}</ul>` : html`<p class="empty">Pick a material to see its details.</p>`}</section>` : ''}`}`;
}

// ───────────────────────── Material types ─────────────────────────
const n6 = (v: unknown) => (v == null || v === '' ? '' : String(+Number(v).toFixed(6)));
/** The unit fields of a type form: BOM (stock) unit, purchase unit and its conversion, alternate unit and its conversion, purchase pack. */
function unitFields(pre: string, units: { code: string; name: string }[], t: Record<string, any> | null, bomLocked: boolean): Raw {
  const u = (id: string, sel: string | null | undefined, blank?: string) => html`<select id="${pre}${id}">${opts(units.map((x) => ({ id: x.code, label: `${x.name} (${x.code})` })), sel ?? '', blank)}</select>`;
  return html`<fieldset><legend>Units</legend><div class="grid2">
    <label>BOM unit <small>(the main unit: stock, BOMs and the plan count in it)</small>${bomLocked ? html`<input value="${t?.default_unit}" disabled /><small>Materials already count stock in ${t?.default_unit}, so it stays.</small>` : u('unit', t?.default_unit ?? 'PC')}</label>
    <label>Purchase unit <small>(what vendors sell in; blank = the BOM unit)</small>${u('punit', t?.purchase_unit, 'Same as the BOM unit')}</label>
    <label>BOM units in 1 purchase unit <small>(e.g. 1 KG of jersey = 3.5 M)</small><input id="${pre}pfac" inputmode="decimal" value="${n6(t?.purchase_factor)}" placeholder="1" /></label>
    <label>Purchase in pack of <small>(purchase units; blank = any quantity)</small><input id="${pre}pack" inputmode="decimal" value="${n6(t?.purchase_pack)}" placeholder="e.g. 1000" /></label>
    <label>Alternate unit <small>(another way to show quantities; optional)</small>${u('aunit', t?.alt_unit, 'None')}</label>
    <label>Alternate units in 1 BOM unit <small>(e.g. 1 M = 1.0936 YD; fabric in KG shown in M: leave blank and each roll's width and GSM from quality check decide it)</small><input id="${pre}afac" inputmode="decimal" value="${n6(t?.alt_factor)}" /></label></div></fieldset>`;
}
const readUnits = (pre: string) => ({ purchaseUnit: val(pre + 'punit') || null, purchaseFactor: val(pre + 'pfac') || (val(pre + 'punit') ? null : null), altUnit: val(pre + 'aunit') || null, altFactor: val(pre + 'afac') || null, purchasePack: val(pre + 'pack') || null });
/** "Bought in KG: 1 KG = 3.5 M. Stock and BOMs in M. Also shown in YD: 1 M = 1.0936 YD. Bought in whole packs of 12 CONE (3 KG)." */
export function unitsText(t: Record<string, any>): string {
  const bom = t.default_unit, pu = t.purchase_unit ?? bom, pf = t.purchase_unit ? Number(t.purchase_factor) : 1;
  const parts = [pu === bom ? `Bought, stocked and used in BOMs in ${bom}.` : `Bought in ${pu}: 1 ${pu} = ${n6(pf)} ${bom}. Stock and BOMs in ${bom}.`];
  if (t.alt_unit) parts.push(t.alt_factor == null ? `Also shown in ${t.alt_unit}, worked out for each roll from the width and GSM measured at quality check: metres = kg × 1000 ÷ (GSM × width in m).` : `Also shown in ${t.alt_unit}: 1 ${bom} = ${n6(t.alt_factor)} ${t.alt_unit}.`);
  if (t.purchase_pack) parts.push(`Bought in whole packs of ${n6(t.purchase_pack)} ${pu}${pu !== bom ? ` (${n6(Number(t.purchase_pack) * pf)} ${bom})` : ''}.`);
  return parts.join(' ');
}
/** A material's units: its own conversions where it has them, otherwise its type's. */
export const effectiveUnits = (t: Record<string, any>, it: Record<string, any>) => ({ ...t, purchase_factor: it.purchase_factor ?? t.purchase_factor, alt_factor: it.alt_factor ?? t.alt_factor, purchase_pack: it.purchase_pack ?? t.purchase_pack });
/** A material's own conversion, alternate conversion and pack. Blank = as the type (fabric bought by weight: worked out from width and GSM). */
function matUnitFields(pre: string, t: Record<string, any>, it: Record<string, any> | null, dv0: (k: string) => string): Raw {
  const pu = t.purchase_unit && t.purchase_unit !== t.default_unit ? t.purchase_unit : null;
  const byWeight = (pu === 'KG' && t.default_unit === 'M') || (pu === 'M' && t.default_unit === 'KG');
  const typed = it?.purchase_factor_src === 'typed' ? n6(it.purchase_factor) : '';
  const v = (k: string, d: string) => dv0(pre + k) || d;
  if (!pu && !t.alt_unit) return html`<fieldset><legend>Units <small>(${unitsText(t)})</small></legend><label>Purchase in pack of <small>(${t.default_unit}; blank = ${t.purchase_pack ? n6(t.purchase_pack) + ' as the type' : 'any quantity'})</small><input id="${pre}pack" inputmode="decimal" value="${v('pack', it?.purchase_pack ? n6(it.purchase_pack) : '')}" /></label></fieldset>`;
  return html`<fieldset><legend>Units of this material <small>(blank = as the type: ${unitsText(t)})</small></legend><div class="grid2">
    ${pu ? html`<label>${t.default_unit} in 1 ${pu} <small>(blank = ${byWeight ? 'worked out from width and GSM, or ' : ''}${n6(t.purchase_factor)} as the type)</small><input id="${pre}pfac" inputmode="decimal" value="${v('pfac', typed)}" placeholder="${it?.purchase_factor_src === 'auto' ? n6(it.purchase_factor) + ' worked out' : n6(t.purchase_factor)}" /></label>` : ''}
    <label>Purchase in pack of <small>(${pu ?? t.default_unit}; blank = ${t.purchase_pack ? n6(t.purchase_pack) + ' as the type' : 'any quantity'})</small><input id="${pre}pack" inputmode="decimal" value="${v('pack', it?.purchase_pack ? n6(it.purchase_pack) : '')}" /></label>
    ${t.alt_unit ? html`<label>${t.alt_unit} in 1 ${t.default_unit} <small>(blank = ${t.alt_factor == null ? 'from each roll at quality check' : n6(t.alt_factor) + ' as the type'})</small><input id="${pre}afac" inputmode="decimal" value="${v('afac', it?.alt_factor ? n6(it.alt_factor) : '')}" /></label>` : ''}</div></fieldset>`;
}
const readMatUnits = (pre: string) => {
  const g = (k: string) => (document.getElementById(pre + k) as HTMLInputElement | null);
  return { ...(g('pfac') ? { purchaseFactor: g('pfac')!.value.trim() || null } : {}), ...(g('afac') ? { altFactor: g('afac')!.value.trim() || null } : {}), ...(g('pack') ? { purchasePack: g('pack')!.value.trim() || null } : {}) };
};
export async function typesView(): Promise<Raw> {
  const d = await read(async (db) => ({ types: await md.listMaterialTypes(db, uid()), units: await md.listUnits(db), manage: await can(db, uid(), 'mtype.manage', ANY), unit: await can(db, uid(), 'unit.create', ANY) }));
  if (!d.types.length && !d.manage) return denied('Material types', 'The kinds of material your business uses.', 'Your role cannot see material types.');
  const sel = d.types.find((t) => t.id === st.typ);
  const kinds = [...new Set(d.types.map((t) => t.kind))];
  return html`${head('Material types', 'Just the kinds of material you use: knit fabric, lace, elastic… Everything else is set on each material.', d.manage ? html`<button class="primary" data-act="ty-new">New type</button>` : undefined)}
  ${open.has('newtype') && d.manage ? html`<form class="card form" data-form="newtype"><h2>New material type</h2><div class="grid2"><label>Type name<input id="ty-name" required placeholder="e.g. Lace" /></label>
    <label>Group<select id="ty-kind">${md.KINDS.filter((k) => !['WIP', 'PROCESS', 'FG'].includes(k)).map((k) => html`<option value="${k}">${KIND_LABEL[k]}</option>`)}</select></label></div>
    <p class="sub">Units, GSM, width, pack and the rest are set on each material in the material master.</p><div class="row"><button class="primary" type="submit">Save type</button><button type="button" data-act="ty-new">Cancel</button></div></form>` : ''}
  <section class="split"><div class="card"><h2>Types</h2>${kinds.map((k) => html`<h3>${KIND_LABEL[k]}</h3><table class="mini"><tbody>${d.types.filter((t) => t.kind === k).map((t) => html`<tr class="pick ${t.id === st.typ ? 'on' : ''}" data-act="ty-pick" data-id="${t.id}" tabindex="0"><td><b>${t.name}</b><br><small class="muted mono">${t.code}</small></td><td class="r">${t.items} material${t.items === 1 ? '' : 's'}</td><td>${t.status === 'active' ? '' : chip('cancelled', 'switched off')}</td></tr>`)}</tbody></table>`)}</div>
  <div class="card">${sel ? html`<h2>${sel.name} <span class="chip neutral">${sel.code}</span></h2><p class="sub">${KIND_LABEL[sel.kind]} · material codes start ${sel.code_prefix}- · ${sel.items} material${sel.items === 1 ? '' : 's'}</p>
    ${d.manage ? html`<form class="form" data-form="edittype"><label>Type name<input id="et-name" value="${sel.name}" /></label>
      <div class="row"><button class="primary" type="submit">Save</button><button type="button" data-act="ty-toggle" data-id="${sel.status === 'active' ? 'inactive' : 'active'}">${sel.status === 'active' ? 'Make inactive' : 'Make active'}</button></div>
      <p class="sub">A change by anyone but the owner goes to the owner for approval.</p></form>`
      : html`<ul>${(sel.attr_schema as md.AttrDef[]).map((a) => html`<li>${a.label} <small>${a.type}${a.unit ? ', ' + a.unit : ''}${a.required ? ', required' : ''}</small></li>`)}</ul>`}` : html`<p class="empty">Pick a type to see what it records.</p>`}
    <h3>Units</h3><table class="mini"><tbody>${d.units.map((u) => html`<tr><td>${u.code}</td><td>${u.name}</td><td class="r"><small>${u.precision} decimal place${u.precision === 1 ? '' : 's'}</small></td></tr>`)}</tbody></table>
    ${d.unit ? html`<form class="row" data-form="newunit"><input id="un-code" placeholder="Code, e.g. CONE" style="width:120px" required /><input id="un-name" placeholder="Name" required /><select id="un-prec"><option value="0">whole numbers</option><option value="3" selected>3 decimals</option></select><button type="submit">Add unit</button></form>` : ''}</div></section>`;
}

// ───────────────────────── Vendors ─────────────────────────
// Customers (distributors and retailers) are kept in the CRM app, so the ERP's party screen is for vendors only.
export async function partiesView(kind: 'vendor'): Promise<Raw> {
  const role = 'vendor' as const;
  const V = true; const W = 'Vendors'; const noun = kind;
  const d = await read(async (db) => {
    const all = await md.listParties(db, uid(), { role });
    const list = all && await md.listParties(db, uid(), { role, supply: st.vtype || undefined, q: st.q[kind], status: st.stat[kind] });
    const sel = st.sel[kind] ? await md.getParty(db, uid(), st.sel[kind]).catch(() => null) : null;
    const c = (p: string) => can(db, uid(), p, ANY);
    return { all, list, sel, items: (await db.query(`SELECT id, code, name FROM item WHERE status='active' ORDER BY code`)).rows,
      create: await c('partner.create'), edit: await c('partner.edit'), submit: await c('partner.submit'), bankOk: await c('partner.bank.approve'), approve: await c('partner.trade.approve'), suspend: await c('partner.suspend'),
      inbox: await c('vendor.inbox'), ratePropose: await c('rate.propose'), rateApprove: await c('rate.approve'), bankView: await c('partner.bank.view') };
  });
  if (!d.all) return denied(W, V ? 'Who you buy from.' : 'Who you sell to.', `Your role cannot see ${noun}s.`);
  const s = d.sel; const p = s?.p;
  const waiting = d.all.filter((x) => ['draft', 'verification'].includes(x.status));
  const total = d.all.reduce((a, x) => a + Number(x.po_value), 0);
  const top = [...d.all].sort((a, b) => Number(b.po_value) - Number(a.po_value)).slice(0, 5).filter((x) => Number(x.po_value) > 0);
  const topMax = Math.max(...top.map((x) => Number(x.po_value)), 1);
  const mine = p && p.created_by === uid();
  const rateMine = (r: { proposed_by: string }) => r.proposed_by === uid();
  const step = (label: string, on: boolean, done: boolean) => html`<li class="${done ? 'done' : on ? 'now' : ''}">${label}</li>`;
  const phase = !p ? 0 : p.status === 'draft' ? 1 : p.status === 'verification' ? 2 : 3;
  return html`${head(W, 'Purchase vendors sell you materials; sub-contracting vendors do job work such as dyeing and finishing. Some do both. Details, contacts, prices and how they have performed. Distributors and retailers are kept in the CRM app.', d.create ? html`<button class="primary" data-act="p-new">New ${noun}</button>` : undefined)}
  ${bulkBar('vendors', d.create)}
  <section class="card crm-sum"><div class="crm-k"><span>${W}</span><b>${d.all.length}</b></div><div class="crm-k"><span>Approved</span><b>${d.all.filter((x) => x.status === 'active').length}</b></div><div class="crm-k"><span>Waiting for checks</span><b class="${waiting.length ? 'warn-t' : ''}">${waiting.length}</b></div>
    <div class="crm-k"><span>Purchase</span><b>${d.all.filter((x) => x.vendor_type !== 'subcontract').length}</b></div><div class="crm-k"><span>Sub-contracting</span><b>${d.all.filter((x) => x.vendor_type !== 'purchase').length}</b></div>
    <div class="crm-k"><span>Suspended</span><b class="${d.all.some((x) => x.status === 'suspended') ? 'bad-t' : ''}">${d.all.filter((x) => x.status === 'suspended').length}</b></div><div class="crm-k"><span>${V ? 'Bought so far' : 'Ordered so far'}</span><b>${inr(total)}</b></div></section>
  ${top.length ? html`<section class="card"><h2>${V ? 'Biggest vendors by value' : 'Biggest clients by value'}</h2><div class="tbars">${top.map((x) => html`<button class="tbar" data-act="p-pick" data-id="${x.id}"><span>${x.name}</span><i style="width:${Math.max(4, (Number(x.po_value) / topMax) * 100)}%"></i><b>${inr(Number(x.po_value))}</b></button>`)}</div></section>` : ''}
  ${false ? importBox('parties', 'role,name,gstin,city,payment_days,contact_name\nvendor,Om Trims,24AAACO1111F1Z4,Surat,30,Raju', 'role (vendor/customer/both), name, gstin, pan, city, state, phone, email, payment_days, contact_name, contact_phone') : ''}
  ${open.has('newparty') && d.create ? html`<form class="card form" data-form="newparty"><h2>New ${noun}</h2><div class="grid2"><label>Name<input id="np-name" required /></label><fieldset class="chks"><legend>Supplies</legend>${Object.entries(md.SUPPLIES).map(([k, t]) => html`<label class="chk"><input type="checkbox" name="np-sup" value="${k}" ${k === 'raw' ? 'checked' : ''} /> ${t}</label>`)}</fieldset><label>GSTIN<input id="np-gstin" placeholder="29ABCDE1234F1Z5" /></label><label>PAN<input id="np-pan" placeholder="ABCDE1234F" /></label>
    <label>City<input id="np-city" /></label><label>State<select id="np-state">${opts(INDIAN_STATES.map((x) => ({ id: x, label: x })), '', 'Choose…')}</select></label><label>Phone<input id="np-phone" inputmode="tel" /></label><label>Email<input id="np-email" type="email" /></label>
    <label>Payment days<input id="np-days" inputmode="numeric" placeholder="${V ? 'what they give us' : 'what we give them'}" /></label><label>Main contact<input id="np-cname" /></label><label>Contact phone<input id="np-cphone" inputmode="tel" /></label>
    ${V ? html`<label>Bank account <small>(checked by finance)</small><input id="np-bank" inputmode="numeric" /></label>` : ''}</div>
    <h3>Billing address</h3><p class="sub">Invoices go here. The state decides which GST applies.</p>${addrFields('nb-')}
    <h3>Shipping address</h3><label class="chk"><input type="checkbox" id="ns-same" checked /> Same as billing</label><div id="ns-box" hidden>${addrFields('ns-')}</div>
    <div class="row"><button class="primary" type="submit">Save as draft</button><button type="button" data-act="p-new">Cancel</button></div></form>` : ''}
  <section class="split vendor-split"><div class="card"><h2>${W}</h2>
    <div class="row"><input id="p-q" type="search" placeholder="Search name, code, GSTIN or city" value="${st.q[kind]}" style="flex:1;min-width:140px" />
      <select id="p-tf" aria-label="Type">${opts(Object.entries(md.SUPPLIES).map(([k, t]) => ({ id: k, label: t })), st.vtype, 'All types')}</select>
      <select id="p-sf" aria-label="Status">${opts([{ id: 'active', label: 'Active' }, { id: 'suspended', label: 'Inactive (suspended)' }, { id: 'draft', label: 'Draft' }, { id: 'verification', label: 'Waiting for checks' }], st.stat[kind], 'Active and inactive')}</select></div>
    ${d.list && d.list.length ? html`<div class="scroll"><table class="mini"><thead><tr><th>Vendor</th><th>Type</th><th>Contact person</th><th>Phone</th><th>Status</th><th></th></tr></thead><tbody>${d.list.map((x) => html`<tr class="${x.id === st.sel[kind] ? 'on' : ''}">
      <td><b>${x.name}</b><br><small class="mono">${x.code}${x.city ? ' · ' + x.city : ''}</small></td>
      <td>${(x.supplies as string[]).map((k) => html`<span class="chip ${k === 'sub' || k === 'stitch' ? 'warn' : k === 'fg' ? 'info' : 'neutral'}">${md.SUPPLIES[k] ?? k}</span> `)}</td>
      <td>${x.contact ?? '–'}</td><td>${x.contact_phone ? html`<a href="tel:${x.contact_phone}">${x.contact_phone}</a>` : '–'}</td>
      <td>${x.status === 'active' ? chip('accepted', 'Active') : x.status === 'suspended' ? chip('rejected', 'Inactive') : sChip(x.status)}</td>
      <td class="acts"><button class="sm ${x.id === st.sel[kind] ? 'primary' : ''}" data-act="p-pick" data-id="${x.id}">Profile</button>${x.has_app ? html`<button class="sm ghost" data-act="p-chat" data-id="${x.id}" title="Open the conversation in the vendor app">Chat</button>` : html`<small class="muted" title="This vendor has no vendor-app sign-in">no app</small>`}</td></tr>`)}</tbody></table></div>` : html`<p class="empty">Nothing matches.</p>`}</div>
  <div class="card" id="vendor-profile">${s && p ? (() => {
    const owner = (s.contacts as Contact[]).find((c) => (c.role ?? '').toLowerCase() === 'owner');
    const people = (s.contacts as Contact[]).filter((c) => c !== owner);
    const tab = (id: typeof st.ptab, label: string, n?: number) => html`<button class="${st.ptab === id ? 'on' : ''}" data-act="p-tab" data-id="${id}">${label}${n ? html` <small>${n}</small>` : ''}</button>`;
    const kv2 = (k: string, v: unknown) => html`<div class="kv"><span>${k}</span><b>${v ?? '–'}</b></div>`;
    const account = open.has('editparty') && d.edit ? html`<form class="form" data-form="editparty"><div class="grid2"><label>Name<input id="ep-name" value="${p.name}" /></label>
        <fieldset class="chks"><legend>Supplies</legend>${Object.entries(md.SUPPLIES).map(([k, t]) => html`<label class="chk"><input type="checkbox" name="ep-sup" value="${k}" ${(p.supplies ?? []).includes(k) ? 'checked' : ''} /> ${t}</label>`)}</fieldset>
        <label>GSTIN<input id="ep-gstin" value="${p.gstin ?? ''}" /></label><label>PAN<input id="ep-pan" value="${p.pan ?? ''}" /></label><label>City<input id="ep-city" value="${p.city ?? ''}" /></label>
        <label>State<select id="ep-state">${opts(INDIAN_STATES.map((x) => ({ id: x, label: x })), p.state ?? '', 'Choose…')}</select></label><label>Phone<input id="ep-phone" value="${p.phone ?? ''}" /></label><label>Email<input id="ep-email" value="${p.email ?? ''}" /></label>
        <label>Payment days<input id="ep-days" value="${p.payment_days ?? ''}" inputmode="numeric" /></label>
        <label>Early payment discount (%)<input id="ep-epd" value="${p.early_pay_discount ?? ''}" inputmode="decimal" placeholder="e.g. 2" /></label><label>If paid within (days)<input id="ep-epdays" value="${p.early_pay_days ?? ''}" inputmode="numeric" placeholder="e.g. 7" /></label>
        <label>Shipping charges<select id="ep-ship">${opts([{ id: 'included', label: 'Included in the price' }, { id: 'extra', label: 'Extra, on the invoice' }], p.shipping_terms ?? '', 'Not set')}</select></label>
        ${V || p.bank_account ? html`<label>Bank account number <small>(blank = keep ${p.bank_account ?? 'none'})</small><input id="ep-bank" inputmode="numeric" /></label>` : ''}</div><label>Notes<input id="ep-notes" value="${p.notes ?? ''}" /></label>
        ${['active', 'suspended'].includes(p.status) ? html`<p class="sub">Changing the GSTIN or bank account sends this ${noun} back for checking until it is approved again.</p>` : ''}<div class="row"><button class="primary" type="submit">Save</button><button type="button" data-act="p-edit">Cancel</button></div></form>`
      : html`<div class="kvs">${kv2('Vendor type', (p.supplies ?? []).map((k: string) => md.SUPPLIES[k] ?? k).join(', ') || md.VENDOR_TYPES[md.typeOf(p)])}${kv2('GSTIN', p.gstin)}${kv2('PAN', p.pan)}${kv2('Payment days', p.payment_days)}
        <div class="kv"><span>Account number</span><b>${p.bank_account ?? '–'} ${p.bank_account ? (p.bank_verified_by ? chip('accepted', 'verified') : chip('held', 'not verified')) : ''}</b></div>
        ${kv2('Early payment discount', p.early_pay_discount != null ? `${Number(p.early_pay_discount)}%${p.early_pay_days != null ? ` if paid within ${p.early_pay_days} days` : ''}` : null)}
        ${kv2('Shipping charges', p.shipping_terms === 'included' ? 'Included in the price' : p.shipping_terms === 'extra' ? 'Extra, on the invoice' : null)}${kv2('Phone', p.phone)}${kv2('Email', p.email)}</div>${p.notes ? html`<p>${p.notes}</p>` : ''}`;
    const person = (c: Contact) => html`<li><b>${c.name}</b>${c.is_primary ? html` <span class="chip info">main</span>` : ''}${c.role && c.role.toLowerCase() !== 'owner' ? html` <small>${c.role}</small>` : ''}<br><small>${c.phone ? html`<a href="tel:${c.phone}">${c.phone}</a>` : 'no phone'} · ${c.email ? html`<a href="mailto:${c.email}">${c.email}</a>` : 'no email'}</small>${d.edit ? html` <button class="ghost sm" data-act="c-del" data-id="${c.id}" aria-label="Remove ${c.name}">Remove</button>` : ''}</li>`;
    const contactForm = (role: string, label: string) => d.edit ? html`<form class="row" data-form="addcontact" data-role="${role}"><input id="ct-name-${role}" placeholder="Name" required /><input id="ct-email-${role}" placeholder="Email" type="email" /><input id="ct-phone-${role}" placeholder="Phone" inputmode="tel" style="width:140px" />${role === 'person' ? html`<input id="ct-role-${role}" placeholder="Role, e.g. Sales" style="width:130px" />` : ''}<button type="submit">${label}</button></form>` : '';
    const contacts = html`<h3>Owner</h3>${owner ? html`<ul class="plain">${person(owner)}</ul>` : html`<p class="empty">No owner recorded.</p>${contactForm('owner', 'Save owner')}`}
      <h3>Contact persons</h3>${people.length ? html`<ul class="plain">${people.map(person)}</ul>` : html`<p class="empty">No contact person yet.</p>`}${contactForm('person', 'Add contact person')}
      <h3>Addresses</h3>${(['billing', 'shipping', 'registered', 'works'] as const).map((k) => { const list = (s.addresses as Addr[]).filter((x) => x.kind === k); return list.length || k === 'billing' || k === 'shipping' ? html`<div class="addrs"><h4>${k === 'billing' ? 'Billing' : k === 'shipping' ? 'Shipping' : k === 'registered' ? 'Registered office' : 'Works'}</h4>${list.length ? list.map((a) => open.has('ea-' + a.id) && d.edit ? html`<form class="form" data-form="editaddr" data-id="${a.id}">${addrFields('ea-', a)}<div class="row"><button class="primary" type="submit">Save</button><button type="button" data-act="a-edit" data-id="${a.id}">Cancel</button></div></form>` : html`<div class="addr"><div><b>${a.label || k}</b> ${a.is_default ? html`<span class="chip info">default</span>` : ''}<br>${[a.line1, a.line2].filter(Boolean).join(', ')}<br>${[a.city, a.state, a.pincode].filter(Boolean).join(', ')}${a.contact_name || a.phone ? html`<br><small>${[a.contact_name, a.phone].filter(Boolean).join(' · ')}${a.gstin ? ' · GSTIN ' + a.gstin : ''}</small>` : ''}</div>${d.edit ? html`<div class="row">${!a.is_default ? html`<button class="ghost sm" data-act="a-def" data-id="${a.id}">Make default</button>` : ''}<button class="ghost sm" data-act="a-edit" data-id="${a.id}">Edit</button><button class="ghost sm" data-act="a-del" data-id="${a.id}" aria-label="Remove address">Remove</button></div>` : ''}</div>`) : html`<p class="empty">None yet.</p>`}</div>` : ''; })}
      ${d.edit ? (open.has('addaddr') ? html`<form class="form" data-form="addaddr"><label>Type<select id="ad-kind"><option value="billing">Billing</option><option value="shipping">Shipping</option><option value="registered">Registered office</option><option value="works">Works</option></select></label>${addrFields('ad-')}<label class="chk"><input type="checkbox" id="ad-def" /> Make this the default for its type</label><div class="row"><button class="primary" type="submit">Add address</button><button type="button" data-act="a-add">Cancel</button></div></form>` : html`<div class="row"><button data-act="a-add">Add another address</button></div>`) : ''}`;
    const jump = (m: Mat) => { if (m.prev_rate == null) return html`<small class="muted">first price</small>`; const dlt = m.rate - m.prev_rate; const pc = m.prev_rate ? (dlt / m.prev_rate) * 100 : 0;
      return html`<span class="${dlt > 0 ? 'bad-t' : dlt < 0 ? 'ok-t' : ''}">${dlt > 0 ? '▲' : dlt < 0 ? '▼' : '='} ${money(String(Math.abs(dlt)))} (${pc > 0 ? '+' : ''}${pc.toFixed(1)}%)</span><br><small>from ${money(String(m.prev_rate))} · ${dateOnly(String(m.prev_date).slice(0, 10))}</small>`; };
    const materials = html`${(s.materials as Mat[]).length ? html`<div class="scroll"><table class="mini"><thead><tr><th>Material</th><th>UOM</th><th class="r">Price</th><th>Price date</th><th>Last price jump</th></tr></thead><tbody>${(s.materials as Mat[]).map((m) => html`<tr>
      <td><b class="mono">${m.code}</b><br><small>${m.name}</small>${m.kind === 'job' ? html` <span class="chip warn">job work · ${m.process}</span>` : ''}${m.asked ? html`<br><small class="warn-t">asked ${money(String(m.asked))}, waiting</small>` : ''}</td>
      <td>${m.unit ?? m.uom}</td><td class="r"><b>${money(String(m.rate))}</b></td><td>${dateOnly(String(m.price_date).slice(0, 10))}${m.last_ordered ? html`<br><small>last ordered ${dateOnly(String(m.last_ordered).slice(0, 10))}</small>` : ''}</td><td>${jump(m)}</td></tr>`)}</tbody></table></div>` : html`<p class="empty">No agreed prices with this vendor yet.</p>`}
      ${d.ratePropose && p.status === 'active' ? html`<h3>Propose a new price</h3><form class="row" data-form="addrate"><select id="rt-item">${opts(d.items.map((i) => ({ id: i.id, label: `${i.code} · ${i.name}` })))}</select><input id="rt-rate" inputmode="decimal" placeholder="Price" style="width:90px" required /><input id="rt-from" type="date" value="${todayIso()}" /><button type="submit">Propose price</button></form><p class="sub">Another person approves each price. Full rate history is under Masters → Vendor rates.</p>` : ''}
      ${(s.rates as Row[]).some((r) => r.status === 'proposed' && d.rateApprove && !rateMine(r as { proposed_by: string })) ? html`<h3>Waiting for approval</h3><table class="mini"><tbody>${(s.rates as Row[]).filter((r) => r.status === 'proposed').map((r) => html`<tr><td>${r.item_code}</td><td class="r">${money(r.rate)} / ${r.unit}</td><td>from ${dateOnly(String(r.effective_from).slice(0, 10))}</td><td>${!rateMine(r as { proposed_by: string }) ? html`<button class="sm" data-act="r-approve" data-id="${r.id}">Approve</button>` : ''}</td></tr>`)}</tbody></table>` : ''}`;
    const SST: Record<string, [string, string]> = { sent: ['info', 'On the way'], received: ['warn', 'Received, to decide'], approved: ['accepted', 'Approved'], rejected: ['rejected', 'Rejected'], resubmit: ['held', 'Asked for another'] };
    const samples = html`<div class="row"><a href="#fabricsamples" data-view="fabricsamples" class="link">Record a sample or see all samples under Sampling →</a></div>
      ${(s.samples as Row[]).length ? html`<div class="sample-grid">${(s.samples as Row[]).map((x) => html`<article class="sample-card">
        ${x.has_photo ? html`<button class="sample-pic" data-act="p-sample-photo" data-id="${x.id}" aria-label="See the picture of ${x.sample_name ?? x.number}"><img data-sample-img="${x.id}" alt="" /></button>` : html`<div class="sample-pic none">No picture</div>`}
        <div class="sample-body"><div class="row between"><b>${x.sample_name ?? x.description}</b><span class="chip ${(SST[x.status] ?? ['neutral'])[0]}">${(SST[x.status] ?? [x.status, x.status])[1]}</span></div>
          <small>${x.sample_type ?? 'Type not given'} · <span class="mono">${x.number}</span> · ${dateOnly(x.sent_on)}${x.courier && x.courier !== 'By hand' ? ' · ' + x.courier : ''}</small>
          <div class="sample-price">${x.price != null ? html`<b>${money(String(x.price))}</b>${x.price_unit ? ' / ' + x.price_unit : ''}` : html`<small class="muted">no price given</small>`}</div>
          ${x.description && x.description !== x.sample_name ? html`<p class="sub">${x.description}</p>` : ''}${x.response ? html`<p><small class="muted">Our remarks${x.decided_by_name ? ' (' + x.decided_by_name + ')' : ''}:</small> ${x.response}</p>` : ''}
          ${d.inbox && ['sent', 'received'].includes(x.status) ? html`<form class="row" data-form="vi-decide" data-id="${x.id}"><input id="vi-c-${x.id}" placeholder="Remarks for the vendor" style="flex:1;min-width:120px" /><select id="vi-d-${x.id}"><option value="approved">Approve</option><option value="resubmit">Ask for another</option><option value="rejected">Reject</option></select><button class="sm primary" type="submit">Save</button></form>` : ''}</div></article>`)}</div>` : html`<p class="empty">No new material samples from this vendor yet.</p>`}`;
    const LBL: Record<string, string> = { 'partner.create': 'Vendor added', 'partner.update': 'Details changed', 'partner.submit': 'Sent for checking', 'partner.bank.verify': 'Bank account verified', 'partner.approve': 'Approved', 'partner.suspend': 'Made inactive', 'partner.reactivate': 'Made active again', 'partner.contact.add': 'Contact added', 'partner.contact.remove': 'Contact removed', 'partner.address.add': 'Address added', 'partner.address.update': 'Address changed', 'partner.address.remove': 'Address removed', 'rate.proposed': 'Price proposed', 'rate.approved': 'Price agreed', 'rate.superseded': 'Price agreed (later replaced)', 'rate.rejected': 'Price turned down', 'vendor.user': 'Vendor app sign-in made' };
    const history = html`<ul class="timeline">${(s.history as Row[]).map((h) => html`<li><b>${LBL[h.action] ?? (h.action.startsWith('po.') ? `Purchase order ${h.action.slice(3).replace(/_/g, ' ')}` : h.action.replace(/\./g, ' '))}</b>${h.ref ? html` · <span class="mono">${h.ref}</span>` : ''} <small>by ${h.who ?? 'system'} · ${when(h.at)}${h.reason ? ' · ' + h.reason : ''}</small></li>`)}</ul>${(s.history as Row[]).length ? '' : html`<p class="empty">Nothing yet.</p>`}`;
    return html`<div class="row between"><h2>${p.name} ${p.status === 'active' ? chip('accepted', 'Active') : p.status === 'suspended' ? chip('rejected', 'Inactive') : sChip(p.status)}</h2>${s.hasApp ? html`<button class="sm" data-act="p-chat" data-id="${p.id}">Chat on app</button>` : ''}</div>
      <p class="sub">${p.code}${p.city ? ' · ' + p.city : ''}${p.state ? ', ' + p.state : ''} · added by ${s.creator}</p>
      <ol class="wf">${step('Details added', phase === 1, phase > 1)}${step('Checked (bank by finance)', phase === 2, phase > 2)}${step('Approved', phase === 3 && p.status === 'active', p.status === 'active')}</ol>
      <div class="row">${d.edit && !open.has('editparty') && st.ptab === 'account' ? html`<button data-act="p-edit">Edit</button>` : ''}${p.status === 'draft' && d.submit ? html`<button class="primary" data-act="p-submit">Send for checking</button>` : ''}
        ${p.status === 'verification' && p.bank_account && !p.bank_verified_by && d.bankOk && !mine ? html`<button class="primary" data-act="p-bank">Verify bank account</button>` : ''}
        ${p.status === 'verification' && d.approve && !mine && (!p.bank_account || p.bank_verified_by) ? html`<button class="primary" data-act="p-approve">Approve</button>` : ''}
        ${p.status === 'verification' && mine ? html`<small class="sub">Someone else must check and approve this. You cannot approve what you added.</small>` : ''}
        ${p.status === 'active' && d.suspend ? html`<button data-act="p-suspendopen">Make inactive…</button>` : ''}${p.status === 'suspended' && d.suspend ? html`<button class="primary" data-act="p-reactivate">Make active</button>` : ''}</div>
      ${open.has('suspend') ? html`<form class="row" data-form="p-suspend"><input id="p-reason" placeholder="Why? (no new orders while inactive)" style="flex:1" /><button type="submit">Confirm</button></form>` : ''}
      <div class="tabs ptabs" role="tablist">${tab('account', 'Account')}${tab('contacts', 'Contact details', s.contacts.length)}${tab('materials', 'Materials and prices', (s.materials as Mat[]).length)}${tab('samples', 'New samples', (s.samples as Row[]).length)}${tab('history', 'History')}</div>
      ${st.ptab === 'account' ? account : st.ptab === 'contacts' ? contacts : st.ptab === 'materials' ? materials : st.ptab === 'samples' ? samples : history}${VPV.sampleViewer()}`;
  })() : html`<p class="empty">Click Profile on a ${noun} to see the details.</p>`}</div></section>`;
}
type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
type Contact = { id: string; name: string; role: string | null; phone: string | null; email: string | null; is_primary: boolean };
type Mat = { item_id: string; code: string; name: string; uom: string; unit: string | null; kind: string; process: string | null; rate: number; price_date: string; prev_rate: number | null; prev_date: string | null; last_ordered: string | null; asked: number | null };
export const vendorsView = () => partiesView('vendor');

// ───────────────────────── events ─────────────────────────
const roleNow = (): 'vendor' => 'vendor';
const PARTY_FIELDS = (p: string) => ({ name: val(p + 'name') || undefined, gstin: val(p + 'gstin'), pan: val(p + 'pan'), city: val(p + 'city'), state: val(p + 'state'), phone: val(p + 'phone'), email: val(p + 'email') });

export async function onClick(t: HTMLElement): Promise<boolean> {
  const b = t.closest('[data-act]') as HTMLElement | null; if (!b) return false;
  const a = b.dataset.act!, id = b.dataset.id ?? '';
  const done = async () => { await R.render(); return true; };
  switch (a) {
    case 'lv-filter': st.lvl = st.lvl === id ? '' : id as typeof st.lvl; return done();
    case 'lv-save': {
      const vals = new Map<string, Record<string, string>>();
      document.querySelectorAll('input[data-lv]').forEach((e) => { const x = e as HTMLInputElement; const [iid, k] = x.dataset.lv!.split('|'); vals.set(iid, { ...(vals.get(iid) ?? {}), [k]: x.value.trim() }); });
      await act('Stock levels saved', async (c) => {
        for (const [iid, v] of vals) {
          const cur = (await c.db.query('SELECT version, min_stock::float AS msl, reorder_level::float AS rl, reorder_qty::float AS rq FROM item WHERE id=$1', [iid])).rows[0];
          const same = (a: string, b: number | null) => (a === '' ? b == null : b != null && Number(a) === b);
          if (same(v.msl, cur.msl) && same(v.rl, cur.rl) && same(v.rq, cur.rq)) continue;
          await lv.setStockLevels(c, { itemId: iid, expectedVersion: cur.version, minStock: v.msl, reorderLevel: v.rl, reorderQty: v.rq });
        }
      }); return true;
    }
    case 'mat-col-del': { capMat(); st.draft['mat-cols'] = (st.draft['mat-cols'] ?? '').split(',').filter((x) => x && x !== id).join(','); return done(); }
    case 'mat-tab': matTab = id as 'materials' | 'types'; return done();
    case 'mat-new': { toggle('newmat'); st.draft = {}; st.newType = ''; await R.render(); if (open.has('newmat')) document.getElementById('newmat-form')?.scrollIntoView({ behavior: 'smooth', block: 'start' }); return true; }
    case 'mat-pick': st.mat = st.mat === id ? '' : id; open.delete('editmat'); open.delete('matoff'); await done(); if (st.mat) document.getElementById('mat-detail')?.scrollIntoView({ behavior: 'smooth', block: 'start' }); return true;
    case 'mat-price': if (priceOpen.has(id)) priceOpen.delete(id); else priceOpen.add(id); await R.render(); return true;
    case 'mat-typefilter': st.matType = st.matType === id ? '' : id; return done();
    case 'mat-edit': toggle('editmat'); return done();
    case 'mat-offopen': toggle('matoff'); return done();
    case 'mat-submit': { const v = await verOf('item', st.mat); await act('Sent for approval', (c) => masters.submitItem(c, { itemId: st.mat, expectedVersion: v })); return true; }
    case 'mat-approve': { const v = await verOf('item', st.mat); await act('Material approved. It can now be bought and sold', (c) => masters.approveItem(c, { itemId: st.mat, expectedVersion: v })); return true; }
    case 'mat-on': { const v = await verOf('item', st.mat); await act('Switched back on', (c) => md.setMaterialActive(c, { itemId: st.mat, expectedVersion: v, active: true })); return true; }
    case 'mx-import-materials': toggle('importmaterials'); st.importRes = null; return done();
    case 'mx-import-parties': toggle('importparties'); st.importRes = null; return done();
    case 'mx-import-close': open.delete('importmaterials'); open.delete('importparties'); st.importRes = null; st.draft['imp-text'] = ''; return done();
    case 'ty-new': toggle('newtype'); return done();
    case 'ty-pick': st.typ = st.typ === id ? '' : id; return done();
    case 'ty-toggle': { await act(id === 'inactive' ? 'Type switched off' : 'Type switched on', (c) => md.updateMaterialType(c, { id: st.typ, status: id as 'active' | 'inactive' })); return true; }
    case 'p-new': toggle('newparty'); return done();
    case 'p-pick': { const on = st.sel[roleNow()] !== id; st.sel[roleNow()] = on ? id : ''; st.ptab = 'account'; open.delete('editparty'); open.delete('suspend'); await R.render(); if (on) document.getElementById('vendor-profile')?.scrollIntoView({ behavior: 'smooth', block: 'start' }); return true; }
    case 'p-edit': toggle('editparty'); return done();
    case 'p-tab': st.ptab = id as typeof st.ptab; open.delete('editparty'); return done();
    case 'p-sample-new': st.sampleOpen = !st.sampleOpen; return done();
    case 'p-sample-photo': await VPV.showSamplePhoto(id); return true;
    case 'p-chat': { const { openInbox } = await import('./views-vendor.js'); openInbox(id); return true; }
    case 'p-suspendopen': toggle('suspend'); return done();
    case 'p-submit': { const v = await verOf('partner', st.sel[roleNow()]); await act('Sent for checking', (c) => masters.submitPartner(c, { partnerId: st.sel[roleNow()], expectedVersion: v })); return true; }
    case 'p-bank': { const v = await verOf('partner', st.sel[roleNow()]); await act('Bank account verified', (c) => masters.verifyPartnerBank(c, { partnerId: st.sel[roleNow()], expectedVersion: v })); return true; }
    case 'p-approve': { const v = await verOf('partner', st.sel[roleNow()]); await act('Approved. It can now be used on orders', (c) => masters.approvePartner(c, { partnerId: st.sel[roleNow()], expectedVersion: v })); return true; }
    case 'p-reactivate': { const v = await verOf('partner', st.sel[roleNow()]); await act('Reactivated', (c) => md.reactivateParty(c, { partnerId: st.sel[roleNow()], expectedVersion: v })); return true; }
    case 'c-del': await act('Contact removed', (c) => md.removeContact(c, { contactId: id })); return true;
    case 'a-add': open.has('addaddr') ? open.delete('addaddr') : open.add('addaddr'); await R.render(); return true;
    case 'a-edit': open.has('ea-' + id) ? open.delete('ea-' + id) : open.add('ea-' + id); await R.render(); return true;
    case 'a-def': await act('Default address changed', (c) => md.setDefaultAddress(c, { addressId: id })); return true;
    case 'a-del': await act('Address removed', (c) => md.removeAddress(c, { addressId: id })); return true;
    case 'r-approve': await act('Price approved', (c) => masters.approveRate(c, { rateId: id })); return true;
  }
  return false;
}

export async function onSubmit(form: string, f?: HTMLElement, ev?: SubmitEvent): Promise<boolean> {
  const sel = () => st.sel[roleNow()];
  switch (form) {
    case 'lv-colours': {
      const cs = [...(f?.querySelectorAll('input[name="lv-col"]:checked') ?? [])].map((e) => (e as HTMLInputElement).value);
      const r = await act('Colour materials made', (c) => lv.addColours(c, { itemId: st.mat, colours: cs }));
      if (r) toast(`${r.made.length} colour material${r.made.length === 1 ? '' : 's'} made: ${r.made.join(', ')}`); return true;
    }
    case 'lv-attach': await act('Now a colour of that material', (c) => lv.attachColour(c, { itemId: st.mat, baseId: val('lv-base'), colour: val('lv-colour') })); return true;
    case 'newmat': {
      capMat(); const cols = (st.draft['mat-cols'] ?? '').split(',').filter(Boolean);
      const r = await act(cols.length ? 'Material and its colours saved as drafts' : 'Material saved as a draft. Send it for approval when ready', async (c) => {
        const m = await md.createMaterialFull(c, { typeId: val('mat-type'), name: val('mat-name'), purchaseUnit: val('mat-pu'), bomUnit: val('mat-bu'), purchaseFactor: (document.getElementById('mat-pf') as HTMLInputElement | null)?.value ?? null,
          vendorName: val('mat-vn'), hsnCode: val('mat-hsn') || undefined, gstRate: val('mat-gst'), gsm: val('mat-gsm'), width: val('mat-width'), locationId: val('mat-wh') || null, purchasePack: val('mat-pack') });
        if (cols.length) await lv.addColours(c, { itemId: m.id, colours: cols });
        return m;
      });
      if (r) { open.delete('newmat'); st.mat = r.id; st.draft = {}; st.newType = ''; await R.render(); } return true;
    }
    case 'editmat': {
      const attrs: Record<string, string> = {}; f?.querySelectorAll('input[id^="ea-"]').forEach((e) => { const i = e as HTMLInputElement; attrs[i.id.slice(3)] = i.value.trim(); });
      const v = await verOf('item', st.mat);
      void attrs;
      const r = await act('Saved', (c) => md.updateMaterial(c, { itemId: st.mat, expectedVersion: v, name: val('em-name'), hsnCode: val('em-hsn'), gstRate: val('em-gst'), description: val('em-desc'),
        purchaseUnit: val('em-pu'), purchaseFactor: val('em-pf') || null, vendorName: val('em-vn'), gsm: val('em-gsm'), width: val('em-width'), locationId: val('em-wh') || null, purchasePack: val('em-pack') || null }));
      if (r) { open.delete('editmat'); await R.render(); } return true;
    }
    case 'mat-off': { const v = await verOf('item', st.mat); const r = await act('Switched off', (c) => md.setMaterialActive(c, { itemId: st.mat, expectedVersion: v, active: false, reason: val('mat-reason') })); if (r) { open.delete('matoff'); await R.render(); } return true; }
    case 'newtype': {
      const name = val('ty-name'); const kind = val('ty-kind');
      const code = name.toUpperCase().replace(/[^A-Z0-9]+/g, '').slice(0, 10) || 'TYPE';
      const r = await act('Material type added', async (c) => md.createMaterialType(c, { code, name, kind, defaultUnit: kind === 'FABRIC' ? 'KG' : 'PC', tracking: kind === 'FABRIC' ? 'ROLL' : 'LOT', prefix: code.slice(0, 3), attrs: [] }));
      if (r) { open.delete('newtype'); st.typ = r.id; await R.render(); } return true;
    }
    case 'edittype': await act('Saved', async (c) => md.updateMaterialType(c, { id: st.typ, name: val('et-name') })); return true;
    case 'newunit': { const r = await act('Unit added', (c) => admin.createUnit(c, { code: val('un-code').toUpperCase(), name: val('un-name'), precision: Number(val('un-prec')) })); if (r) await R.render(); return true; }
    case 'newparty': {
      const role = roleNow();
      const r = await act('Vendor saved as a draft', (c) => md.createParty(c, { ...PARTY_FIELDS('np-'), name: val('np-name'), role, supplies: [...document.querySelectorAll<HTMLInputElement>('input[name=np-sup]:checked')].map((x) => x.value), paymentDays: val('np-days') ? Number(val('np-days')) : undefined, bankAccount: val('np-bank') || undefined, contact: val('np-cname') ? { name: val('np-cname'), phone: val('np-cphone') || undefined } : undefined, ...(val('nb-line') ? { billing: readAddr('nb-'), shippingSameAsBilling: (document.getElementById('ns-same') as HTMLInputElement).checked, shipping: (document.getElementById('ns-same') as HTMLInputElement).checked ? undefined : (val('ns-line') ? readAddr('ns-') : undefined) } : {}) }));
      if (r) { open.delete('newparty'); st.sel[role] = r.id; await R.render(); } return true;
    }
    case 'editparty': {
      const v = await verOf('partner', sel());
      const r = await act('Saved', (c) => md.updateParty(c, { partnerId: sel(), expectedVersion: v, ...PARTY_FIELDS('ep-'), paymentDays: val('ep-days') ? Number(val('ep-days')) : null, notes: val('ep-notes'), bankAccount: val('ep-bank'),
        supplies: [...document.querySelectorAll<HTMLInputElement>('input[name=ep-sup]:checked')].map((x) => x.value), earlyPayDiscount: val('ep-epd'), earlyPayDays: val('ep-epdays') ? Number(val('ep-epdays')) : null, shippingTerms: (val('ep-ship') || null) as 'included' | 'extra' | null }));
      if (r) { open.delete('editparty'); if ((r as { sentBack?: boolean }).sentBack) toast('Sent back for checking because the GSTIN or bank account changed'); await R.render(); } return true;
    }
    case 'p-suspend': { const v = await verOf('partner', sel()); const r = await act('Suspended. No new orders can be raised', (c) => md.suspendParty(c, { partnerId: sel(), expectedVersion: v, reason: val('p-reason') })); if (r) { open.delete('suspend'); await R.render(); } return true; }
    case 'p-sample': {
      const file = (document.getElementById('sm-photo') as HTMLInputElement | null)?.files?.[0];
      if (file && file.size > 3 * 1024 * 1024) { toast('That picture is over 3 MB', 'bad'); return true; }
      const photo = file ? { mime: file.type, dataBase64: await new Promise<string>((ok) => { const r = new FileReader(); r.onload = () => ok(String(r.result)); r.readAsDataURL(file); }) } : undefined;
      const r = await act('Sample saved', (c) => VPD.recordSample(c, { partnerId: sel(), sampleName: val('sm-name'), sampleType: val('sm-type'), price: val('sm-price'), priceUnit: val('sm-unit'), remarks: val('sm-remarks'), photo }));
      if (r) { st.sampleOpen = false; await R.render(); } return true;
    }
    case 'addcontact': { const k = f?.dataset.role ?? 'person'; const g = (x: string) => (document.getElementById(`ct-${x}-${k}`) as HTMLInputElement | null)?.value.trim() || undefined;
      const r = await act(k === 'owner' ? 'Owner saved' : 'Contact added', (c) => md.addContact(c, { partnerId: sel(), name: g('name') ?? '', role: k === 'owner' ? 'Owner' : g('role'), phone: g('phone'), email: g('email') })); if (r) await R.render(); return true; }
    case 'addaddr': { const r = await act('Address added', (c) => md.addAddress(c, { partnerId: sel(), kind: val('ad-kind'), ...readAddr('ad-'), makeDefault: (document.getElementById('ad-def') as HTMLInputElement).checked })); if (r) { open.delete('addaddr'); await R.render(); } return true; }
    case 'editaddr': { const aid = (ev?.target as HTMLElement).closest('form')!.dataset.id!; const r = await act('Address saved', (c) => md.updateAddress(c, { addressId: aid, ...readAddr('ea-') })); if (r) { open.delete('ea-' + aid); await R.render(); } return true; }
    case 'addrate': await act('Price proposed. A different person approves it', (c) => masters.proposeRate(c, { partnerId: sel(), itemId: val('rt-item'), rate: val('rt-rate'), effectiveFrom: val('rt-from') })); return true;
    case 'import-materials': case 'import-parties': {
      const what = form === 'import-materials' ? 'materials' : 'parties'; const text = (document.getElementById('imp-text') as HTMLTextAreaElement).value; st.draft['imp-text'] = text;
      const dry = (ev?.submitter as HTMLElement | null)?.dataset.check === '1';
      try { const r = await (await import('./ctx.js')).K.world.as(S.user, (c) => (what === 'materials' ? md.importMaterials(c, text, dry) : md.importParties(c, text, dry))); st.importRes = { ...r, what };
        if (!dry && !r.errors.length) { toast(`${r.created} rows added`); st.draft['imp-text'] = ''; } }
      catch (e) { toast((e as Error).message, 'bad'); }
      await R.render(); return true;
    }
  }
  return false;
}

export async function onChange(t: HTMLInputElement): Promise<boolean> {
  if (t.id === 'ns-same') { const b = document.getElementById('ns-box'); if (b) b.hidden = t.checked; return true; }
  if (t.id === 'mat-type') { capMat(); st.newType = t.value; await R.render(); return true; }
  if (t.dataset.mat === 'u') { capMat(); await R.render(); return true; }
  if (t.id === 'mat-col-add' && t.value) { capMat(); const now = (st.draft['mat-cols'] ?? '').split(',').filter(Boolean); if (!now.includes(t.value)) now.push(t.value); st.draft['mat-cols'] = now.join(','); await R.render(); return true; }
  if (t.id === 'mat-sf') { st.matStatus = t.value; await R.render(); return true; }
  if (t.id === 'mat-tf') { st.matType = t.value; await R.render(); return true; }
  if (t.id === 'p-sf') { st.stat[roleNow()] = t.value; await R.render(); return true; }
  if (t.id === 'p-tf') { st.vtype = t.value; await R.render(); return true; }
  return false;
}
export async function onInput(t: HTMLInputElement): Promise<boolean> {
  const set = t.id === 'mat-q' ? () => { st.matQ = t.value; } : t.id === 'p-q' ? () => { st.q[roleNow()] = t.value; } : null;
  if (!set) return false;
  set(); await R.render(); const el = document.getElementById(t.id) as HTMLInputElement | null; if (el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length); } return true;
}
void esc;

/** Sample thumbnails load after the page is drawn (pictures are kept apart from the list). */
const imgCache = new Map<string, string>();
export async function loadSampleImages() {
  for (const el of document.querySelectorAll<HTMLImageElement>('img[data-sample-img]')) {
    const id = el.dataset.sampleImg!;
    if (!imgCache.has(id)) { const p = await read((db) => VPD.parcelPhoto(db, uid(), id)).catch(() => null); if (!p) continue; imgCache.set(id, `data:${p.mime};base64,${p.data}`); }
    el.src = imgCache.get(id)!;
  }
}
