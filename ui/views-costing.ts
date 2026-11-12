// Masters → Costing: an article's full BOM priced from vendor rates, direct and indirect expenses, and margins down to the consumer.
import { html, raw, money, qty, when, type Raw } from './lib.js';
import { uid, read, act, head, denied, R, opts } from './ctx.js';
import * as cs from '../src/domain/costing.js';

type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const st = { brand: '', cat: '', styleId: '', colour: '', bomId: '', draft: null as null | cs.Sheet, draftFor: '', priceOpen: '', base: null as null | cs.Sheet };
const STAGE: Record<string, string> = { CUTTING: 'Fabric BOM', STITCHING: 'Accessories BOM', PACKING: 'Packing BOM' };
const rs = (n: number | null | undefined) => (n == null ? '–' : money(String(n)));
const SUGGEST = { direct: ['Cutting labour', 'Stitching labour', 'Finishing and packing labour'], indirect: ['Factory overheads', 'Admin and selling', 'Finance cost'] };

export async function costingView(): Promise<Raw> {
  const arts = await read((db) => cs.costingArticles(db, uid()));
  if (!arts) return denied('Costing', 'What an article costs and sells for.', 'Your role cannot see costing.');
  const brands = [...new Map((arts as Row[]).filter((a) => a.brand_id).map((a) => [a.brand_id, a.brand])).entries()];
  const cats = [...new Map((arts as Row[]).filter((a) => a.category_id && (!st.brand || a.brand_id === st.brand)).map((a) => [a.category_id, a.category])).entries()];
  const list = (arts as Row[]).filter((a) => (!st.brand || a.brand_id === st.brand) && (!st.cat || a.category_id === st.cat));
  if (!list.some((a) => a.id === st.styleId)) { st.styleId = (list.find((a) => a.active_version) ?? list[0])?.id ?? ''; st.colour = ''; st.bomId = ''; }
  const filters = html`<section class="card"><div class="row bm-filters"><label class="inline">Brand <select id="cs-brand">${opts(brands.map(([id, n]) => ({ id, label: n })), st.brand, 'All brands')}</select></label>
    <label class="inline">Category <select id="cs-cat">${opts(cats.map(([id, n]) => ({ id, label: n })), st.cat, 'All categories')}</select></label>
    <label class="inline" style="flex:1;min-width:220px">Article <select id="cs-art" style="flex:1">${list.length ? opts(list.map((a) => ({ id: a.id, label: `${a.code} · ${a.name}${a.active_version ? '' : ' (no BOM yet)'}` })), st.styleId) : html`<option value="">No article matches</option>`}</select></label>COLOURS</div></section>`;
  if (!st.styleId) return html`${head('Costing', 'Pick an article.')}${filters}`;
  if (st.draftFor !== st.styleId) { st.draft = null; st.draftFor = st.styleId; }
  const d = await read((db) => cs.getCosting(db, uid(), { styleId: st.styleId, colour: st.colour || undefined, bomId: st.bomId || undefined, draft: st.draft }))!;
  if (!d) return denied('Costing', '', 'Your role cannot see costing.');
  st.base = d.sheet;
  const filtersFull = raw(filters.s.replace('COLOURS', html`<label class="inline">Colour <select id="cs-col">${opts(d.colours.map((c: Row) => ({ id: c.code, label: c.name })), d.colour, 'All colours')}</select></label>`.s));
  const c = d.calc; const sh = d.sheet; const edit = d.manage;
  const pick = html`<div class="row"><div class="cost-top"><span>Average MRP <small>(all colours)</small></span><b>${rs(d.avg_mrp)}</b></div><div class="cost-top"><span>WSP</span><b>${rs(d.avg_wsp)}</b></div>
    <div class="cost-top"><span>Averaged over</span><b>${d.n_skus} SKU${d.n_skus === 1 ? '' : 's'}</b><small>${d.colour ? (d.colours.find((c: Row) => c.code === d.colour)?.name ?? d.colour) : 'all colours'} · sizes ${d.sizes.join(', ')}</small></div>
    ${d.boms.length > 1 ? html`<label class="inline">BOM <select id="cs-bom">${opts(d.boms.map((b: Row) => ({ id: b.id, label: `v${b.version} · ${b.status === 'active' ? 'in use' : b.status === 'submitted' ? 'waiting for approval' : b.status}` })), d.bom?.id ?? '')}</select></label>` : ''}
    </div>`;
  // ── complete BOM ──
  const bomCard = html`<section class="card"><h2>${d.style.code} · ${d.style.name} <small class="muted">${d.style.brand ?? ''}${d.style.category ? ' · ' + d.style.category : ''}</small></h2>${pick}
    ${!d.bom ? html`<p class="empty">This article has no BOM yet. Make one in Products → BOM &amp; packs.</p>` : html`
    <div class="scroll"><table class="mini cost-bom"><thead><tr><th>Material</th><th class="r">Per piece</th><th class="r">Waste %</th><th class="r">With waste</th><th class="r">Rate</th><th class="r">Cost</th></tr></thead>
    <tbody>${(['CUTTING', 'STITCHING', 'PACKING'] as const).map((stg) => { const ls = (d.lines as Row[]).filter((l) => l.stage === stg); if (!ls.length) return '';
      const sub = ls.reduce((a, l) => a + (l.cost ?? 0), 0);
      return html`<tr class="sub-row"><td colspan="5"><b>${STAGE[stg]}</b></td><td class="r"><b>${rs(Math.round(sub * 100) / 100)}</b></td></tr>${ls.map((l) => { const key = l.buy_item as string; const open = st.priceOpen === key || st.priceOpen === 'job:' + key;
        const priceBtn = (k: string, rate: number | null, label: string) => html`<button class="link price-btn" data-act="cs-price" data-id="${k}" title="See every vendor's price">${rate != null ? money(String(rate)) : html`<span class="warn-t">no price</span>`}${label ? html`<br><small>${label}</small>` : ''}</button>`;
        const optTable = (k: string, list: Row[], cur: string | null, what: string) => html`<div class="price-list"><b>${what}</b>${list.length ? html`<table class="mini"><thead><tr><th></th><th>Vendor</th><th class="r">Rate</th><th>From</th><th class="r">Bought, last 12 months</th><th>Note</th></tr></thead><tbody>${list.map((o, n) => html`<tr>
            <td><input type="radio" name="cs-pick-${k}" data-cspick="${k}" value="${o.id}" ${o.id === cur ? raw('checked') : ''} ${edit ? '' : raw('disabled')} /></td><td>${o.vendor}${n === 0 ? html` <span class="chip ok">cheapest</span>` : ''}</td><td class="r">${money(String(o.rate))} / ${o.unit}</td><td>${o.from_date}</td>
            <td class="r">${o.bought_qty ? html`<b>${qty(String(o.bought_qty))} ${o.stock_unit}</b><br><small>received ${qty(String(o.received_qty))}</small>` : html`<small class="muted">${k.startsWith('job:') ? '–' : 'none'}</small>`}</td>
            <td><small>${[o.process, Number(o.min_qty) ? `from ${o.min_qty}` : '', o.from_base ? 'rate of the base material' : '', o.quote_ref ? 'quote ' + o.quote_ref : ''].filter(Boolean).join(' · ')}</small></td></tr>`)}</tbody></table>` : html`<p class="empty">No vendor has an approved price for this yet. Add one in Masters → Vendor rates.</p>`}</div>`;
        return html`<tr>
        <td><span class="mono">${l.code}</span> ${l.name}${l.vendor ? html`<br><small class="muted">${l.job ? 'input from' : 'from'} ${l.vendor}</small>` : ''}${l.used_by < l.of_skus ? html`<br><small class="muted">used in ${l.used_by} of ${l.of_skus} SKUs</small>` : ''}${l.job ? html`<br><small class="warn-t">sub-contract${l.job.process ? ' · ' + l.job.process : ''}: send ${qty(String(l.job.input_qty))} ${l.job.input_code} (${l.job.loss}% loss) + job charge </small>${priceBtn('job:' + key, l.job.job_rate, '')}${l.job.job_vendor ? html` <small class="muted">${l.job.job_vendor}</small>` : ''}` : ''}</td>
        <td class="r">${qty(String(l.net))} ${l.unit}</td>
        <td class="r">${edit ? html`<input class="num" data-csw="${l.item_id}" data-bomw="${l.bom_waste}" value="${l.waste}" inputmode="decimal" aria-label="Waste % ${l.code}" />${l.waste_changed ? html`<br><small class="muted">BOM ${l.bom_waste}</small>` : ''}` : l.waste}</td><td class="r">${qty(String(l.gross))}</td>
        <td class="r">${priceBtn(key, l.rate, l.job ? 'input' : '')}</td><td class="r">${rs(l.cost)}</td></tr>
        ${open ? html`<tr class="sub-row"><td colspan="6">${st.priceOpen === key ? optTable(key, l.options, l.rate_id, `Prices for ${l.job ? l.job.input_code + ' (input)' : l.code}`) : optTable('job:' + key, l.job?.job_options ?? [], l.job?.job_rate_id ?? null, `Job-work charges${l.job?.process ? ' for ' + l.job.process : ''}`)}${edit ? html`<p class="sub">Pick the price to use in this costing; save to keep it.</p>` : ''}</td></tr>` : ''}`; })}`; })}</tbody>
    <tfoot><tr><td colspan="5"><b>Material cost per piece</b>${d.unpriced ? html` <small class="warn-t">(${d.unpriced} without a price, counted as 0)</small>` : ''}</td><td class="r"><b>${rs(c.material)}</b></td></tr></tfoot></table></div>
    <p class="sub">Quantities are the average over every size${d.colour ? ' of this colour' : ' and colour'}. Click a rate to see every vendor's price and pick the one to use; the cheapest approved rate in force is used otherwise. Waste % can be changed here for costing only; the BOM keeps its own. A sub-contracted line costs its input bought plus the job-work charge.</p>`}</section>`;
  // ── expenses ──
  const chargeRows = (kind: 'direct' | 'indirect', rows: Row[]) => html`${(sh[kind] as cs.Charge[]).map((x, n) => html`<tr>
      <td>${edit ? html`<input id="cs-${kind}-${n}-name" value="${x.name}" list="cs-sug-${kind}" placeholder="Expense" />` : x.name}</td>
      <td>${edit ? html`<select id="cs-${kind}-${n}-kind" data-cs="1"><option value="amount" ${x.kind === 'amount' ? raw('selected') : ''}>₹ per piece</option><option value="pct" ${x.kind === 'pct' ? raw('selected') : ''}>% of ${kind === 'direct' ? 'material' : 'prime cost'}</option></select>` : x.kind === 'pct' ? `% of ${kind === 'direct' ? 'material' : 'prime cost'}` : '₹ per piece'}</td>
      <td class="r">${edit ? html`<input class="num" id="cs-${kind}-${n}-value" data-cs="1" value="${x.value}" inputmode="decimal" />` : x.value}</td><td class="r">${rs(rows[n]?.amount)}</td>
      <td>${edit ? html`<button class="ghost sm" data-act="cs-del" data-id="${kind}:${n}" aria-label="Remove">✕</button>` : ''}</td></tr>`)}
    ${edit ? html`<tr><td colspan="5"><button class="sm" data-act="cs-add" data-id="${kind}">+ Add ${kind} expense</button><datalist id="cs-sug-${kind}">${SUGGEST[kind].map((x) => html`<option value="${x}"></option>`)}</datalist></td></tr>` : ''}`;
  const margin = (k: 'distributor' | 'retailer', m: cs.Margin, base: string) => edit ? html`<span class="row" style="gap:6px;justify-content:flex-end"><input class="num" id="cs-${k}-value" data-cs="1" value="${m.value}" inputmode="decimal" /><select id="cs-${k}-kind" data-cs="1"><option value="pct" ${m.kind === 'pct' ? raw('selected') : ''}>% of ${base}</option><option value="amount" ${m.kind === 'amount' ? raw('selected') : ''}>₹ per piece</option></select></span>` : html`${m.value}${m.kind === 'pct' ? ` % of ${base}` : ' ₹'}`;
  const pct = (a: number | null, b: number | null) => (a != null && b ? html` <small class="muted">(${((a / b) * 100).toFixed(1)}%)</small>` : '');
  const sheet = html`<section class="card"><h2>Costing sheet</h2>
    <div class="scroll"><table class="mini cost-sheet"><thead><tr><th>Item</th><th>How</th><th class="r">Value</th><th class="r">₹ per piece</th><th></th></tr></thead><tbody>
      <tr class="tot"><td colspan="3"><b>Material cost</b> <small>(from the BOM above)</small></td><td class="r"><b>${rs(c.material)}</b></td><td></td></tr>
      <tr class="sub-row"><td colspan="5"><b>Direct expenses</b> <small>labour and other costs of making this piece</small></td></tr>${chargeRows('direct', c.direct)}
      <tr class="tot"><td colspan="3"><b>Prime cost</b> = material + direct</td><td class="r"><b>${rs(c.prime)}</b></td><td></td></tr>
      <tr class="sub-row"><td colspan="5"><b>Indirect expenses</b> <small>overheads shared by every piece</small></td></tr>${chargeRows('indirect', c.indirect)}
      <tr class="tot big"><td colspan="3"><b>Total cost</b> = prime + indirect</td><td class="r"><b>${rs(c.total)}</b></td><td></td></tr>
      <tr class="sub-row"><td colspan="5"><b>Selling</b></td></tr>
      <tr><td colspan="3">WSP, our price to the distributor <small>(Masters → Finished goods)</small></td><td class="r"><b>${rs(c.wsp)}</b></td><td></td></tr>
      <tr><td colspan="3">Our margin = WSP − total cost</td><td class="r ${c.our_margin != null && c.our_margin < 0 ? 'bad-t' : 'ok-t'}"><b>${rs(c.our_margin)}</b>${c.our_margin_pct != null ? html` <small>(${c.our_margin_pct}% of WSP)</small>` : ''}</td><td></td></tr>
      <tr><td>Distributor margin</td><td colspan="2" class="r">${margin('distributor', sh.distributor, 'WSP')}</td><td class="r">${rs(c.distributor)}${pct(c.distributor, c.wsp)}</td><td></td></tr>
      <tr><td colspan="3">Distributor's price to the retailer</td><td class="r"><b>${rs(c.distributor_price)}</b></td><td></td></tr>
      <tr><td>Retailer margin</td><td colspan="2" class="r">${margin('retailer', sh.retailer, "distributor's price")}</td><td class="r">${rs(c.retailer)}${pct(c.retailer, c.distributor_price)}</td><td></td></tr>
      <tr><td colspan="3">Retailer's price before GST</td><td class="r">${rs(c.retail_price)}</td><td></td></tr>
      <tr class="tot big"><td colspan="3"><b>Consumer price</b> with GST ${c.gst}%</td><td class="r"><b>${rs(c.consumer_price)}</b></td><td></td></tr>
      <tr><td colspan="3">MRP <small>(Masters → Finished goods)</small> ${c.mrp_gap != null ? html`· ${c.mrp_gap >= 0 ? html`<span class="ok-t">${rs(c.mrp_gap)} below MRP</span>` : html`<span class="bad-t">${rs(-c.mrp_gap)} above MRP</span>`}` : ''}</td><td class="r">${rs(c.mrp)}</td><td></td></tr>
    </tbody></table></div>
    ${!c.wsp ? html`<p class="note warn-t">This article has no WSP yet; set it in Masters → Finished goods to see margins.</p>` : ''}
    ${edit ? html`<label>Notes<input id="cs-notes" value="${sh.notes ?? ''}" placeholder="Assumptions, e.g. labour at 8 pieces an hour" /></label>
      <div class="row"><button class="primary" data-act="cs-save">Save costing</button>${st.draft ? html`<button class="ghost" data-act="cs-reset">Undo changes</button><span class="note">Not saved yet</span>` : ''}${d.updated ? html`<small class="muted">Last saved ${when(d.updated.at)}</small>` : ''}</div>` : sh.notes ? html`<p class="sub">${sh.notes}</p>` : ''}</section>`;
  return html`${head('Costing', 'The full BOM priced from vendor rates, then direct and indirect expenses, our margin on the WSP, and the distributor’s and retailer’s margins up to the consumer price. Each expense or margin is a % or an amount per piece.')}
    ${filtersFull}${bomCard}${sheet}`;
}

/** Read the sheet back from the page. */
function readSheet(): cs.Sheet {
  const g = (id: string) => (document.getElementById(id) as HTMLInputElement | null)?.value ?? '';
  const rows = (kind: 'direct' | 'indirect') => { const out: cs.Charge[] = []; for (let n = 0; document.getElementById(`cs-${kind}-${n}-name`); n++) out.push({ name: g(`cs-${kind}-${n}-name`), kind: g(`cs-${kind}-${n}-kind`) as 'pct' | 'amount', value: Number(g(`cs-${kind}-${n}-value`) || 0) }); return out; };
  const waste: Record<string, number> = { ...(st.draft?.waste ?? st.base?.waste ?? {}) };
  document.querySelectorAll<HTMLInputElement>('input[data-csw]').forEach((x) => { const v = x.value.trim(); if (v === '' || Number(v) === Number(x.dataset.bomw)) delete waste[x.dataset.csw!]; else waste[x.dataset.csw!] = Number(v); });
  return { choices: { ...(st.draft?.choices ?? st.base?.choices ?? {}) }, waste, direct: rows('direct'), indirect: rows('indirect'), distributor: { kind: g('cs-distributor-kind') as 'pct', value: Number(g('cs-distributor-value') || 0) }, retailer: { kind: g('cs-retailer-kind') as 'pct', value: Number(g('cs-retailer-value') || 0) }, notes: g('cs-notes') };
}
const current = async () => st.draft ?? (await read((db) => cs.getCosting(db, uid(), { styleId: st.styleId })))!.sheet;
export async function onClick(t: HTMLElement): Promise<boolean> {
  const b = t.closest('[data-act^="cs-"]') as HTMLElement | null; if (!b) return false;
  const id = b.dataset.id ?? '';
  switch (b.dataset.act) {
    case 'cs-price': st.priceOpen = st.priceOpen === id ? '' : id; await R.render(); return true;
    case 'cs-wreset': { const s = readSheet(); delete s.waste![id]; st.draft = s; await R.render(); return true; }
    case 'cs-add': { const s = document.getElementById('cs-notes') ? readSheet() : await current(); const k = id as 'direct' | 'indirect'; const used = new Set(s[k].map((x) => x.name)); s[k].push({ name: SUGGEST[k].find((x) => !used.has(x)) ?? '', kind: k === 'direct' ? 'amount' : 'pct', value: 0 }); st.draft = s; await R.render(); return true; }
    case 'cs-del': { const s = readSheet(); const [k, n] = id.split(':'); (s[k as 'direct'] as cs.Charge[]).splice(Number(n), 1); st.draft = s; await R.render(); return true; }
    case 'cs-reset': st.draft = null; await R.render(); return true;
    case 'cs-save': {
      const s = readSheet(); const v = await read(async (db) => (await db.query('SELECT version FROM article_costing WHERE style_id=$1', [st.styleId])).rows[0]?.version ?? 0);
      const r = await act('Costing saved', (c) => cs.saveCosting(c, { styleId: st.styleId, expectedVersion: v, ...s })); if (r) { st.draft = null; await R.render(); } return true;
    }
  }
  return false;
}
export async function onChange(t: HTMLInputElement): Promise<boolean> {
  if (t.id === 'cs-brand') { st.brand = t.value; st.cat = ''; await R.render(); return true; }
  if (t.id === 'cs-cat') { st.cat = t.value; await R.render(); return true; }
  if (t.id === 'cs-art') { st.styleId = t.value; st.colour = ''; st.bomId = ''; st.priceOpen = ''; await R.render(); return true; }
  if (t.id === 'cs-col') { if (st.draft) st.draft = readSheet(); st.colour = t.value; await R.render(); return true; }
  if (t.dataset.cspick) { const s = readSheet(); s.choices![t.dataset.cspick] = t.value; st.draft = s; await R.render(); return true; }
  if (t.dataset.csw) { st.draft = readSheet(); await R.render(); return true; }
  if (t.id === 'cs-bom') { st.bomId = t.value; await R.render(); return true; }
  if (t.dataset.cs || t.id.startsWith('cs-direct-') || t.id.startsWith('cs-indirect-')) { st.draft = readSheet(); await R.render(); return true; }
  return false;
}
