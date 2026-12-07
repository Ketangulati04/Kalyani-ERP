import type { World } from './demo.js';
import * as combo from '../domain/combo.js';
import * as po from '../domain/po.js';
import * as rcv from '../domain/receipt.js';
import * as qc from '../domain/qc.js';

/** Browser demo only: two combos, some finished colour stock of the brief, and a first batch of 3-packs packed from it. */
export async function seedComboDemo(w: World) {
  const id = async (code: string) => (await w.pool.query('SELECT id FROM product_style WHERE code=$1', [code])).rows[0].id as string;
  const brf = await id('BRF-01'), cami = await id('MS-302');
  await w.as('md', (c) => combo.createCombo(c, { parentId: brf, code: 'BRF-01-C3', name: 'Rib brief 3-pack', lines: [{ colour: 'BLK', qty: 1 }, { colour: 'WHT', qty: 1 }, { colour: 'NVY', qty: 1 }], packing: 'Single piece', rate: '190.00', mrp: '349.00' }));
  await w.as('md', (c) => combo.createCombo(c, { parentId: cami, code: 'MS-302-C3', name: 'Cotton Camisole 3-pack', lines: [{ colour: 'WHT', qty: 1 }, { colour: 'SKN', qty: 1 }, { colour: 'BLK', qty: 1 }], packing: 'Single piece', rate: '330.00', mrp: '595.00' }));

  // finished briefs bought in as opening stock: received, checked by quality, then free to pack
  const lines: { itemId: string; qty: string }[] = [];
  for (const [code, qty] of [['BRF-01-BLK-M', '60'], ['BRF-01-WHT-M', '60'], ['BRF-01-NVY-M', '40'], ['BRF-01-BLK-L', '30'], ['BRF-01-WHT-L', '25'], ['BRF-01-NVY-L', '30']] as const)
    lines.push({ itemId: (await w.pool.query('SELECT item_id FROM sku WHERE code=$1', [code])).rows[0].item_id, qty });
  const p = await w.as('buy', (c) => po.createPO(c, { siteId: w.siteId, partnerId: w.vendorId, lines: lines.map((l) => ({ ...l, rate: '55.0000' })) }));
  const s = await w.as('buy', (c) => po.submitPO(c, { poId: p.id, expectedVersion: p.version }));
  const a = await w.as('com', (c) => po.approvePO(c, { poId: p.id, expectedVersion: s.version }));
  await w.as('com', (c) => po.releasePO(c, { poId: p.id, expectedVersion: a.version }));
  const poLines = (await w.pool.query('SELECT id, item_id, qty::text AS qty FROM po_line WHERE po_id=$1', [p.id])).rows;
  await w.as('sto', (c) => rcv.postReceipt(c, { siteId: w.siteId, partnerId: w.vendorId, poId: p.id, challanNo: 'CH-OPEN-FG', lines: poLines.map((l) => ({ poLineId: l.id, itemId: l.item_id, qty: l.qty })) }));
  const insps = (await w.pool.query(`SELECT i.id, (SELECT sum(qty) FROM stock_ledger sl WHERE sl.lot_id=i.lot_id AND sl.status='HOLD')::float::text AS qty FROM qc_inspection i JOIN lot l ON l.id=i.lot_id JOIN sku k ON k.item_id=l.item_id JOIN product_style st ON st.id=k.style_id WHERE st.code='BRF-01'`)).rows;
  const ver = async (insp: string) => (await w.pool.query('SELECT version FROM qc_inspection WHERE id=$1', [insp])).rows[0].version as number;
  for (const i of insps) {
    await w.as('qci', (c) => qc.startInspection(c, { inspectionId: i.id }));
    const v1 = await ver(i.id);
    await w.as('qci', (c) => qc.submitInspection(c, { inspectionId: i.id, expectedVersion: v1, inspectedQty: i.qty, recommendAccept: i.qty, recommendReject: '0' }));
    const v2 = await ver(i.id);
    await w.as('qcm', (c) => qc.dispositionInspection(c, { inspectionId: i.id, expectedVersion: v2, acceptQty: i.qty, rejectQty: '0' }));
  }
  const m = (await w.pool.query(`SELECT id FROM sku WHERE code='BRF-01-C3-M'`)).rows[0].id;
  await w.as('sto', (c) => combo.makeCombos(c, { siteId: w.siteId, comboSkuId: m, qty: 15 }));
}
