import type { World } from './demo.js';
import * as md from '../domain/master-data.js';
import * as masters from '../domain/masters.js';
import * as lv from '../domain/stock-levels.js';
import * as po from '../domain/po.js';
import * as rcv from '../domain/receipt.js';
import * as qc from '../domain/qc.js';

/**
 * Browser demo only: picot elastic as a base material with three colours (the existing skin one plus black and white), some stock,
 * and stock levels on it and on a few other materials, so the Materials screen shows red, amber and OK.
 */
export async function seedLevelsDemo(w: World) {
  const q = async (sql: string, args: unknown[] = []) => (await w.pool.query(sql, args)).rows;
  const type = (await q(`SELECT id FROM material_type WHERE code='ELASTIC'`))[0].id;
  const skin = (await q(`SELECT id FROM item WHERE name='Picot elastic 8mm, skin'`))[0].id;
  const base = await w.as('md', (c) => md.createMaterial(c, { typeId: type, name: 'Picot elastic 8mm', hsnCode: '5806', gstRate: '12', attributes: { width: 8 } }));
  const s = await w.as('md', (c) => masters.submitItem(c, { itemId: base.id, expectedVersion: base.version }));
  await w.as('eng', (c) => masters.approveItem(c, { itemId: base.id, expectedVersion: s.version }));
  await w.as('md', (c) => lv.attachColour(c, { itemId: skin, baseId: base.id, colour: 'SKN' }));
  await w.as('md', (c) => lv.addColours(c, { itemId: base.id, colours: ['BLK', 'WHT'] }));
  const id = async (code: string) => (await q('SELECT id FROM item WHERE code=$1', [code]))[0].id as string;
  const set = async (itemId: string, minStock: string, reorderLevel: string, reorderQty: string) => {
    const v = (await q('SELECT version FROM item WHERE id=$1', [itemId]))[0].version;
    await w.as('md', (c) => lv.setStockLevels(c, { itemId, expectedVersion: v, minStock, reorderLevel, reorderQty }));
  };
  const blk = await id(`${(await q('SELECT code FROM item WHERE id=$1', [base.id]))[0].code}-BLK`), wht = await id(`${(await q('SELECT code FROM item WHERE id=$1', [base.id]))[0].code}-WHT`);
  await set(base.id, '1000', '2000', '3000');          // all colours together
  await set(skin, '500', '1000', '1500'); await set(blk, '300', '600', '1000'); await set(wht, '200', '400', '500');
  await set(await id('LBL-001'), '2000', '5000', '10000'); await set(await id('CUP-001'), '500', '1000', '2000'); await set(await id('FAB-001'), '300', '600', '1000');

  // stock of the colours: skin 800 (reorder), black 200 (below the minimum), white 450 (fine)
  const v2 = (await q(`SELECT id FROM partner WHERE name='Anand Elastics'`))[0].id;
  const lines = [{ itemId: skin, qty: '800' }, { itemId: blk, qty: '200' }, { itemId: wht, qty: '450' }];
  const p = await w.as('buy', (c) => po.createPO(c, { siteId: w.siteId, partnerId: v2, lines: lines.map((l) => ({ ...l, rate: '3.1000' })) }));
  const sb = await w.as('buy', (c) => po.submitPO(c, { poId: p.id, expectedVersion: p.version }));
  const ap = await w.as('com', (c) => po.approvePO(c, { poId: p.id, expectedVersion: sb.version }));
  await w.as('com', (c) => po.releasePO(c, { poId: p.id, expectedVersion: ap.version }));
  const pl = await q('SELECT id, item_id, qty::text AS qty FROM po_line WHERE po_id=$1', [p.id]);
  await w.as('sto', (c) => rcv.postReceipt(c, { siteId: w.siteId, partnerId: v2, poId: p.id, challanNo: 'CH-PICOT-1', lines: pl.map((l) => ({ poLineId: l.id, itemId: l.item_id, qty: l.qty })) }));
  // quality passes it, so it is usable stock
  for (const i of await q(`SELECT i.id, (SELECT sum(qty) FROM stock_ledger sl WHERE sl.lot_id=i.lot_id AND sl.status='HOLD')::float::text AS qty FROM qc_inspection i JOIN receipt_line rl ON rl.lot_id=i.lot_id JOIN receipt r ON r.id=rl.receipt_id WHERE r.challan_no='CH-PICOT-1'`)) {
    await w.as('qci', (c) => qc.startInspection(c, { inspectionId: i.id }));
    const v1 = (await q('SELECT version FROM qc_inspection WHERE id=$1', [i.id]))[0].version;
    await w.as('qci', (c) => qc.submitInspection(c, { inspectionId: i.id, expectedVersion: v1, inspectedQty: i.qty, recommendAccept: i.qty, recommendReject: '0' }));
    const v2b = (await q('SELECT version FROM qc_inspection WHERE id=$1', [i.id]))[0].version;
    await w.as('qcm', (c) => qc.dispositionInspection(c, { inspectionId: i.id, expectedVersion: v2b, acceptQty: i.qty, rejectQty: '0' }));
  }

  // vendor rates: picot for all colours, black dearer; job-work rates from the dyer, one new rate waiting for approval
  const rate = async (who: string, i: Parameters<typeof masters.proposeRate>[1], approve = true) => {
    const r = await w.as(who, (c) => masters.proposeRate(c, i));
    if (approve) await w.as('com', (c) => masters.approveRate(c, { rateId: r.id }));
  };
  const shakti = (await q(`SELECT id FROM partner WHERE name='Shakti Dyeing and Processing'`))[0].id;
  const nextMonth = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() + 1, 1)).toISOString().slice(0, 10);
  await rate('buy', { partnerId: v2, itemId: base.id, rate: '3.0000', effectiveFrom: '2026-04-01', quoteRef: 'AE/Q/2026/31' });
  await rate('buy', { partnerId: v2, itemId: blk, rate: '3.4000', effectiveFrom: '2026-04-01', quoteRef: 'AE/Q/2026/31', note: 'Black costs more: dyed yarn' });
  await rate('buy', { kind: 'job', partnerId: shakti, itemId: w.items.fabric, process: 'Dyeing', rate: '18.0000', effectiveFrom: '2026-04-01', quoteRef: 'SDP-112' });
  await rate('buy', { kind: 'job', partnerId: shakti, itemId: w.items.fabric, process: 'Compacting', rate: '4.0000', effectiveFrom: '2026-04-01', quoteRef: 'SDP-112' });
  await rate('buy', { kind: 'job', partnerId: shakti, itemId: w.items.fabric, process: 'Dyeing', rate: '19.5000', effectiveFrom: nextMonth, quoteRef: 'SDP-140', note: 'Dye prices up' }, false);
}
