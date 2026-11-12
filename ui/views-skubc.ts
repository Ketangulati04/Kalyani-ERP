// Products → SKU and barcodes: every SKU with its piece and box barcode, and every pack with its pack barcode.
import { html, esc, chip, type Raw } from './lib.js';
import { uid, read, act, denied, R, opts } from './ctx.js';
import * as cat from '../src/domain/catalog.js';
import { can } from '../src/core/permissions.js';

const ANY = { anySite: true } as const;
type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const st = { tab: 'skus' as 'skus' | 'packs', q: '', article: '', brand: '', cat: '', missing: false };

export async function skuBarcodesView(): Promise<Raw> {
  const d = await read(async (db) => ({ ...(await cat.barcodeList(db, uid())), edit: await can(db, uid(), 'article.edit', ANY), packEdit: await can(db, uid(), 'bom.create', ANY) })).catch(() => null);
  if (!d) return denied('SKU and barcodes', 'Piece, box and pack barcodes.', 'Your role cannot see SKUs.');
  const q = st.q.trim().toLowerCase();
  const all = d.skus as Row[];
  const inScope = (k: Row) => (!st.brand || k.brand_id === st.brand) && (!st.cat || k.category_id === st.cat) && (!st.article || k.style_id === st.article);
  const scopeStyles = new Set(all.filter(inScope).map((k) => k.style_id));
  const skus = all.filter((k) => inScope(k) && (!st.missing || !k.ean_piece || !k.ean_box) && (!q || `${k.code} ${k.name} ${k.ean_piece ?? ''} ${k.ean_box ?? ''}`.toLowerCase().includes(q)));
  const filtered = !!(st.brand || st.cat || st.article);
  const packs = (d.packs as Row[]).filter((p) => (!filtered || (p.style_ids as string[]).some((id) => scopeStyles.has(id))) && (!st.missing || !p.ean) && (!q || `${p.code} ${p.name} ${p.ean ?? ''} ${p.contents ?? ''}`.toLowerCase().includes(q)));
  const brands = [...new Map(all.filter((k) => k.brand_id).map((k) => [k.brand_id, k.brand])).entries()];
  const cats = [...new Map(all.filter((k) => k.category_id && (!st.brand || k.brand_id === st.brand)).map((k) => [k.category_id, k.category])).entries()];
  const articles = [...new Map(all.filter((k) => (!st.brand || k.brand_id === st.brand) && (!st.cat || k.category_id === st.cat)).map((k) => [k.style_id, `${k.article} · ${k.name}`])).entries()];
  const noPack = (d.packs as Row[]).filter((p) => !p.ean).length;
  const tab = (id: typeof st.tab, label: string, n: number) => html`<button class="${st.tab === id ? 'on' : ''}" data-act="sb-tab" data-id="${id}">${label} <small>${n}</small></button>`;
  const bcInput = (attr: string, v: string | null, label: string, on: boolean) => on ? html`<input class="mono" ${attr} value="${v ?? ''}" inputmode="numeric" placeholder="Scan or type" aria-label="${esc(label)}" style="width:150px" />` : html`<span class="mono">${v ?? '–'}</span>`;
  const skuTable = skus.length ? html`<div class="scroll"><table class="mini"><thead><tr><th>SKU</th><th>Article</th><th>Colour</th><th>Cup</th><th>Size</th><th>Piece barcode</th><th>Box barcode</th><th>Stock item</th></tr></thead><tbody>${skus.map((k) => html`<tr>
      <td class="mono"><b>${k.code}</b></td><td>${k.article}<br><small>${k.name}</small></td><td>${k.colour_code}</td><td>${k.cup || '–'}</td><td>${k.size}</td>
      <td>${bcInput(`data-sbbc="${k.id}|piece"`, k.ean_piece, `Piece barcode ${k.code}`, d.edit)}</td><td>${bcInput(`data-sbbc="${k.id}|box"`, k.ean_box, `Box barcode ${k.code}`, d.edit)}</td>
      <td>${chip(k.item_status === 'active' ? 'active' : 'draft', k.item_status === 'active' ? 'ready' : 'waiting for BOM')}</td></tr>`)}</tbody></table></div>` : html`<p class="empty">No SKUs match.</p>`;
  const packTable = packs.length ? html`<div class="scroll"><table class="mini"><thead><tr><th>Pack</th><th class="r">Pieces</th><th>Contents</th><th>Pack barcode</th><th>Status</th></tr></thead><tbody>${packs.map((p) => html`<tr>
      <td><b class="mono">${p.code}</b><br><small>${p.name}</small></td><td class="r">${p.pieces}</td><td><small class="mono">${p.contents ?? ''}</small></td>
      <td>${bcInput(`data-sbpk="${p.id}"`, p.ean, `Pack barcode ${p.code}`, d.packEdit)}</td><td>${chip(p.status)}</td></tr>`)}</tbody></table></div>` : html`<p class="empty">No packs match. Packs are made on Products → BOM &amp; packs, and get a barcode straight away.</p>`;
  return html`<div class="head"><div><h1>SKU and barcodes</h1></div></div>
    <div class="tabs">${tab('skus', 'Piece and box barcodes', skus.length)}${tab('packs', 'Pack barcodes', packs.length)}</div>
    <section class="card"><div class="row"><input id="sb-q" type="search" placeholder="SKU, pack, name or barcode" value="${st.q}" style="flex:1;min-width:180px" aria-label="Search" />
      <select id="sb-brand" aria-label="Brand">${opts(brands.map(([id, label]) => ({ id, label })), st.brand, 'All brands')}</select>
      <select id="sb-cat" aria-label="Category">${opts(cats.map(([id, label]) => ({ id, label })), st.cat, 'All categories')}</select>
      <select id="sb-art" aria-label="Article">${opts(articles.map(([id, label]) => ({ id, label })), st.article, 'All articles')}</select>
      <label class="chk"><input type="checkbox" id="sb-missing" ${st.missing ? 'checked' : ''} /> Only missing barcodes</label>
      ${st.tab === 'packs' && noPack && d.packEdit ? html`<button data-act="sb-fillpacks">Make ${noPack} missing pack barcode${noPack === 1 ? '' : 's'}</button>` : ''}</div>
    ${st.tab === 'skus' ? skuTable : packTable}</section>`;
}

export async function onClick(t: HTMLElement): Promise<boolean> {
  const b = t.closest('[data-act^="sb-"]') as HTMLElement | null; if (!b) return false;
  if (b.dataset.act === 'sb-tab') { st.tab = b.dataset.id as typeof st.tab; await R.render(); return true; }
  if (b.dataset.act === 'sb-fillpacks') { await act('Pack barcodes made', (c) => cat.fillPackEans(c)); return true; }
  return false;
}
export async function onChange(t: HTMLInputElement): Promise<boolean> {
  if (t.id === 'sb-art') { st.article = t.value; await R.render(); return true; }
  if (t.id === 'sb-brand') { st.brand = t.value; st.cat = ''; st.article = ''; await R.render(); return true; }
  if (t.id === 'sb-cat') { st.cat = t.value; st.article = ''; await R.render(); return true; }
  if (t.id === 'sb-missing') { st.missing = t.checked; await R.render(); return true; }
  if (t.dataset.sbbc) { const [skuId, kind] = t.dataset.sbbc.split('|'); await act('Barcode saved', (c) => cat.setEan(c, { skuId, kind: kind as 'piece' | 'box', code: t.value })); return true; }
  if (t.dataset.sbpk) { await act('Pack barcode saved', (c) => cat.setPackEan(c, { packId: t.dataset.sbpk!, code: t.value })); return true; }
  return false;
}
export async function onInput(t: HTMLInputElement): Promise<boolean> {
  if (t.id === 'sb-q') { st.q = t.value; R.scheduleRender(); return true; }
  return false;
}
