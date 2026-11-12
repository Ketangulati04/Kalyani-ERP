import { html, raw, qty, chip, dateOnly, when, type Raw } from './lib.js';
import { uid, read, val, act, head, denied, R, opts, toast } from './ctx.js';
import * as bom from '../src/domain/bom.js';
import * as fa from '../src/domain/fabric-avg.js';
import { can } from '../src/core/permissions.js';

const ANY = { anySite: true } as const;
type Ln = { stage: string; job: boolean; jobProcess: string; jobInput: string; jobLoss: string; jobPartner: string; section: string; itemId: string; qty: string; wastage: string; sizes: string[] | null; colours: string[] | null; cups: string[] | null; qbs: Record<string, string>; note: string; open: boolean };
type Pk = { skus: { skuId: string; qty: string }[]; mats: { itemId: string; qty: string }[] };
const st = {
  tab: 'bom' as 'bom' | 'packs' | 'plan', // articles, their SKUs and barcodes are on the Finished goods screen
  styleId: '', bomId: '', skuPrev: '', fBrand: '', fCat: '', fCol: '', btab: 'CUTTING' as 'CUTTING' | 'STITCHING' | 'PACKING' | 'versions',
  ed: null as null | { bomId: string; rev: number; lines: Ln[]; notes: string },
  pk: { skus: [], mats: [] } as Pk, pkCode: '', pkName: '', pkNotes: '',
  newStyle: false, editStyle: false, pickCells: new Set<string>(),
  plan: {} as Record<string, string>, planRes: null as null | Awaited<ReturnType<typeof bom.requirements>>,
  draft: {} as Record<string, string>,
  testRow: -1, testRes: null as null | ReturnType<typeof fa.testAverage>, liveOpen: '',
};
const rs = (n: number | null) => (n == null ? '–' : '₹' + n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
const SECTION_LABEL: Record<string, string> = { FABRIC: 'Fabric', TRIM: 'Trims', CUP: 'Cups', PACKING: 'Packing', PROCESS: 'Process', WIP: 'Work in progress' };
const BOM_TONE: Record<string, string> = { draft: 'neutral', submitted: 'warn', active: 'ok', superseded: 'neutral' };
const bChip = (s: string) => html`<span class="chip ${BOM_TONE[s] ?? 'neutral'}">${s === 'submitted' ? 'waiting for approval' : s === 'active' ? 'in use' : s}</span>`;
const parseSizes = (s: string) => s.split(/[,\n]/).map((x) => x.trim()).filter(Boolean);
/** "BLK:Black", "BLK=Black", "BLK - Black", or just "Navy blue" (the code is then made from the name). */
const parseColours = (s: string) => {
  const used = new Set<string>();
  return s.split(/[,\n]/).map((x) => x.trim()).filter(Boolean).map((x) => {
    let code: string; let name: string;
    const m = x.match(/^([^:=]+?)\s*[:=]\s*(.+)$/) ?? x.match(/^(\S+)\s+-\s+(.+)$/);
    if (m) { code = m[1].trim(); name = m[2].trim(); }
    else { name = x; code = x.replace(/[^A-Za-z0-9]/g, '').slice(0, 3); }
    code = code.toUpperCase().replace(/\s+/g, '-');
    let c = code, n = 2; while (used.has(c)) c = code + n++;
    used.add(c); return { code: c, name };
  });
};
const styleCode = (s: string) => s.trim().toUpperCase().replace(/[\s_]+/g, '-');

// ───────────── reading the editor back from the page ─────────────
function syncLines() {
  const ed = st.ed; if (!ed || !document.getElementById('bl-notes')) return;
  ed.notes = val('bl-notes');
  ed.lines.forEach((l, i) => {
    const g = (k: string) => document.getElementById(`bl-${i}-${k}`) as HTMLInputElement | null;
    if (!g('qty')) return;
    l.section = g('sec')?.value ?? l.section; l.itemId = g('item')?.value ?? l.itemId;
    if (g('job')) l.job = g('job')!.checked; if (g('jproc')) l.jobProcess = g('jproc')!.value.trim(); if (g('jin')) l.jobInput = g('jin')!.value; if (g('jloss')) l.jobLoss = g('jloss')!.value.trim(); if (g('jven')) l.jobPartner = g('jven')!.value; l.qty = g('qty')!.value.trim(); l.wastage = g('waste')?.value.trim() ?? l.wastage; l.note = g('note')?.value.trim() ?? l.note;
    const boxes = (kind: string) => [...document.querySelectorAll(`input[data-bl="${i}-${kind}"]`)] as HTMLInputElement[];
    const sz = boxes('sz'); if (sz.length) { const on = sz.filter((b) => b.checked).map((b) => b.value); l.sizes = on.length === sz.length ? null : on; }
    const co = boxes('co'); if (co.length) { const on = co.filter((b) => b.checked).map((b) => b.value); l.colours = on.length === co.length ? null : on; }
    const cu = boxes('cu'); if (cu.length) { const on = cu.filter((b) => b.checked).map((b) => b.value); l.cups = on.length === cu.length ? null : on; }
    const q: Record<string, string> = {}; document.querySelectorAll(`input[data-bq="${i}"]`).forEach((e) => { const x = e as HTMLInputElement; if (x.value.trim()) q[x.dataset.size!] = x.value.trim(); });
    if (document.querySelector(`input[data-bq="${i}"]`)) l.qbs = q;
  });
  // fabric parts: a renamed part renames all its rows; the part's job work (set on its first row) applies to every row
  document.querySelectorAll('input[data-part]').forEach((e) => { const x = e as HTMLInputElement; const from = x.dataset.part!, to = x.value.trim() || from; if (to !== from) ed.lines.forEach((l) => { if (l.stage === 'CUTTING' && (l.note || 'Body') === from) l.note = to; }); });
  const first = new Map<string, Ln>();
  for (const l of ed.lines) if (l.stage === 'CUTTING') { const k = l.note || 'Body'; const f = first.get(k); if (!f) first.set(k, l); else Object.assign(l, { job: f.job, jobProcess: f.jobProcess, jobInput: f.jobInput, jobLoss: f.jobLoss, jobPartner: f.jobPartner }); }
}
function syncPack() {
  if (!document.getElementById('pk-code')) return;
  st.pkCode = val('pk-code'); st.pkName = val('pk-name'); st.pkNotes = val('pk-notes');
  st.pk.skus.forEach((s, i) => { s.skuId = val(`pk-s-${i}`) || s.skuId; s.qty = val(`pk-sq-${i}`) || s.qty; });
  st.pk.mats.forEach((m, i) => { m.itemId = val(`pk-m-${i}`) || m.itemId; m.qty = val(`pk-mq-${i}`) || m.qty; });
}
const readTest = () => { const sizes: Record<string, number> = {}; document.querySelectorAll('input[data-ft]').forEach((e) => { const x = e as HTMLInputElement; if (x.value.trim()) sizes[x.dataset.ft!] = Number(x.value); });
  return { widthCm: Number(val('ft-w')), gsm: Number(val('ft-g')), usedQty: Number(val('ft-u')), usedUnit: val('ft-uu') || 'M', efficiencyPct: Number(val('ft-e')), sizes }; };
const syncPlan = () => document.querySelectorAll('input[data-plan]').forEach((e) => { const x = e as HTMLInputElement; st.plan[x.dataset.plan!] = x.value.trim(); });

const toLn = (l: Record<string, unknown>): Ln => ({ stage: (l.stage as string) ?? 'STITCHING', job: !!l.job_work, jobProcess: (l.job_process as string) ?? '', jobInput: (l.job_input_item_id as string) ?? '', jobLoss: String(Number(l.job_loss_pct ?? 0)), jobPartner: (l.job_partner_id as string) ?? '', section: l.section as string, itemId: l.item_id as string, qty: String(l.qty_t ?? l.qty), wastage: String(Number(l.wastage_pct)), sizes: (l.sizes as string[] | null)?.length ? (l.sizes as string[]) : null, colours: (l.colours as string[] | null)?.length ? (l.colours as string[]) : null, cups: (l.cups as string[] | null)?.length ? (l.cups as string[]) : null, qbs: Object.fromEntries(Object.entries((l.qty_by_size ?? {}) as Record<string, unknown>).map(([k, v]) => [k, String(v)])), note: (l.note as string) ?? '', open: false });
const blank = (stage = 'CUTTING'): Ln => ({ stage, job: false, jobProcess: '', jobInput: '', jobLoss: '0', jobPartner: '', section: stage === 'CUTTING' ? 'FABRIC' : stage === 'PACKING' ? 'PACKING' : 'TRIM', itemId: '', qty: '', wastage: '0', sizes: null, colours: null, cups: null, qbs: {}, note: '', open: true });

/** The Fabric BOM is kept one line per colour and cup (and per fabric part, named in the note), so each gets its own average. */
function perColour(lines: Ln[], s: { colours: unknown; cups?: unknown }): Ln[] {
  const cols = (s.colours as { code: string }[]).map((c) => c.code); const cups = ((s.cups ?? []) as string[]);
  const out: Ln[] = [];
  for (const l of lines) {
    if (l.stage !== 'CUTTING') { out.push(l); continue; }
    const name = l.note || 'Body';
    for (const c of l.colours ?? cols) for (const cup of cups.length ? (l.cups ?? cups) : ['']) {
      if (out.some((x) => x.stage === 'CUTTING' && x.note === name && x.colours?.[0] === c && (x.cups?.[0] ?? '') === cup)) continue;
      out.push({ ...l, qbs: { ...l.qbs }, note: name, colours: [c], cups: cup ? [cup] : null, open: false });
    }
  }
  return out;
}
const fabricPart = (s: { colours: unknown; cups?: unknown }, name: string): Ln[] => perColour([{ ...blank('CUTTING'), note: name, open: false }], s);

// ───────────── the view ─────────────
export async function productsView(): Promise<Raw> {
  const d = await read(async (db) => {
    const styles = await bom.listStyles(db, uid()).catch(() => null);
    if (!styles) return null;
    if (!st.styleId && styles.length) st.styleId = styles[0].id;
    if (st.styleId && !styles.some((s) => s.id === st.styleId)) st.styleId = styles[0]?.id ?? '';
    const sel = st.styleId ? await bom.getStyle(db, uid(), st.styleId) : null;
    if (sel && !sel.boms.some((b) => b.id === st.bomId)) st.bomId = (sel.boms.find((b) => ['draft', 'submitted'].includes(b.status)) ?? sel.boms.find((b) => b.status === 'active') ?? sel.boms[0])?.id ?? '';
    const bm = st.bomId && sel ? await bom.getBom(db, uid(), st.bomId) : null;
    const items = (await db.query(`SELECT id, code, name, kind, stock_unit, attributes FROM item WHERE status='active' AND kind <> 'FG' ORDER BY code`)).rows as { id: string; code: string; name: string; kind: string; stock_unit: string; attributes: Record<string, unknown> }[];
    const allSkus = (await db.query(`SELECT k.id, k.code, k.size, k.colour_code, s.code AS style, i.status FROM sku k JOIN product_style s ON s.id=k.style_id JOIN item i ON i.id=k.item_id ORDER BY k.code`)).rows as { id: string; code: string; size: string; colour_code: string; style: string; status: string }[];
    const packs = await bom.listPacks(db, uid());
    const jobbers = (await db.query(`SELECT id, name FROM partner WHERE is_subcontractor AND status='active' ORDER BY name`)).rows as { id: string; name: string }[];
    const overview = bm ? await bom.bomOverview(db, uid(), bm.bom.id) : [];
    const prev = bm && st.skuPrev && sel?.skus.some((k) => k.id === st.skuPrev) ? await bom.skuBom(db, uid(), { bomId: bm.bom.id, skuId: st.skuPrev }) : null;
    const tests = sel ? await fa.latestTests(db, sel.style.id) : [];
    const live = sel ? Object.fromEntries(await fa.liveAverages(db, sel.style.id)) : {};
    return { styles, sel, bm, items, allSkus, packs, overview, prev, jobbers, tests, live, create: await can(db, uid(), 'bom.create', ANY), approve: await can(db, uid(), 'bom.approve', ANY) };
  });
  if (!d) return denied('Products and BOM', 'Styles, SKUs by size and colour, and what each piece is made of.', 'Your role cannot see products.');
  if (d.bm && ['draft'].includes(d.bm.bom.status) && d.create && (!st.ed || st.ed.bomId !== d.bm.bom.id)) st.ed = { bomId: d.bm.bom.id, rev: d.bm.bom.rev, lines: perColour(d.bm.lines.map(toLn), d.sel!.style), notes: d.bm.bom.notes ?? '' };
  if (!d.bm || d.bm.bom.status !== 'draft') st.ed = null;
  const tab = (id: typeof st.tab, label: string) => html`<button class="${st.tab === id ? 'on' : ''}" data-act="bm-tab" data-id="${id}">${label}</button>`;
  const tabs = html`<div class="tabs">${tab('bom', 'BOM builder')}${tab('packs', 'Packs (final box)')}${tab('plan', 'Requirements')}</div>`;
  const body = st.tab === 'bom' ? bomTab(d) : st.tab === 'packs' ? packsTab(d) : planTab(d);
  return html`${head('BOM and packs', 'What one piece of each article needs, version by version, and the final boxes. Articles, their colours, cups, sizes and SKUs are set up in Masters → Finished goods.')}${tabs}${body}`;
}
type D = NonNullable<Awaited<ReturnType<typeof loadType>>>;
declare function loadType(): Promise<{
  styles: Awaited<ReturnType<typeof bom.listStyles>>; sel: Awaited<ReturnType<typeof bom.getStyle>> | null; bm: Awaited<ReturnType<typeof bom.getBom>> | null;
  items: { id: string; code: string; name: string; kind: string; stock_unit: string; attributes: Record<string, unknown> }[]; tests: Awaited<ReturnType<typeof fa.latestTests>>; live: Record<string, NonNullable<ReturnType<Awaited<ReturnType<typeof fa.liveAverages>>['get']>>>; allSkus: { id: string; code: string; size: string; colour_code: string; style: string; status: string }[];
  packs: Awaited<ReturnType<typeof bom.listPacks>>; jobbers: { id: string; name: string }[]; overview: Awaited<ReturnType<typeof bom.bomOverview>>; prev: Awaited<ReturnType<typeof bom.skuBom>> | null; create: boolean; approve: boolean;
} | null>;

/** Brand and category narrow the article list; the article picks the BOM shown. */
const stylePicker = (d: D) => {
  const all = d.styles.filter((s) => !s.combo_of);
  const brands = [...new Map(all.filter((s) => s.brand_id).map((s) => [s.brand_id, s.brand])).entries()];
  const cats = [...new Map(all.filter((s) => s.category_id).map((s) => [s.category_id, s.category_name])).entries()];
  const list = all.filter((s) => (!st.fBrand || s.brand_id === st.fBrand) && (!st.fCat || s.category_id === st.fCat));
  return html`<div class="row bm-filters"><label class="inline">Brand <select id="bm-fbrand">${opts(brands.map(([id, n]) => ({ id, label: n })), st.fBrand, 'All brands')}</select></label>
    <label class="inline">Category <select id="bm-fcat">${opts(cats.map(([id, n]) => ({ id, label: n })), st.fCat, 'All categories')}</select></label>
    <label class="inline" style="flex:1;min-width:220px">Article <select id="bm-style" data-bm="style" style="flex:1">${list.length ? opts(list.map((s) => ({ id: s.id, label: `${s.code} · ${s.name}${s.active_version ? '' : ' (no BOM yet)'}` })), st.styleId) : html`<option value="">No article matches</option>`}</select></label>
    <small class="muted">${list.length} of ${all.length} articles</small></div>`;
};

// ── BOM builder ──
function bomTab(d: D): Raw {
  if (!d.sel) return html`<section class="card"><p class="empty">Add an article in Masters → Finished goods first.</p></section>`;
  const s = d.sel.style; const sizes = s.sizes as string[]; const cols = s.colours as { code: string; name: string }[]; const cups = (s.cups ?? []) as string[];
  const b = d.bm?.bom; const open = d.sel.boms.find((x) => ['draft', 'submitted'].includes(x.status));
  const inUse = d.sel.boms.find((x) => x.status === 'active');
  const startBtns = d.create && !open && d.sel.skus.length ? html`<div class="row">${inUse ? html`<button class="primary" data-act="bm-start" data-id="edit">Edit BOM (from v${inUse.version})</button>` : ''}<button class="${inUse ? '' : 'primary'}" data-act="bm-start" data-id="new">${d.sel.boms.length ? 'New BOM (blank)' : 'Create BOM'}</button></div>` : '';
  const versions = html`<section class="card"><div class="row between"><h2>Versions</h2>${startBtns}</div>
    <p class="sub">A new or edited BOM is a new version. ${inUse ? `v${inUse.version} stays in use until the new one is approved under Approvals → BOM approvals.` : 'It is used once approved under Approvals → BOM approvals.'}${open ? ` v${open.version} is ${open.status === 'submitted' ? 'waiting for approval' : 'being edited'}.` : ''}</p>
    ${d.sel.boms.length ? html`<div class="scroll"><table class="mini"><thead><tr><th>Version</th><th>Status</th><th class="r">Lines</th><th>Made by</th><th>Approved</th></tr></thead><tbody>${d.sel.boms.map((x) => html`<tr class="pick ${x.id === st.bomId ? 'on' : ''}" tabindex="0" data-act="bm-pick" data-id="${x.id}"><td>v${x.version}</td><td>${bChip(x.status)}</td><td class="r">${x.n_lines}</td><td>${x.creator ?? ''}</td><td>${x.approved_at ? html`${dateOnly(String(x.effective_from ?? '').slice(0, 10))} by ${x.approver}` : x.return_reason ? html`<span class="warn-t">returned: ${x.return_reason}</span>` : '–'}</td></tr>`)}</tbody></table></div>` : html`<p class="empty">${d.sel.skus.length ? 'No BOM yet.' : 'Create the SKUs on the first tab before starting a BOM.'}</p>`}</section>`;
  const btab = (id: typeof st.btab, label: string, n?: number) => html`<button class="${st.btab === id ? 'on' : ''}" data-act="bm-btab" data-id="${id}">${label}${n != null ? html` <small>${n}</small>` : ''}</button>`;
  const lineCount = (stg: string) => (st.ed ? st.ed.lines : d.bm?.lines ?? []).filter((l) => ((l as { stage?: string }).stage ?? 'STITCHING') === stg).length;
  const subTabs = html`<div class="tabs subtabs">${btab('CUTTING', 'Fabric BOM', d.bm ? lineCount('CUTTING') : undefined)}${btab('STITCHING', 'Accessories BOM', d.bm ? lineCount('STITCHING') : undefined)}${btab('PACKING', 'Packing BOM', d.bm ? lineCount('PACKING') : undefined)}${btab('versions', 'Versions', d.sel.boms.length)}</div>`;
  if (!b || !d.bm) return html`<div class="card">${stylePicker(d)}</div>${subTabs}${versions}`;
  const editable = b.status === 'draft' && d.create && st.ed;
  const STAGE_KINDS: Record<string, string[] | null> = { CUTTING: ['FABRIC'], STITCHING: null, PACKING: ['PACKING'] };
  const itemsFor = (stage: string, cur: string) => d.items.filter((i) => i.id === cur || (STAGE_KINDS[stage] ? STAGE_KINDS[stage]!.includes(i.kind) : !['PACKING'].includes(i.kind)));
  const PROCESSES = ['Dyeing', 'Printing', 'Bleaching', 'Compacting', 'Peach finish', 'Laminating', 'Moulding', 'Embroidery', 'Cutting', 'Stitching'];
  const lineRow = (l: Ln, i: number) => {
    const it = d.items.find((x) => x.id === l.itemId); const inp = d.items.find((x) => x.id === l.jobInput);
    const sum = `${l.sizes ? l.sizes.join(' ') : 'All sizes'} · ${l.colours ? l.colours.join(' ') : 'All colours'}${cups.length ? ' · ' + (l.cups ? 'cup ' + l.cups.join(' ') : 'all cups') : ''}${Object.keys(l.qbs).length ? ' · size quantities' : ''}`;
    const per = Number(l.qty) * (1 + Number(l.wastage || 0) / 100); const loss = Number(l.jobLoss || 0);
    return html`<tr><td><select id="bl-${i}-item" data-bm="item" aria-label="Material">${opts(itemsFor(l.stage, l.itemId).map((x) => ({ id: x.id, label: `${x.code} · ${x.name}` })), l.itemId, 'Choose material…')}</select></td>
      <td class="r"><input id="bl-${i}-qty" class="num" inputmode="decimal" value="${l.qty}" aria-label="Quantity per piece" /> <small>${it?.stock_unit ?? ''}</small></td>
      <td class="r"><input id="bl-${i}-waste" class="num" inputmode="decimal" value="${l.wastage}" aria-label="Wastage percent" /></td>
      <td><label class="chk"><input type="checkbox" id="bl-${i}-job" data-bm="job" ${l.job ? raw('checked') : ''} /> Sub-contract</label></td>
      <td><button type="button" class="link" data-act="bm-lopen" data-id="${i}">${l.open ? 'hide' : sum}</button></td>
      <td><button type="button" class="ghost" data-act="bm-ldel" data-id="${i}" aria-label="Remove line">✕</button></td></tr>
      ${l.job ? html`<tr class="sub-row job-row"><td colspan="6"><div class="job-grid">
        <label>Process<input id="bl-${i}-jproc" list="bm-procs" value="${l.jobProcess}" placeholder="Dyeing, printing…" /></label>
        <label>Input item sent to the job worker<select id="bl-${i}-jin" data-bm="jin">${opts(d.items.filter((x) => x.id !== l.itemId).map((x) => ({ id: x.id, label: `${x.code} · ${x.name}` })), l.jobInput, 'Choose input…')}</select></label>
        <label>Shrinkage / wastage in job work (%)<input id="bl-${i}-jloss" class="num" inputmode="decimal" value="${l.jobLoss}" /></label>
        <label>Job worker <small>(optional)</small><select id="bl-${i}-jven">${opts(d.jobbers.map((v) => ({ id: v.id, label: v.name })), l.jobPartner, 'Any')}</select></label></div>
        <p class="note">${inp && per > 0 && loss < 90 ? `Send ${(per / (1 - loss / 100)).toFixed(4)} ${inp.stock_unit} of ${inp.code} per piece to get ${per.toFixed(4)} ${it?.stock_unit ?? ''} of ${it?.code ?? 'this item'} back (input = output ÷ (1 − ${loss}%)).` : 'Pick the input item: we send it to the job worker and get this line’s item back.'}</p></td></tr>` : ''}
      ${l.open ? html`<tr class="sub-row"><td colspan="6"><div class="grid2">
        <div><b>Sizes this line applies to</b><div class="row wrap">${sizes.map((z) => html`<label class="chk"><input type="checkbox" data-bl="${i}-sz" value="${z}" ${!l.sizes || l.sizes.includes(z) ? raw('checked') : ''} /> ${z}</label>`)}</div></div>
        <div><b>Colours this line applies to</b><div class="row wrap">${cols.map((c) => html`<label class="chk"><input type="checkbox" data-bl="${i}-co" value="${c.code}" ${!l.colours || l.colours.includes(c.code) ? raw('checked') : ''} /> ${c.code}</label>`)}</div></div></div>
        ${cups.length ? html`<div><b>Cups this line applies to</b><div class="row wrap">${cups.map((c) => html`<label class="chk"><input type="checkbox" data-bl="${i}-cu" value="${c}" ${!l.cups || l.cups.includes(c) ? raw('checked') : ''} /> ${c}</label>`)}</div></div>` : ''}
        <b>Different quantity for some sizes</b> <small>(leave empty to use the quantity above)</small>
        <div class="row wrap">${sizes.map((z) => html`<label class="chk">${z} <input class="num" inputmode="decimal" data-bq="${i}" data-size="${z}" value="${l.qbs[z] ?? ''}" aria-label="Quantity for size ${z}" /></label>`)}</div>
        <label>Note<input id="bl-${i}-note" value="${l.note}" placeholder="e.g. cut width 150 cm" /></label></td></tr>` : ''}`;
  };
  /** Fabric BOM: each fabric part, one row per colour and cup with its average per piece, the latest test, and the live average from cutting orders. */
  const fabric = (rows: [Ln, number][], edit: boolean) => {
    const parts = [...new Set(rows.map(([l]) => l.note || 'Body'))];
    const colName = (c: string) => cols.find((x) => x.code === c)?.name ?? c;
    const testOf = (l: Ln) => d.tests.find((t) => t.colour_code === l.colours?.[0] && t.cup === (l.cups?.[0] ?? '') && t.item_id === l.itemId);
    const unitOf = (l: Ln) => d.items.find((x) => x.id === l.itemId)?.stock_unit ?? '';
    const testForm = (l: Ln, i: number) => { const it = d.items.find((x) => x.id === l.itemId); const a = (it?.attributes ?? {}) as Record<string, unknown>; const t = testOf(l); const r = st.testRes;
      return html`<tr class="sub-row"><td colspan="${edit ? 8 : 7}"><div class="test-box"><b>Test cut · ${colName(l.colours?.[0] ?? '')}${l.cups?.[0] ? ' cup ' + l.cups[0] : ''} · ${it ? it.code + ' ' + it.name : 'choose the fabric first'}</b>
        <div class="row wrap"><label>Width (cm)<input id="ft-w" class="num" inputmode="decimal" value="${t?.width_cm ?? a.width ?? a.widthCm ?? ''}" /></label><label>GSM<input id="ft-g" class="num" inputmode="decimal" value="${t?.gsm ?? a.gsm ?? ''}" /></label>
          <label>Fabric used<input id="ft-u" class="num" inputmode="decimal" value="${t?.used_qty ?? ''}" /></label><label>in<select id="ft-uu">${opts([{ id: 'M', label: 'metres' }, { id: 'KG', label: 'kg' }], t?.used_unit ?? (unitOf(l) || 'M'))}</select></label>
          <label>Efficiency % <small>(fabric that went into pieces)</small><input id="ft-e" class="num" inputmode="decimal" value="${t?.efficiency_pct ?? '85'}" /></label></div>
        <div class="row wrap"><b>Pieces cut in the test</b>${sizes.map((z) => html`<label class="chk">${z} <input class="num" inputmode="numeric" data-ft="${z}" value="${t?.sizes?.[z] ?? ''}" aria-label="Pieces of size ${z}" /></label>`)}</div>
        ${r ? html`<p class="note">${r.pieces} pieces from ${r.used} ${unitOf(l)}: <b>${r.gross} ${unitOf(l)} per piece</b> with waste, ${r.net} net + ${r.wastePct}% waste.</p>` : ''}
        <div class="row"><button type="button" data-act="bm-tcalc" data-id="${i}">Work out</button>${edit ? html`<button type="button" class="primary" data-act="bm-tsave" data-id="${i}">Save test and use this average</button>` : html`<button type="button" class="primary" data-act="bm-tsave" data-id="${i}">Save test</button>`}<button type="button" class="ghost" data-act="bm-test" data-id="${i}">Close</button></div></div></td></tr>`; };
    const liveRows = (c: string) => { const lv = d.live[c]; if (!lv) return ''; return html`<tr class="sub-row"><td colspan="${edit ? 8 : 7}"><table class="mini"><thead><tr><th>Cutting order</th><th>Date</th><th>Fabric</th><th class="r">Width</th><th class="r">GSM</th><th class="r">Cut qty</th><th class="r">Fabric used</th><th class="r">Average</th></tr></thead>
      <tbody>${lv.orders.map((o) => html`<tr><td class="mono">${o.number}</td><td>${o.day ? dateOnly(o.day) : ''}</td><td class="mono">${o.code}</td><td class="r">${o.width ?? '–'}${o.width ? ' cm' : ''}</td><td class="r">${o.gsm ?? '–'}</td><td class="r">${o.pieces}</td><td class="r">${o.used} ${lv.unit}</td><td class="r"><b>${o.avg}</b></td></tr>`)}</tbody>
      <tfoot><tr><td colspan="5"><b>All orders</b></td><td class="r"><b>${lv.pieces}</b></td><td class="r"><b>${lv.used} ${lv.unit}</b></td><td class="r"><b>${lv.avg}</b></td></tr></tfoot></table></td></tr>`; };
    return html`${parts.map((p, pi) => { const pr = rows.filter(([l]) => (l.note || 'Body') === p); const [f0, i0] = pr[0];
      return html`<div class="fab-part"><div class="row between">${edit ? html`<label class="inline">Fabric part <input id="bc-${pi}" data-part="${p}" value="${p}" style="max-width:180px" /></label>` : html`<h3>${p}</h3>`}
        ${edit ? html`<div class="row"><label class="chk"><input type="checkbox" id="bl-${i0}-job" data-bm="job" ${f0.job ? raw('checked') : ''} /> Sub-contract (e.g. dyeing)</label><button type="button" class="sm" data-act="bm-same" data-id="${p}">Copy first row to all colours</button>${parts.length > 1 ? html`<button type="button" class="sm ghost" data-act="bm-cdel" data-id="${p}">Remove part</button>` : ''}</div>` : f0.job ? html`<span class="chip warn">sub-contract${f0.jobProcess ? ' · ' + f0.jobProcess : ''}</span>` : ''}</div>
        ${edit && f0.job ? html`<div class="job-grid"><label>Process<input id="bl-${i0}-jproc" list="bm-procs" value="${f0.jobProcess}" placeholder="Dyeing" /></label>
          <label>Input sent to the job worker<select id="bl-${i0}-jin" data-bm="jin">${opts(d.items.filter((x) => x.kind === 'FABRIC').map((x) => ({ id: x.id, label: `${x.code} · ${x.name}` })), f0.jobInput, 'Choose input…')}</select></label>
          <label>Shrinkage / loss %<input id="bl-${i0}-jloss" class="num" inputmode="decimal" value="${f0.jobLoss}" /></label><label>Job worker <small>(optional)</small><select id="bl-${i0}-jven">${opts(d.jobbers.map((v) => ({ id: v.id, label: v.name })), f0.jobPartner, 'Any')}</select></label></div>` : ''}
        <div class="scroll"><table class="mini bl"><thead><tr><th>Colour</th>${cups.length ? html`<th>Cup</th>` : ''}<th>Fabric</th><th class="r">Average per piece</th><th class="r">Waste %</th><th>Test average</th><th>Live average</th>${edit ? html`<th></th>` : ''}</tr></thead><tbody>
        ${pr.map(([l, i]) => { const c = l.colours?.[0] ?? ''; const t = testOf(l); const lv = d.live[c]; const u = unitOf(l);
          return html`<tr><td><b>${colName(c)}</b> <small class="mono">${c}</small></td>${cups.length ? html`<td>${l.cups?.[0] ?? '–'}</td>` : ''}
            <td>${edit ? html`<select id="bl-${i}-item" data-bm="item" aria-label="Fabric">${opts(itemsFor('CUTTING', l.itemId).map((x) => ({ id: x.id, label: `${x.code} · ${x.name}` })), l.itemId, 'Choose fabric…')}</select>` : html`<span class="mono">${d.items.find((x) => x.id === l.itemId)?.code ?? ''}</span> <small>${d.items.find((x) => x.id === l.itemId)?.name ?? ''}</small>`}</td>
            <td class="r">${edit ? html`<input id="bl-${i}-qty" class="num" inputmode="decimal" value="${l.qty}" aria-label="Average per piece" />` : html`<b>${l.qty}</b>`} <small>${u}</small>${Object.keys(l.qbs).length ? html`<br><button type="button" class="link" data-act="bm-lopen" data-id="${i}"><small>size-wise</small></button>` : ''}</td>
            <td class="r">${edit ? html`<input id="bl-${i}-waste" class="num" inputmode="decimal" value="${l.wastage}" aria-label="Waste percent" />` : l.wastage}</td>
            <td>${t ? html`<b>${t.avg_gross}</b> <small>${t.unit} · ${t.pieces} pcs · ${t.width_cm} cm · ${t.gsm} GSM · ${Math.round(t.efficiency_pct)}%</small><br>` : ''}<button type="button" class="sm ${st.testRow === i ? 'primary' : 'ghost'}" data-act="bm-test" data-id="${i}">${t ? 'Test again' : 'Test'}</button></td>
            <td>${lv ? html`<b>${lv.avg}</b> <small>${lv.unit}</small> <button type="button" class="sm ${st.liveOpen === c ? 'primary' : 'ghost'}" data-act="bm-live" data-id="${c}">${lv.orders.length} cut order${lv.orders.length === 1 ? '' : 's'}</button>` : html`<small class="muted">no cutting yet</small>`}</td>
            ${edit ? html`<td><input type="hidden" id="bl-${i}-note" value="${l.note}" /></td>` : ''}</tr>
            ${st.testRow === i ? testForm(l, i) : ''}${st.liveOpen === c && pr[0][1] === i ? '' : ''}${st.liveOpen === c && pr.find(([x]) => x.colours?.[0] === c)?.[1] === i ? liveRows(c) : ''}
            ${l.open && Object.keys(l.qbs).length ? html`<tr class="sub-row"><td colspan="${edit ? 8 : 7}"><b>Size-wise average</b> <small>(empty = the average above)</small><div class="row wrap">${sizes.map((z) => edit ? html`<label class="chk">${z} <input class="num" inputmode="decimal" data-bq="${i}" data-size="${z}" value="${l.qbs[z] ?? ''}" /></label>` : html`<span>${z}: ${l.qbs[z] ?? l.qty}</span> `)}</div></td></tr>` : ''}`; })}
        </tbody></table></div></div>`; })}`;
  };
  const STAGE_HINT: Record<string, string> = { CUTTING: 'Fabric cut for one piece: body, lining, gusset…', STITCHING: 'What goes in while stitching: elastic, cups, hooks, thread, labels…', PACKING: 'Box, polybag, tags, carton share per piece…' };
  const stageBlock = (stage: string, body: Raw) => html`<div class="stage-block"><div class="row between"><h3>${bom.STAGE_LABEL[stage as bom.Stage]}</h3>${editable ? html`<button class="sm" data-act="bm-ladd" data-id="${stage}">+ Add ${stage === 'CUTTING' ? 'fabric' : stage === 'PACKING' ? 'packing item' : 'material'}</button>` : ''}</div><p class="sub">${STAGE_HINT[stage]}</p>${body}</div>`;
  const jobText = (l: Record<string, any>) => (l.job_work ? html`<br /><span class="chip warn">sub-contract${l.job_process ? ' · ' + l.job_process : ''}</span> <small>send ${l.input_code} · ${Number(l.job_loss_pct)}% loss${l.job_partner ? ' · ' + l.job_partner : ''}</small>` : ''); // eslint-disable-line @typescript-eslint/no-explicit-any
  const colOk = (_cs: string[] | null | undefined) => true;
  const roLines = perColour(d.bm.lines.map(toLn), s);
  const roStatic = html`${bom.STAGES.filter((x) => x === st.btab).map((stg) => { if (stg === 'CUTTING') { const rr = roLines.map((l, i) => [l, i] as [Ln, number]).filter(([l]) => l.stage === 'CUTTING'); return stageBlock(stg, rr.length ? fabric(rr, false) : html`<p class="empty">No fabric.</p>`); } const ls = d.bm!.lines.filter((l) => (l.stage ?? 'STITCHING') === stg && colOk(l.colours)); return stageBlock(stg, ls.length ? html`<div class="scroll"><table class="mini"><thead><tr><th>Material</th><th class="r">Per piece</th><th class="r">Waste %</th><th>Applies to</th></tr></thead><tbody>${ls.map((l) => html`<tr><td><span class="mono">${l.item_code}</span> ${l.item_name}${jobText(l)}</td><td class="r">${qty(l.qty_t)} ${l.unit}${l.qty_by_size && Object.keys(l.qty_by_size).length ? html`<br /><small>${Object.entries(l.qty_by_size as Record<string, string>).map(([k, v]) => `${k}: ${qty(String(v))}`).join(' · ')}</small>` : ''}</td><td class="r">${Number(l.wastage_pct)}</td><td>${(l.sizes?.length ? l.sizes.join(' ') : 'All sizes')} · ${(l.colours?.length ? l.colours.join(' ') : 'All colours')}${l.note ? html`<br /><small>${l.note}</small>` : ''}</td></tr>`)}</tbody></table></div>` : html`<p class="empty">Nothing at this stage.</p>`); })}`;
  const status = b.status;
  const actions = html`<div class="row">
    ${editable ? html`<button class="primary" data-act="bm-save">Save</button><button data-act="bm-submit">Save and send for approval</button><button class="ghost" data-act="bm-discard">Discard draft</button>` : ''}
    ${status === 'submitted' ? html`<span class="note">Waiting for approval under <a href="#bomapprovals" data-view="bomapprovals" class="link">Approvals → BOM approvals</a>. The person who made or sent it cannot approve it.</span>` : ''}
    ${d.create && status === 'active' && !open ? html`<button data-act="bm-start" data-id="edit">Edit this BOM</button>` : ''}</div>`;
  const editor = editable ? html`<datalist id="bm-procs">${PROCESSES.map((p) => html`<option value="${p}"></option>`)}</datalist>${bom.STAGES.filter((x) => x === st.btab).map((stg) => { const idx = st.ed!.lines.map((l, i) => [l, i] as const).filter(([l]) => l.stage === stg && colOk(l.colours));
      if (stg === 'CUTTING') return stageBlock(stg, idx.length ? fabric(idx as [Ln, number][], true) : html`<p class="empty">No fabric yet. Add a fabric part: it gets a row for every colour${cups.length ? ' and cup' : ''}.</p>`);
      return stageBlock(stg, idx.length ? html`<div class="scroll"><table class="mini bl"><thead><tr><th>Material</th><th class="r">Per piece</th><th class="r">Waste %</th><th>Job work</th><th>Applies to</th><th></th></tr></thead><tbody>${idx.map(([l, i]) => lineRow(l, i))}</tbody></table></div>` : html`<p class="empty">Nothing yet.</p>`); })}
    <label>Notes<input id="bl-notes" value="${st.ed!.notes}" /></label>` : roStatic;
  const ov = d.overview;
  const prev = d.prev;
  const costCard = html`<section class="card"><h2>What each SKU needs</h2><p class="sub">Every size and colour gets the lines that apply to it. Cost uses the cheapest approved vendor price.</p>
    <div class="scroll"><table class="mini"><thead><tr><th>SKU</th><th class="r">Lines</th><th class="r">Material cost per piece</th><th></th></tr></thead><tbody>${ov.map((o) => html`<tr class="pick ${o.id === st.skuPrev ? 'on' : ''}" tabindex="0" data-act="bm-prev" data-id="${o.id}"><td class="mono">${o.code}</td><td class="r">${o.lines === 0 ? html`<span class="chip bad">none</span>` : o.lines}</td><td class="r">${rs(o.cost)}</td><td>${o.unpriced ? html`<small class="warn-t">${o.unpriced} without a price</small>` : ''}</td></tr>`)}</tbody></table></div>
    ${prev ? html`<h3>${prev.sku.code}</h3><div class="scroll"><table class="mini"><thead><tr><th>Material</th><th class="r">Net</th><th class="r">Waste</th><th class="r">Gross</th><th class="r">Rate</th><th class="r">Cost</th></tr></thead><tbody>${prev.lines.map((l) => html`<tr><td><small class="muted">${l.stage === 'CUTTING' ? 'Cutting' : l.stage === 'PACKING' ? 'Packing' : 'Stitching'}</small> <span class="mono">${l.item_code}</span> ${l.item_name}${l.size_specific ? html` <small>(size quantity)</small>` : ''}${l.job ? html`<br /><small class="warn-t">sub-contract${l.job.process ? ' · ' + l.job.process : ''}: send ${l.job.input_qty} of ${l.job.input_code} (${l.job.loss_pct}% loss)</small>` : ''}</td><td class="r">${l.net} ${l.unit}</td><td class="r">${l.wastage_pct}%</td><td class="r">${l.gross}</td><td class="r">${rs(l.rate)}</td><td class="r">${rs(l.cost)}</td></tr>`)}</tbody><tfoot><tr><td colspan="5"><b>Total per piece</b></td><td class="r"><b>${rs(prev.cost)}</b></td></tr></tfoot></table></div>` : html`<p class="note">Click a SKU to see its materials.</p>`}</section>`;
  const historyCard = html`${d.bm.history.length ? html`<section class="card"><h3>History</h3><ul class="plain">${d.bm.history.map((h) => html`<li>${when(h.at)} · ${h.action.replace('bom.', '')} · ${h.who ?? ''}${h.reason ? ` · ${h.reason}` : ''}</li>`)}</ul></section>` : ''}`;
  const mineOpen = open && (open.created_by === uid() || open.submitted_by === uid());
  const headBtns = !d.create ? '' : !open ? html`${inUse ? html`<button class="sm primary" data-act="bm-start" data-id="edit">Edit BOM</button>` : ''}<button class="sm" data-act="bm-start" data-id="new">${d.sel.boms.length ? 'New BOM' : 'Create BOM'}</button>`
    : open.status === 'submitted' && mineOpen ? html`<button class="sm" data-act="bm-withdraw" data-id="${open.id}">Take back to edit</button>`
    : open.id !== b.id ? html`<button class="sm" data-act="bm-pick" data-id="${open.id}">Open v${open.version} (${open.status === 'submitted' ? 'waiting' : 'being edited'})</button>` : '';
  if (st.btab === 'versions') return html`<div class="card">${stylePicker(d)}</div>${subTabs}${versions}${costCard}${historyCard}`;
  return html`<div class="card">${stylePicker(d)}</div>${subTabs}
  <section class="card"><div class="row between"><h2>${s.code} · BOM v${b.version} ${bChip(status)}</h2><div class="row">${headBtns}<button class="sm ghost" data-act="bm-btab" data-id="versions">All versions</button></div></div>
    <p class="sub">Per piece, before wastage is added. Made by ${b.creator ?? ''}${b.submitter ? `, sent by ${b.submitter}` : ''}${b.approver ? `, approved by ${b.approver}` : ''}.</p>
    ${b.return_reason && status === 'draft' ? html`<p class="note bad-t">Returned: ${b.return_reason}</p>` : ''}
    ${editor}${actions}</section>
`;
}

// ── Packs ──
function packsTab(d: D): Raw {
  const skuOpts = d.allSkus.map((k) => ({ id: k.id, label: k.code }));
  const packItems = d.items.filter((i) => i.kind === 'PACKING');
  const sty = d.sel?.style; const sizes = (sty?.sizes ?? []) as string[]; const cols = (sty?.colours ?? []) as { code: string; name: string }[];
  const builder = d.create ? html`<form class="card form" data-form="bm-newpack"><h2>Build a pack</h2><p class="sub">A pack is the final box you sell: several SKUs together, plus the box and other packing material.</p>
    <div class="grid2"><label>Pack code<input id="pk-code" value="${st.pkCode}" placeholder="BRF-01-3PK-M" /></label><label>Name<input id="pk-name" value="${st.pkName}" placeholder="Classic brief 3-pack, size M" /></label></div>
    <h3>SKUs in the box</h3>
    ${st.pk.skus.length ? html`<table class="mini"><thead><tr><th>SKU</th><th class="r">Pieces</th><th></th></tr></thead><tbody>${st.pk.skus.map((s, i) => html`<tr><td><select id="pk-s-${i}" aria-label="SKU">${opts(skuOpts, s.skuId, 'Choose SKU…')}</select></td><td class="r"><input id="pk-sq-${i}" class="num" inputmode="numeric" value="${s.qty}" aria-label="Pieces" /></td><td><button type="button" class="ghost" data-act="bm-pdel" data-id="s${i}" aria-label="Remove">✕</button></td></tr>`)}</tbody></table>` : html`<p class="empty">No SKUs yet.</p>`}
    <div class="row wrap"><button type="button" data-act="bm-padd" data-id="s">Add a SKU</button>
      ${sty ? html`<label class="inline">Quick fill from ${sty.code}: <select id="pk-fill" aria-label="Quick fill">${opts([...sizes.map((z) => ({ id: 'z:' + z, label: `Size ${z}, one of every colour` })), ...cols.map((c) => ({ id: 'c:' + c.code, label: `${c.name}, one of every size` }))], '', 'Choose…')}</select></label><button type="button" data-act="bm-pfill">Add</button>` : ''}</div>
    <h3>Packing material</h3>
    ${st.pk.mats.length ? html`<table class="mini"><thead><tr><th>Material</th><th class="r">Per pack</th><th></th></tr></thead><tbody>${st.pk.mats.map((m, i) => html`<tr><td><select id="pk-m-${i}" aria-label="Packing material">${opts(packItems.map((x) => ({ id: x.id, label: `${x.code} · ${x.name}` })), m.itemId, 'Choose…')}</select></td><td class="r"><input id="pk-mq-${i}" class="num" inputmode="decimal" value="${m.qty}" aria-label="Quantity" /></td><td><button type="button" class="ghost" data-act="bm-pdel" data-id="m${i}" aria-label="Remove">✕</button></td></tr>`)}</tbody></table>` : html`<p class="empty">None added.</p>`}
    <div class="row"><button type="button" data-act="bm-padd" data-id="m">Add packing material</button></div>
    <label>Notes <small>(optional)</small><input id="pk-notes" value="${st.pkNotes}" /></label>
    <div class="row"><button class="primary" type="submit">Create pack</button></div></form>` : '';
  return html`${stylePicker(d)}${builder}
  <section class="card"><h2>Packs</h2>${d.packs.length ? html`<div class="scroll"><table class="mini"><thead><tr><th>Code</th><th>Name</th><th class="r">Pieces</th><th>Contents</th><th>Status</th></tr></thead><tbody>${d.packs.map((p) => html`<tr><td class="mono">${p.code}</td><td>${p.name}</td><td class="r">${p.pieces}</td><td><small>${(p.lines as { kind: string; code: string; qty: string }[]).map((l) => `${qty(String(l.qty))} × ${l.code}`).join(', ')}</small></td><td>${chip(p.status)}${d.create ? html` <button class="link" data-act="bm-pstat" data-id="${p.id}" data-v="${p.status === 'active' ? 'inactive' : 'active'}">${p.status === 'active' ? 'switch off' : 'switch on'}</button>` : ''}</td></tr>`)}</tbody></table></div>` : html`<p class="empty">No packs yet.</p>`}</section>`;
}

// ── Requirements ──
function planTab(d: D): Raw {
  if (!d.sel) return html`<section class="card"><p class="empty">Add an article in Masters → Finished goods first.</p></section>`;
  const s = d.sel.style; const sizes = s.sizes as string[]; const cols = s.colours as { code: string; name: string }[];
  const bm = d.sel.boms.find((x) => x.status === 'active');
  if (!bm) return html`<div class="card">${stylePicker(d)}</div><section class="card"><p class="empty">This style has no approved BOM yet. Requirements are worked out from the BOM in use.</p></section>`;
  const byKey = new Map(d.sel.skus.map((k) => [`${k.colour_code}|${k.size}`, k]));
  const r = st.planRes;
  return html`<div class="card">${stylePicker(d)}</div>
  <section class="card"><h2>How much material for a production plan</h2><p class="sub">Enter pieces per SKU. Uses BOM v${bm.version}, adds wastage, and compares with accepted stock and open purchase orders.</p>
    <div class="scroll"><table class="mini"><thead><tr><th>Colour</th>${sizes.map((z) => html`<th class="r">${z}</th>`)}</tr></thead><tbody>${cols.map((c) => html`<tr><td><b class="mono">${c.code}</b></td>${sizes.map((z) => { const k = byKey.get(`${c.code}|${z}`); return k ? html`<td class="r"><input class="num" inputmode="numeric" data-plan="${k.id}" value="${st.plan[k.id] ?? ''}" aria-label="Pieces of ${k.code}" /></td>` : html`<td class="r">–</td>`; })}</tr>`)}</tbody></table></div>
    <div class="row"><button class="primary" data-act="bm-calc">Work it out</button><button class="ghost" data-act="bm-clear">Clear</button></div></section>
  ${r ? html`<section class="card"><h2>${r.pieces.toLocaleString('en-IN')} pieces need</h2><p class="sub">${r.short_items ? `${r.short_items} material${r.short_items > 1 ? 's' : ''} short. Estimated cost to buy the shortage ${rs(r.buy_cost)}.` : 'Everything is covered by stock and orders.'}</p>
    <div class="scroll"><table class="mini"><thead><tr><th>Material</th><th class="r">Required</th><th class="r">In stock</th><th class="r">On order</th><th class="r">Short</th><th class="r">Buy cost</th></tr></thead><tbody>${r.rows.map((x) => html`<tr><td><small class="muted">${x.stage === 'CUTTING' ? 'Cutting' : x.stage === 'PACKING' ? 'Packing' : 'Stitching'}</small> <span class="mono">${x.code}</span> ${x.name}${x.job ? html`<br /><small class="warn-t">from job work${x.job.process ? ' (' + x.job.process + ')' : ''}: send ${x.job.input_code}, not bought</small>` : x.for_job.length ? html`<br /><small>sent for job work to make ${x.for_job.join(', ')}</small>` : ''}</td><td class="r">${qty(String(x.required))} ${x.unit}</td><td class="r">${qty(String(x.in_stock))}</td><td class="r">${qty(String(x.on_order))}</td><td class="r ${x.short > 0 ? 'bad-t' : ''}">${x.short > 0 ? qty(String(x.short)) : '–'}</td><td class="r">${x.short > 0 ? rs(x.buy_cost) : '–'}${x.short > 0 && x.rate == null ? html` <small class="warn-t">no price</small>` : ''}</td></tr>`)}</tbody></table></div></section>` : ''}`;
}

// ───────────── events ─────────────
const styleVer = (id: string) => read(async (db) => (await db.query('SELECT version FROM product_style WHERE id=$1', [id])).rows[0].version as number);
const done = async () => { await R.render(); return true; };
const fresh = () => { st.ed = null; };

export async function onClick(t: HTMLElement): Promise<boolean> {
  const cell = t.closest('[data-cell]') as HTMLInputElement | null;
  if (cell) { const k = cell.dataset.cell!; cell.checked ? st.pickCells.add(k) : st.pickCells.delete(k); return done(); }
  const b = t.closest('[data-act]') as HTMLElement | null; if (!b || !b.dataset.act?.startsWith('bm-')) return false;
  const a = b.dataset.act, id = b.dataset.id ?? '';
  syncLines(); syncPack(); syncPlan();
  const ed = st.ed;
  switch (a) {
    case 'bm-tab': st.tab = id as typeof st.tab; return done();
    case 'bm-btab': st.btab = id as typeof st.btab; return done();
    case 'bm-withdraw': { const rv = await read(async (db) => (await db.query('SELECT rev FROM bom WHERE id=$1', [id])).rows[0].rev as number); const r = await act('Taken back. Change it and send it again', (c) => bom.withdrawBom(c, { bomId: id, expectedRev: rv })); if (r) { st.bomId = id; fresh(); await R.render(); } return true; }
    case 'bm-newstyle': st.newStyle = !st.newStyle; st.draft = {}; return done();
    case 'bm-style': st.styleId = id; st.bomId = ''; st.skuPrev = ''; st.pickCells.clear(); st.planRes = null; st.plan = {}; st.editStyle = false; fresh(); return done();
    case 'bm-editstyle': st.editStyle = !st.editStyle; return done();
    case 'bm-rowall': { const row = id; const s = await read((db) => bom.getStyle(db, uid(), st.styleId)); const have = new Set(s.skus.map((k) => `${k.colour_code}|${k.size}`)); for (const z of s.style.sizes as string[]) if (!have.has(`${row}|${z}`)) st.pickCells.add(`${row}|${z}`); return done(); }
    case 'bm-makeskus': { const combos = [...st.pickCells].map((k) => { const [colour, size] = k.split('|'); return { colour, size }; }); const r = await act('SKUs created', (c) => bom.createSkus(c, { styleId: st.styleId, combos })); if (r) st.pickCells.clear(); return true; }
    case 'bm-makeall': await act('SKUs created', (c) => bom.createSkus(c, { styleId: st.styleId })); st.pickCells.clear(); return true;
    case 'bm-start': { const r = await act(id === 'new' ? 'New BOM started. Save it and send it for approval' : 'Editing a copy. The BOM in use stays until this is approved', (c) => bom.startBom(c, { styleId: st.styleId, blank: id === 'new' })); if (r) { st.bomId = r.id; st.btab = 'CUTTING'; fresh(); await R.render(); } return true; }
    case 'bm-pick': st.bomId = id; st.skuPrev = ''; st.btab = 'CUTTING'; fresh(); return done();
    case 'bm-prev': st.skuPrev = st.skuPrev === id ? '' : id; return done();
    case 'bm-test': st.testRow = st.testRow === Number(id) ? -1 : Number(id); st.testRes = null; return done();
    case 'bm-live': st.liveOpen = st.liveOpen === id ? '' : id; return done();
    case 'bm-tcalc': case 'bm-tsave': {
      const rows = ed ? ed.lines : perColour((await read((db) => bom.getBom(db, uid(), st.bomId))).lines.map(toLn), (await read((db) => bom.getStyle(db, uid(), st.styleId))).style);
      const l = rows[Number(id)]; if (!l?.itemId) { toast('Choose the fabric first', 'bad'); return true; }
      const t = readTest(); const unit = await read(async (db) => (await db.query('SELECT stock_unit FROM item WHERE id=$1', [l.itemId])).rows[0].stock_unit as string);
      try { st.testRes = fa.testAverage({ ...t, unit }); } catch (e) { toast((e as Error).message, 'bad'); return true; }
      if (a === 'bm-tsave') {
        const r = await act('Test saved', (c) => fa.saveFabricTest(c, { styleId: st.styleId, colour: l.colours?.[0] ?? '', cup: l.cups?.[0] ?? '', itemId: l.itemId, ...t }));
        if (r && ed) { l.qty = String(r.net); l.wastage = String(r.wastePct); }
        if (r) { st.testRow = -1; st.testRes = null; }
      }
      return done();
    }
    case 'bm-same': if (ed) { const part = ed.lines.filter((l) => l.stage === 'CUTTING' && (l.note || 'Body') === id); const f = part[0]; for (const l of part.slice(1)) Object.assign(l, { itemId: f.itemId, qty: f.qty, wastage: f.wastage, qbs: { ...f.qbs } }); } return done();
    case 'bm-cdel': if (ed) ed.lines = ed.lines.filter((l) => !(l.stage === 'CUTTING' && (l.note || 'Body') === id)); return done();
    case 'bm-ladd': if (ed && (id || 'CUTTING') === 'CUTTING') { const s0 = await read((db) => bom.getStyle(db, uid(), st.styleId)); const n = new Set(ed.lines.filter((l) => l.stage === 'CUTTING').map((l) => l.note || 'Body')).size; ed.lines.push(...fabricPart(s0.style, n ? `Fabric ${n + 1}` : 'Body')); return done(); }
    if (ed) { ed.lines.forEach((l) => (l.open = false)); ed.lines.push(blank(id || 'CUTTING')); } return done();
    case 'bm-ldel': if (ed) ed.lines.splice(Number(id), 1); return done();
    case 'bm-lopen': if (ed) ed.lines[Number(id)].open = !ed.lines[Number(id)].open; return done();
    case 'bm-save': case 'bm-submit': {
      if (!ed) return true;
      const lines = ed.lines.map((l) => ({ stage: l.stage as bom.Stage, jobWork: l.job, jobProcess: l.jobProcess, jobInputItemId: l.jobInput || null, jobLossPct: l.jobLoss || '0', jobPartnerId: l.jobPartner || null, itemId: l.itemId, qty: l.qty, wastagePct: l.wastage || '0', sizes: l.sizes, colours: l.colours, cups: l.cups, qtyBySize: l.qbs, note: l.note || undefined }));
      const saved = await act('BOM saved', (c) => bom.saveBomLines(c, { bomId: ed.bomId, expectedRev: ed.rev, lines, notes: ed.notes || undefined }));
      if (!saved) return true;
      if (a === 'bm-submit') { const rv = await read(async (db) => (await db.query('SELECT rev FROM bom WHERE id=$1', [ed.bomId])).rows[0].rev as number); await act('Sent for approval', (c) => bom.submitBom(c, { bomId: ed.bomId, expectedRev: rv })); }
      fresh(); return done();
    }
    case 'bm-discard': if (ed) { await act('Draft discarded', (c) => bom.discardBom(c, { bomId: ed.bomId, expectedRev: ed.rev })); st.bomId = ''; fresh(); } return true;
    case 'bm-approve': case 'bm-return': {
      const cur = await read(async (db) => (await db.query('SELECT rev FROM bom WHERE id=$1', [st.bomId])).rows[0].rev as number);
      if (a === 'bm-approve') await act('BOM approved. Its SKUs are ready', (c) => bom.approveBom(c, { bomId: st.bomId, expectedRev: cur }));
      else await act('Returned to the maker', (c) => bom.returnBom(c, { bomId: st.bomId, expectedRev: cur, reason: val('bm-reason') }));
      fresh(); return true;
    }
    case 'bm-padd': (id === 's' ? st.pk.skus : st.pk.mats).push(id === 's' ? { skuId: '', qty: '1' } as never : { itemId: '', qty: '1' } as never); return done();
    case 'bm-pdel': (id[0] === 's' ? st.pk.skus : st.pk.mats).splice(Number(id.slice(1)), 1); return done();
    case 'bm-pfill': {
      const f = val('pk-fill'); if (!f) { toast('Choose what to add first', 'bad'); return true; }
      const s = await read((db) => bom.getStyle(db, uid(), st.styleId)); const [kind, v] = [f[0], f.slice(2)];
      const pick = s.skus.filter((k) => (kind === 'z' ? k.size === v : k.colour_code === v));
      if (!pick.length) { toast('No SKUs made yet for that choice. Create them on the first tab', 'bad'); return true; }
      for (const k of pick) if (!st.pk.skus.some((x) => x.skuId === k.id)) st.pk.skus.push({ skuId: k.id, qty: '1' });
      return done();
    }
    case 'bm-pstat': { await act('Pack updated', (c) => bom.setPackStatus(c, { packId: id, status: b.dataset.v as 'active' | 'inactive' })); return true; }
    case 'bm-calc': {
      const plan = Object.entries(st.plan).map(([skuId, q]) => ({ skuId, qty: Number(q) })).filter((p) => p.qty > 0);
      return calc(plan);
    }
    case 'bm-clear': st.plan = {}; st.planRes = null; return done();
  }
  return false;
}
async function calc(plan: { skuId: string; qty: number }[]) {
  try {
    const bomId = await read(async (db) => (await db.query(`SELECT id FROM bom WHERE style_id=$1 AND status='active'`, [st.styleId])).rows[0]?.id as string);
    st.planRes = await read((db) => bom.requirements(db, uid(), { bomId, plan }));
  } catch (e) { st.planRes = null; toast((e as Error).message, 'bad'); }
  return done();
}

export async function onSubmit(form: string, f?: HTMLElement): Promise<boolean> {
  if (!form.startsWith('bm-')) return false;
  if (form === 'bm-newstyle') {
    const r = await act('Style saved. Now create its SKUs', (c) => bom.createStyle(c, { code: styleCode(val('ns-code')), name: val('ns-name'), category: val('ns-cat') || undefined, hsnCode: val('ns-hsn') || undefined, gstRate: val('ns-gst') || undefined, sizes: parseSizes(val('ns-sizes')), colours: parseColours(val('ns-cols')) }));
    if (r) { st.newStyle = false; st.styleId = r.id; st.draft = {}; fresh(); await R.render(); }
    else for (const k of ['ns-code', 'ns-name', 'ns-cat', 'ns-hsn', 'ns-gst', 'ns-sizes', 'ns-cols']) st.draft[k] = val(k);
    return true;
  }
  if (form === 'bm-editstyle') {
    const v = await styleVer(st.styleId);
    const r = await act('Style changed', (c) => bom.updateStyle(c, { styleId: st.styleId, expectedVersion: v, name: val('es-name'), category: val('es-cat') || undefined, sizes: parseSizes(val('es-sizes')), colours: parseColours(val('es-cols')) }));
    if (r) { st.editStyle = false; await R.render(); }
    return true;
  }
  if (form === 'bm-newpack') {
    syncPack();
    const r = await act('Pack created', (c) => bom.createPack(c, { code: st.pkCode, name: st.pkName, notes: st.pkNotes || undefined, skus: st.pk.skus.map((s) => ({ skuId: s.skuId, qty: Number(s.qty) })), materials: st.pk.mats.map((m) => ({ itemId: m.itemId, qty: m.qty })) }));
    if (r) { st.pk = { skus: [], mats: [] }; st.pkCode = st.pkName = st.pkNotes = ''; await R.render(); }
    void f; return true;
  }
  return false;
}

export async function onChange(t: HTMLInputElement): Promise<boolean> {
  if (t.id === 'bm-fcol') { syncLines(); st.fCol = t.value; await R.render(); return true; }
  if (t.id === 'bm-fbrand' || t.id === 'bm-fcat') {
    syncLines(); syncPack(); if (t.id === 'bm-fbrand') st.fBrand = t.value; else st.fCat = t.value;
    const list = await read((db) => bom.listStyles(db, uid())); const ok = list.filter((s) => !s.combo_of && (!st.fBrand || s.brand_id === st.fBrand) && (!st.fCat || s.category_id === st.fCat));
    if (!ok.some((s) => s.id === st.styleId)) { st.styleId = ok[0]?.id ?? st.styleId; st.bomId = ''; st.skuPrev = ''; st.planRes = null; st.plan = {}; fresh(); }
    await R.render(); return true;
  }
  if (t.id === 'bm-style') { syncLines(); syncPack(); st.fCol = ''; st.styleId = t.value; st.bomId = ''; st.skuPrev = ''; st.pickCells.clear(); st.planRes = null; st.plan = {}; fresh(); await R.render(); return true; }
  if (t.dataset.bm === 'job' || t.dataset.bm === 'jin' || t.dataset.bm === 'item') { syncLines(); await R.render(); return true; }
  return false;
}

/** Used by the SKUs list to open a style on this screen. */
export function gotoStyle(id: string) { st.styleId = id; st.bomId = ''; st.tab = 'bom'; st.pickCells.clear(); st.ed = null; st.planRes = null; st.plan = {}; }
