// The vendor app (a vendor's people: their orders, materials and prices, parcels, and a conversation with the company)
// and the company's vendor inbox (every vendor's messages, order updates and parcels).
import { html, raw, money, qty, esc, when, type Raw } from './lib.js';
import { K, S, uid, read, val, act, head, denied, R, opts, toast, todayIso } from './ctx.js';
import * as vp from '../src/domain/vendor-portal.js';
import { can } from '../src/core/permissions.js';

const ANY = { anySite: true } as const;
type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const st = { purpose: 'lab_dip' as string, open: '' as string, priceFor: '' as string, inboxVendor: '' as string, inboxTab: 'messages' as 'messages' | 'updates' | 'parcels', viewer: null as null | { url: string; name: string } };
const PO_STATE: Record<string, [string, string]> = { released: ['warn', 'Waiting for you to accept'], acknowledged: ['info', 'Accepted'], partial_receipt: ['info', 'Part received'], completed: ['ok', 'Received in full'], short_closed: ['neutral', 'Closed'], closed: ['neutral', 'Closed'] };
const PCL_STATE: Record<string, [string, string]> = { sent: ['info', 'On the way'], received: ['warn', 'Received, being checked'], approved: ['ok', 'Approved'], rejected: ['bad', 'Rejected'], resubmit: ['warn', 'Send another'] };
const chipOf = (m: Record<string, [string, string]>, s: string) => html`<span class="chip ${m[s]?.[0] ?? 'neutral'}">${m[s]?.[1] ?? s}</span>`;
const readFile = (f: File) => new Promise<string>((ok, bad) => { const r = new FileReader(); r.onload = () => ok(String(r.result)); r.onerror = () => bad(r.error); r.readAsDataURL(f); });
const fileOf = (id: string) => (document.getElementById(id) as HTMLInputElement | null)?.files?.[0];
async function picture(id: string) { const f = fileOf(id); if (!f) return undefined; if (f.size > 3 * 1024 * 1024) { toast('That picture is over 3 MB', 'bad'); throw new Error('too big'); } return { mime: f.type, dataBase64: await readFile(f), fileName: f.name }; }
function show(mime: string, data: string, name: string) {
  if (st.viewer) URL.revokeObjectURL(st.viewer.url);
  st.viewer = { url: URL.createObjectURL(new Blob([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))], { type: mime })), name };
}
const viewer = () => (st.viewer ? html`<div class="rt-viewer" data-act="vp-close" role="dialog" aria-label="Picture"><div class="rt-viewer-box"><div class="row between"><b>${st.viewer.name}</b><button class="sm" data-act="vp-close">Close</button></div><img src="${st.viewer.url}" alt="${st.viewer.name}" /></div></div>` : '');

// ───────────────────────── vendor side ─────────────────────────
async function me() { return read(async (db) => ({ v: await vp.vendorOf(db, uid()), ok: await can(db, uid(), 'vendor.portal', ANY) })); }

export async function ordersView(): Promise<Raw> {
  const { v, ok } = await me(); if (!v || !ok) return denied('Orders', 'Your purchase orders.', 'This sign-in is not a vendor.');
  const orders = await read((db) => vp.vendorOrders(db, uid())) as Row[];
  const waiting = orders.filter((o) => o.status === 'released').length;
  const card = (o: Row) => {
    const openNow = st.open === o.id; const canAct = ['released', 'acknowledged', 'partial_receipt'].includes(o.status);
    const lines = html`<ul class="app-list">${(o.lines as Row[]).map((l) => html`<li>
      <div><b class="mono">${l.code}</b> <small>${l.name}</small></div>
      <div class="app-kv"><span>${qty(l.qty)} ${l.unit} × ${money(l.rate)}</span><span>Received ${qty(l.received_qty)}</span></div>
      <div class="app-kv"><span>Need by <b>${l.due_date ?? '–'}</b></span><span>${canAct && openNow ? html`<label class="inline">You deliver by <input type="date" data-vpdate="${l.id}" value="${l.promised_date ?? l.due_date ?? ''}" aria-label="Delivery date line ${l.line_no}" /></label>` : html`You deliver by <b>${l.promised_date ?? '–'}</b>`}</span></div></li>`)}</ul>`;
    const form = canAct && openNow ? html`<form class="form" data-form="vp-order" data-id="${o.id}" data-status="${o.status}"><label>${o.status === 'released' ? 'Note to the buyer (optional)' : 'Update for the buyer'}<input id="vp-note-${o.id}" placeholder="${o.status === 'released' ? 'e.g. dyeing starts Monday' : 'e.g. 60% knitted, dispatch Friday'}" /></label>
      ${o.status !== 'released' ? html`<label class="chk"><input type="checkbox" id="vp-disp-${o.id}" /> Dispatched</label>` : ''}<div class="row"><button class="primary" type="submit">${o.status === 'released' ? 'Accept order' : 'Send update'}</button><button type="button" data-act="vp-open" data-id="${o.id}">Cancel</button></div></form>` : '';
    const hist = (o.updates as Row[]).length ? html`<ul class="timeline">${(o.updates as Row[]).map((u) => html`<li><b>${u.kind === 'accepted' ? 'Accepted' : u.kind === 'dates' ? 'Delivery dates changed' : u.kind === 'dispatched' ? 'Dispatched' : 'Update'}</b>${u.note ? ': ' + u.note : ''}${(u.dates as Row[]).length ? html` <small>(${(u.dates as Row[]).map((d) => `line ${d.line} → ${d.to}`).join(', ')})</small>` : ''} <small>${when(u.at)} · ${u.who ?? ''}</small></li>`)}</ul>` : '';
    return html`<section class="card"><div class="app-row"><h2 class="mono">${o.number}</h2><b>${money(o.total)}</b></div><div class="app-row">${chipOf(PO_STATE, o.status)}${canAct && !openNow ? html`<button class="sm ${o.status === 'released' ? 'primary' : ''}" data-act="vp-open" data-id="${o.id}">${o.status === 'released' ? 'Accept order' : 'Send update'}</button>` : ''}</div>${lines}${form}${hist}</section>`;
  };
  return html`${head(`Orders · ${v.name}`, 'Purchase orders from Kalyani to you. Accept each new order with the date you can deliver, and keep the buyer posted: progress, new dates, dispatch.')}
    <section class="card crm-sum"><div class="crm-k"><span>Waiting for you to accept</span><b class="${waiting ? 'warn-t' : ''}">${waiting}</b></div><div class="crm-k"><span>Open</span><b>${orders.filter((o) => ['acknowledged', 'partial_receipt'].includes(o.status)).length}</b></div><div class="crm-k"><span>Received in full</span><b>${orders.filter((o) => o.status === 'completed').length}</b></div></section>
    ${orders.length ? orders.map(card) : html`<section class="card"><p class="empty">No orders yet.</p></section>`}`;
}

export async function materialsView(): Promise<Raw> {
  const { v, ok } = await me(); if (!v || !ok) return denied('Materials and prices', 'What you supply.', 'This sign-in is not a vendor.');
  const list = await read((db) => vp.vendorMaterials(db, uid())) as Row[];
  return html`${head('Materials and prices', 'What you supply to Kalyani and the price agreed today. Ask for a new price from a date with a reason and your quotation; the buyer approves it before it applies.')}
    <section class="card">${list.length ? html`<ul class="app-list">${list.map((m) => { const key = `${m.item_id}|${m.kind}|${m.process ?? ''}`; return html`<li>
      <div class="app-row"><div><b class="mono">${m.code}</b><br><small>${m.name}</small></div>${m.kind === 'job' ? html`<span class="chip warn">Job work · ${m.process}</span>` : html`<span class="chip neutral">Supply</span>`}</div>
      <div class="app-kv"><span>Price today</span><span>${m.current_rate ? html`<b>${money(m.current_rate)}</b> / ${m.unit}` : '–'}</span></div>
      ${m.pending ? html`<div><span class="chip warn">You asked ${money(m.pending.rate)} from ${m.pending.from} · waiting</span></div>` : st.priceFor === key ? '' : html`<button class="sm" data-act="vp-price" data-id="${key}">Ask for a new price</button>`}
      ${st.priceFor === key ? html`<form class="form" data-form="vp-price" data-id="${key}"><label>New price (₹ / ${m.unit})<input id="vp-rate" inputmode="decimal" required /></label><label>From<input id="vp-from" type="date" value="${todayIso()}" required /></label>
        <label>Why <small>(the buyer sees this)</small><input id="vp-why" required placeholder="e.g. yarn price up 5%" /></label><label>Quotation <small>(image or PDF, optional)</small><input id="vp-quote" type="file" accept="image/*,application/pdf" /></label>
        <div class="row"><button class="primary" type="submit">Send request</button><button type="button" data-act="vp-price" data-id="">Cancel</button></div></form>` : ''}</li>`; })}</ul>` : html`<p class="empty">No agreed prices yet.</p>`}</section>`;
}

export async function courierView(): Promise<Raw> {
  const { v, ok } = await me(); if (!v || !ok) return denied('Courier', 'Parcels you send.', 'This sign-in is not a vendor.');
  const d = await read(async (db) => ({ parcels: await vp.listParcels(db, uid()) as Row[], orders: await vp.vendorOrders(db, uid()) as Row[], items: (await vp.vendorMaterials(db, uid())) as Row[] }));
  const items = [...new Map(d.items.map((m) => [m.item_id, m])).values()];
  return html`${head('Courier', 'Tell us about every parcel you send: lab dips and production samples for approval, and samples of new materials. You see our answer here and in Messages.', html`<button class="primary" data-act="vp-open" data-id="parcel">Send a parcel</button>`)}
    ${st.open === 'parcel' ? html`<form class="card form" data-form="vp-parcel"><h2>Parcel details</h2><div class="grid2">
      <label>What is it<select id="vp-purpose">${opts(Object.entries(vp.PURPOSES).map(([k, t]) => ({ id: k, label: t })), st.purpose)}</select></label><label>Courier<input id="vp-courier" required placeholder="DTDC, Blue Dart, by hand…" /></label>
      <label>Tracking / AWB number<input id="vp-awb" /></label><label>Sent on<input id="vp-sent" type="date" value="${todayIso()}" required /></label>
      <label>For order <small>(optional)</small><select id="vp-po">${opts(d.orders.map((o) => ({ id: o.id, label: o.number })), '', 'None')}</select></label><label>Material <small>(optional)</small><select id="vp-item">${opts(items.map((m) => ({ id: m.item_id, label: `${m.code} · ${m.name}` })), '', 'None / new material')}</select></label>
      <label>Colour or shade <small>(optional)</small><input id="vp-colour" placeholder="Navy, 3 shades" /></label><label>Photo <small>(optional)</small><input id="vp-photo" type="file" accept="image/*" /></label></div>
      ${st.purpose === 'material_sample' ? html`<fieldset class="form"><legend>New material sample</legend><label>Sample name<input id="vp-sname" required placeholder="e.g. Modal jersey 200 GSM" /></label>
        <label>Type<input id="vp-stype" list="vp-stypes" placeholder="Knit fabric, lace, elastic…" /><datalist id="vp-stypes">${vp.SAMPLE_TYPES.map((x) => html`<option value="${x}"></option>`)}</datalist></label>
        <div class="grid2"><label>Your price (₹)<input id="vp-sprice" inputmode="decimal" placeholder="e.g. 240" /></label><label>Per<input id="vp-sunit" placeholder="KG, M, PC" /></label></div></fieldset>` : ''}
      <label>${st.purpose === 'material_sample' ? 'Remarks' : 'What is in it'}<input id="vp-desc" required placeholder="e.g. lab dips for navy, shades A, B and C" /></label>
      <div class="row"><button class="primary" type="submit">Send details</button><button type="button" data-act="vp-open" data-id="">Cancel</button></div></form>` : ''}
    <section class="card">${d.parcels.length ? html`<ul class="app-list">${d.parcels.map((p) => html`<li>
      <div class="app-row"><b>${p.sample_name ?? vp.PURPOSES[p.purpose]}</b>${chipOf(PCL_STATE, p.status)}</div>${p.sample_name ? html`<small>${[p.sample_type, p.price != null ? `${money(String(p.price))}${p.price_unit ? ' / ' + p.price_unit : ''}` : null].filter(Boolean).join(' · ')}</small>` : ''}
      <small>${p.description}${p.colour ? ' · ' + p.colour : ''}${p.po_number ? ' · ' + p.po_number : ''}${p.item_code ? ' · ' + p.item_code : ''}</small>
      <div class="app-kv"><span class="mono">${p.number}</span><span>${p.courier}${p.tracking_no ? html` · <span class="mono">${p.tracking_no}</span>` : ''} · ${p.sent_on}</span></div>
      ${p.response ? html`<div><small class="muted">Kalyani:</small> ${p.response}</div>` : ''}${p.has_photo ? html`<button class="sm ghost" data-act="vp-photo" data-id="${p.id}">Photo</button>` : ''}</li>`)}</ul>` : html`<p class="empty">No parcels yet.</p>`}</section>${viewer()}`;
}

function threadView(msgs: Row[], mine: 'vendor' | 'company', partnerId?: string): Raw {
  return html`<div class="vp-thread" id="vp-thread">${msgs.length ? msgs.map((m) => html`<div class="vp-msg ${m.side === mine ? 'me' : m.side}"><div class="vp-bubble">${m.side === 'bot' ? html`<small class="muted">Assistant</small><br>` : m.side !== mine ? html`<small class="muted">${m.who ?? ''}</small><br>` : ''}${m.body}${m.has_image ? html`<br><button class="sm ghost" data-act="vp-img" data-id="${m.id}">Picture</button>` : ''}<br><small class="muted">${when(m.created_at)}</small></div></div>`) : html`<p class="empty">No messages yet.</p>`}</div>
    <form class="row vp-send" data-form="vp-msg" data-partner="${partnerId ?? ''}"><input id="vp-body" placeholder="${mine === 'vendor' ? 'Message, or ask: pending orders' : 'Reply to the vendor'}" style="flex:1;min-width:0" aria-label="Message" />
      <label class="sm" style="cursor:pointer" title="Add a picture"><input id="vp-pic" type="file" accept="image/*" hidden /><span class="link">+ picture</span></label><button class="primary" type="submit">Send</button></form>`;
}
export async function chatView(): Promise<Raw> {
  const { v, ok } = await me(); if (!v || !ok) return denied('Messages', 'Talk to Kalyani.', 'This sign-in is not a vendor.');
  const msgs = await read((db) => vp.thread(db, uid())) as Row[];
  return html`${head('Messages', 'Your conversation with Kalyani\'s buyers and quality team. The assistant answers simple questions about your orders, prices and parcels straight away.')}
    <section class="card"><div class="row">${['pending orders', 'my prices', 'my samples'].map((q) => html`<button class="sm" data-act="vp-ask" data-id="${q}">${q}</button>`)}</div>${threadView(msgs, 'vendor')}</section>${viewer()}`;
}

// ───────────────────────── company side: the vendor inbox ─────────────────────────
/** Open the conversation with one vendor (from the vendor list). */
export function openInbox(partnerId: string) { st.inboxVendor = partnerId; st.inboxTab = 'messages'; S.view = 'vinbox'; location.hash = '#vinbox'; void R.render(); }
export async function inboxView(): Promise<Raw> {
  const d = await read(async (db) => {
    const ib = await vp.inbox(db, uid()); if (!ib) return null;
    if (!st.inboxVendor) st.inboxVendor = (ib.vendors.find((x) => x.unread) ?? ib.vendors.find((x) => x.has_app) ?? ib.vendors[0])?.id ?? '';
    const sel = ib.vendors.find((x) => x.id === st.inboxVendor);
    const msgs = sel && st.inboxTab === 'messages' ? await vp.thread(db, uid(), sel.id) : [];
    const parcels = sel && st.inboxTab === 'parcels' ? await vp.listParcels(db, uid(), sel.id) : [];
    const orders = sel && st.inboxTab === 'updates' ? await vp.vendorOrders(db, uid(), sel.id) : [];
    return { ...ib, sel, msgs, parcels, orders };
  });
  if (!d) return denied('Vendor inbox', 'Messages, order updates and parcels from vendors.', 'Your role does not answer vendors.');
  const unseen = d.updates.filter((u: Row) => !u.seen_at).length;
  const tab = (id: typeof st.inboxTab, label: string) => html`<button class="${st.inboxTab === id ? 'on' : ''}" data-act="vi-tab" data-id="${id}">${label}</button>`;
  const body = !d.sel ? html`<p class="empty">Pick a vendor.</p>` : st.inboxTab === 'messages' ? threadView(d.msgs as Row[], 'company', d.sel.id)
    : st.inboxTab === 'parcels' ? ((d.parcels as Row[]).length ? html`<div class="scroll"><table class="mini"><thead><tr><th>No.</th><th>What</th><th>Courier</th><th>State</th><th></th></tr></thead><tbody>${(d.parcels as Row[]).map((p) => html`<tr>
        <td class="mono">${p.number}</td><td>${vp.PURPOSES[p.purpose]}<br><small>${p.description}${p.colour ? ' · ' + p.colour : ''}${p.po_number ? ' · ' + p.po_number : ''}</small>${p.has_photo ? html` <button class="sm ghost" data-act="vp-photo" data-id="${p.id}">Photo</button>` : ''}</td>
        <td>${p.courier}${p.tracking_no ? html`<br><small class="mono">${p.tracking_no}</small>` : ''}<br><small>sent ${p.sent_on}</small></td><td>${chipOf(PCL_STATE, p.status)}${p.response ? html`<br><small>${p.response}</small>` : ''}</td>
        <td>${p.status === 'sent' ? html`<button class="sm" data-act="vi-recv" data-id="${p.id}">Received</button>` : ''}${['sent', 'received'].includes(p.status) ? html`<form class="row" data-form="vi-decide" data-id="${p.id}"><input id="vi-c-${p.id}" placeholder="Comment for the vendor" /><select id="vi-d-${p.id}"><option value="approved">Approve</option><option value="resubmit">Send another</option><option value="rejected">Reject</option></select><button class="sm primary" type="submit">Answer</button></form>` : ''}</td></tr>`)}</tbody></table></div>` : html`<p class="empty">No parcels from this vendor.</p>`)
    : html`${(d.orders as Row[]).length ? (d.orders as Row[]).map((o) => html`<div class="card"><b class="mono">${o.number}</b> ${chipOf(PO_STATE, o.status)} <small>${(o.lines as Row[]).map((l) => `${l.code}: need ${l.due_date ?? '–'}, promised ${l.promised_date ?? '–'}`).join(' · ')}</small>
        ${(o.updates as Row[]).length ? html`<ul class="timeline">${(o.updates as Row[]).map((u) => html`<li><b>${u.kind}</b>${u.note ? ': ' + u.note : ''} <small>${when(u.at)}</small></li>`)}</ul>` : html`<p class="sub">No updates yet.</p>`}</div>`) : html`<p class="empty">No released orders to this vendor.</p>`}`;
  return html`${head('Vendor inbox', 'What vendors send through the vendor app: messages (with pictures), order acceptances and delivery dates, and parcels of lab dips and samples to answer.', unseen ? html`<button data-act="vi-seen">Mark ${unseen} order update${unseen === 1 ? '' : 's'} as seen</button>` : undefined)}
    <section class="card"><h2>Latest order updates</h2>${d.updates.length ? html`<div class="scroll"><table class="mini"><tbody>${d.updates.slice(0, 8).map((u: Row) => html`<tr class="${u.seen_at ? '' : 'on'}"><td class="mono">${u.number}</td><td>${u.vendor}</td><td><b>${u.kind}</b>${u.note ? ': ' + u.note : ''}${(u.dates as Row[]).length ? html` <small>(${(u.dates as Row[]).map((x) => `line ${x.line} → ${x.to}`).join(', ')})</small>` : ''}</td><td><small>${when(u.at)}</small></td></tr>`)}</tbody></table></div>` : html`<p class="empty">No updates yet.</p>`}</section>
    <section class="split"><div class="card"><h2>Vendors</h2><table class="mini"><tbody>${d.vendors.map((x: Row) => html`<tr class="pick ${x.id === st.inboxVendor ? 'on' : ''}" data-act="vi-pick" data-id="${x.id}" tabindex="0"><td><b>${x.name}</b><br><small>${x.has_app ? 'uses the vendor app' : 'no app sign-in'}</small></td>
      <td class="r">${x.unread ? html`<span class="chip warn">${x.unread} new</span>` : ''}${x.parcels ? html` <span class="chip info">${x.parcels} parcel${x.parcels === 1 ? '' : 's'}</span>` : ''}</td></tr>`)}</tbody></table></div>
      <div class="card">${d.sel ? html`<h2>${d.sel.name}</h2><div class="tabs">${tab('messages', 'Messages')}${tab('updates', 'Orders')}${tab('parcels', 'Parcels')}</div>${body}` : body}</div></section>${viewer()}`;
}

// ───────────────────────── events ─────────────────────────
const scrollThread = () => requestAnimationFrame(() => { const t = document.getElementById('vp-thread'); if (t) t.scrollTop = t.scrollHeight; });
export async function onChange(t: HTMLElement): Promise<boolean> {
  if (t.id === 'vp-purpose') { st.purpose = (t as HTMLSelectElement).value; await R.render(); return true; }
  return false;
}
/** A sample's picture, shown big (used from the vendor profile too). */
export async function showSamplePhoto(id: string) { const p = await read((db) => vp.parcelPhoto(db, uid(), id)); show(p.mime, p.data, 'Sample'); await R.render(); }
export const sampleViewer = () => viewer();
export async function onClick(t: HTMLElement): Promise<boolean> {
  const b = t.closest('[data-act]') as HTMLElement | null; if (!b) return false;
  const a = b.dataset.act!, id = b.dataset.id ?? '';
  switch (a) {
    case 'vp-open': st.open = st.open === id ? '' : id; await R.render(); return true;
    case 'vp-price': st.priceFor = id; await R.render(); return true;
    case 'vp-photo': { const p = await read((db) => vp.parcelPhoto(db, uid(), id)); show(p.mime, p.data, 'Parcel photo'); await R.render(); return true; }
    case 'vp-img': { const p = await read((db) => vp.messageImage(db, uid(), id)); show(p.mime, p.data, 'Picture'); await R.render(); return true; }
    case 'vp-close': if (st.viewer) URL.revokeObjectURL(st.viewer.url); st.viewer = null; await R.render(); return true;
    case 'vp-ask': await act('Sent', (c) => vp.postMessage(c, { body: id })); scrollThread(); return true;
    case 'vi-pick': st.inboxVendor = id; await R.render(); scrollThread(); return true;
    case 'vi-tab': st.inboxTab = id as typeof st.inboxTab; await R.render(); scrollThread(); return true;
    case 'vi-recv': await act('Marked received', (c) => vp.receiveParcel(c, { parcelId: id })); return true;
    case 'vi-seen': await act('Order updates marked as seen', (c) => vp.markUpdatesSeen(c)); return true;
  }
  return false;
}
export async function onSubmit(form: string, f?: HTMLElement): Promise<boolean> {
  switch (form) {
    case 'vp-order': {
      const id = f!.dataset.id!; const dates = [...document.querySelectorAll('input[data-vpdate]')].map((e) => ({ lineId: (e as HTMLInputElement).dataset.vpdate!, date: (e as HTMLInputElement).value })).filter((x) => x.date);
      const note = val(`vp-note-${id}`) || undefined;
      const r = f!.dataset.status === 'released' ? await act('Order accepted', (c) => vp.acceptPO(c, { poId: id, dates, note }))
        : await act('Update sent to the buyer', (c) => vp.postOrderUpdate(c, { poId: id, dates, note, dispatched: (document.getElementById(`vp-disp-${id}`) as HTMLInputElement | null)?.checked }));
      if (r) { st.open = ''; await R.render(); } return true;
    }
    case 'vp-price': {
      const [itemId, kind, process] = f!.dataset.id!.split('|');
      let quote; try { quote = await picture('vp-quote'); } catch { return true; }
      const r = await act('Price change sent for approval', (c) => vp.requestPrice(c, { itemId, kind: kind as 'purchase' | 'job', process: process || undefined, rate: val('vp-rate'), effectiveFrom: val('vp-from'), reason: val('vp-why'), quote }));
      if (r) { st.priceFor = ''; await R.render(); } return true;
    }
    case 'vp-parcel': {
      let photo; try { photo = await picture('vp-photo'); } catch { return true; }
      const r = await act('Parcel details sent', (c) => vp.sendParcel(c, { purpose: val('vp-purpose'), courier: val('vp-courier'), trackingNo: val('vp-awb') || undefined, sentOn: val('vp-sent'), description: val('vp-desc'), poId: val('vp-po') || null, itemId: val('vp-item') || null, colour: val('vp-colour') || undefined, photo,
        ...(st.purpose === 'material_sample' ? { sampleName: val('vp-sname'), sampleType: val('vp-stype'), price: val('vp-sprice'), priceUnit: val('vp-sunit') } : {}) }));
      if (r) { st.open = ''; toast(`${r.number}: we will tell you when it arrives`); await R.render(); } return true;
    }
    case 'vp-msg': {
      let image; try { image = await picture('vp-pic'); } catch { return true; }
      const body = val('vp-body'); if (!body && !image) return true;
      const pid = f!.dataset.partner || undefined;
      await act(pid ? 'Reply sent' : 'Sent', (c) => vp.postMessage(c, { partnerId: pid, body, image })); scrollThread(); return true;
    }
    case 'vi-decide': {
      const id = f!.dataset.id!;
      await act('Answer sent to the vendor', (c) => vp.decideParcel(c, { parcelId: id, decision: val(`vi-d-${id}`) as 'approved' | 'rejected' | 'resubmit', comment: val(`vi-c-${id}`) || undefined })); return true;
    }
  }
  return false;
}
void K; void S; void raw; void esc;
