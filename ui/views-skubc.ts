// Products → SKU and barcodes: every SKU with its piece and box barcode, and every pack with its pack barcode.
import { html, esc, chip, type Raw } from './lib.js';
import { uid, read, act, head, denied, R, opts } from './ctx.js';
import * as cat from '../src/domain/catalog.js';
import { can } from '../src/core/permissions.js';

const ANY = { anySite: true } as const;
type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const st = { tab: 'skus' as 'skus' | 'packs', q: '', article: '', missing: false };

export async function skuBarcodesView(): Promise<Raw> {
  const d = await read(async (db) => ({ ...(await cat.barcodeList(db, uid())), edit: await can(db, uid(), 'article.edit', ANY), packEdit: await can(db, uid(), 'bom.create', ANY) })).catch(() => null);
  if (!d) return denied('SKU and barcodes', 'Piece, box and pack barcodes.', 'Your role cannot see SKUs.');
  const q = st.q.trim().toLowerCase();
  const skus = (d.skus as Row[]).filter((k) => (!st.article || k.style_id === st.article) && (!st.missing || !k.ean_piece || !k.ean_box) && (!q || `${k.code} ${k.name} ${k.ean_piece ?? ''} ${k.ean_box ?? ''}`.toLowerCase().includes(q)));
  const packs = (d.packs as Row[]).filter((p) => (!st.missing || !p.ean) && (!q || `${p.code} ${p.name} ${p.ean ?? ''} ${p.contents ?? ''}`.toLowerCase().includes(q)));
  const articles = [...new Map((d.skus as Row[]).map((k) => [k.style_id, `${k.article} · ${k.name}`])).entries()];
  const noSku = (d.skus as Row[]).filter((k) => !k.ean_piece || !k.ean_box).length; const noPack = (d.packs as Row[]).filter((p) => !p.ean).length;
  const tab = (id: typeof st.tab, label: string, n: number) => html`<button class="${st.tab === id ? 'on' : ''}" data-act="sb-tab" data-id="${id}">${label} <small>${n}</small></button>`;
  const bcInput = (attr: string, v: string | null, label: string, on: boolean) => on ? html`<input class="mono" ${attr} value="${v ?? ''}" inputmode="numeric" placeholder="Scan or type" aria-label="${esc(label)}" style="width:150px" />` : html`<span class="mono">${v ?? '–'}</span>`;
  const skuTable = skus.length ? html`<div class="scroll"><table class="mini"><thead><tr><th>SKU</th><th>Article</th><th>Colour</th><th>Cup</th><th>Size</th><th>Piece barcode</th><th>Box barcode</th><th>Stock item</th></tr></thead><tbody>${skus.map((k) => html`<tr>
      <td class="mono"><b>${k.code}</b></td><td>${k.article}<br><small>${k.name}</small></td><td>${k.colour_code}</td><td>${k.cup || '–'}</td><td>${k.size}</td>
      <td>${bcInput(`data-sbbc="${k.id}|piece"`, k.ean_piece, `Piece barcode ${k.code}`, d.edit)}</td><td>${bcInput(`data-sbbc="${k.id}|box"`, k.ean_box, `Box barcode ${k.code}`, d.edit)}</td>
      <td>${chip(k.item_status === 'active' ? 'active' : 'draft', k.item_status === 'active' ? 'ready' : 'waiting for BOM')}</td></tr>`)}</tbody></table></div>` : html`<p class="empty">No SKUs match.</p>`;
  const packTable = packs.length ? html`<div class="scroll"><table class="mini"><thead><tr><th>Pack</th><th class="r">Pieces</th><th>Contents</th><th>Pack barcode</th><th>Status</th></tr></thead><tbody>${packs.map((p) => html`<tr>
      <td><b class="mono">${p.code}</b><br><small>${p.name}</small></td><td class="r">${p.pieces}</td><td><small class="mono">${p.contents ?? ''}</small></td>
      <td>${bcInput(`data-sbpk="${p.id}"`, p.ean, `Pack barcode ${p.code}`, d.packEdit)}</td><td>${chip(p.status)}</td></tr>`)}</tbody></table></div>` : html`<p class="empty">No packs match. Packs are made on Products → BOM &amp; packs, and get a barcode straight away.</p>`;
  return html`${head('SKU and barcodes', `Every SKU's piece and box barcode, and every pack's barcode. Made automatically as EAN-13 under the GS1 prefix ${cat.EAN_PREFIX.slice(0, 3)} ${cat.EAN_PREFIX.slice(3)} (a sample prefix until yours is set) and never repeated. To use a label that is already printed, scan or type its barcode over the one shown.`)}
    <section class="card crm-sum"><div class="crm-k"><span>SKUs</span><b>${d.skus.length}</b></div><div class="crm-k"><span>SKUs missing a barcode</span><b class="${noSku ? 'warn-t' : ''}">${noSku}</b></div><div class="crm-k"><span>Packs</span><b>${d.packs.length}</b></div><div class="crm-k"><span>Packs missing a barcode</span><b class="${noPack ? 'warn-t' : ''}">${noPack}</b></div></section>
    <div class="tabs">${tab('skus', 'Piece and box barcodes', d.skus.length)}${tab('packs', 'Pack barcodes', d.packs.length)}</div>
    <section class="card"><div class="row"><input id="sb-q" type="search" placeholder="SKU, pack, name or barcode" value="${st.q}" style="flex:1;min-width:180px" aria-label="Search" />
      ${st.tab === 'skus' ? html`<select id="sb-art" aria-label="Article">${opts(articles.map(([id, label]) => ({ id, label })), st.article, 'All articles')}</select>` : ''}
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
  if (t.id === 'sb-missing') { st.missing = t.checked; await R.render(); return true; }
  if (t.dataset.sbbc) { const [skuId, kind] = t.dataset.sbbc.split('|'); await act('Barcode saved', (c) => cat.setEan(c, { skuId, kind: kind as 'piece' | 'box', code: t.value })); return true; }
  if (t.dataset.sbpk) { await act('Pack barcode saved', (c) => cat.setPackEan(c, { packId: t.dataset.sbpk!, code: t.value })); return true; }
  return false;
}
export async function onInput(t: HTMLInputElement): Promise<boolean> {
  if (t.id === 'sb-q') { st.q = t.value; R.scheduleRender(); return true; }
  return false;
}
