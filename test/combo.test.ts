import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freshWorld } from './helpers.js';
import type { World } from '../src/seed/demo.js';
import * as combo from '../src/domain/combo.js';
import * as bom from '../src/domain/bom.js';
import * as plan from '../src/domain/planning.js';
import * as po from '../src/domain/po.js';
import * as rcv from '../src/domain/receipt.js';
import * as qc from '../src/domain/qc.js';
import { seedMastersDemo } from '../src/seed/masters-demo.js';

async function rejects(p: Promise<unknown>, part: string) {
  try { await p; } catch (e) {
    const err = e as { code?: string; message?: string };
    if (err.code === part || (err.message ?? '').toLowerCase().includes(part.toLowerCase())) return err;
    throw new Error(`Expected "${part}" but got ${err.code}: ${err.message}`);
  }
  throw new Error(`Expected a refusal containing "${part}" but it succeeded`);
}
let w: World; let brf: string; let c3: { id: string }; const sku: Record<string, string> = {};
const uid = (u: string) => w.actors[u].id;
const ver = async (t: string, id: string) => Number((await w.pool.query(`SELECT version FROM ${t} WHERE id=$1`, [id])).rows[0].version);
let seq = 0;
/** Buy finished pieces, receive them and pass QC, so they are free accepted stock. */
async function stock(code: string, qty: string) {
  const itemId = (await w.pool.query('SELECT item_id FROM sku WHERE code=$1', [code])).rows[0].item_id;
  const p = await w.as('buy', (c) => po.createPO(c, { siteId: w.siteId, partnerId: w.vendorId, lines: [{ itemId, qty, rate: '50.0000' }] }));
  const s = await w.as('buy', (c) => po.submitPO(c, { poId: p.id, expectedVersion: p.version }));
  const a = await w.as('com', (c) => po.approvePO(c, { poId: p.id, expectedVersion: s.version }));
  await w.as('com', (c) => po.releasePO(c, { poId: p.id, expectedVersion: a.version }));
  const line = (await w.pool.query('SELECT id FROM po_line WHERE po_id=$1', [p.id])).rows[0].id;
  await w.as('sto', (c) => rcv.postReceipt(c, { siteId: w.siteId, partnerId: w.vendorId, poId: p.id, challanNo: `CH-C${++seq}`, lines: [{ poLineId: line, itemId, qty }] }));
  const insp = (await w.pool.query(`SELECT i.id FROM qc_inspection i JOIN lot l ON l.id=i.lot_id WHERE l.item_id=$1 ORDER BY i.created_at DESC LIMIT 1`, [itemId])).rows[0].id;
  await w.as('qci', (c) => qc.startInspection(c, { inspectionId: insp }));
  const v1 = await ver('qc_inspection', insp);
  await w.as('qci', (c) => qc.submitInspection(c, { inspectionId: insp, expectedVersion: v1, inspectedQty: qty, recommendAccept: qty, recommendReject: '0' }));
  const v2 = await ver('qc_inspection', insp);
  await w.as('qcm', (c) => qc.dispositionInspection(c, { inspectionId: insp, expectedVersion: v2, acceptQty: qty, rejectQty: '0' }));
}
const free = async (code: string) => Number((await w.pool.query(
  `SELECT COALESCE(sum(sl.qty),0) AS q FROM stock_ledger sl JOIN sku k ON k.item_id=sl.item_id WHERE k.code=$1 AND sl.status='ACCEPTED'`, [code])).rows[0].q);

beforeAll(async () => {
  w = await freshWorld('combo'); await seedMastersDemo(w); await w.addUser('pln', 'PLN');
  brf = (await w.pool.query(`SELECT id FROM product_style WHERE code='BRF-01'`)).rows[0].id;
});
afterAll(async () => { await w.pool.end(); });

describe('combo articles: parent and child SKUs', () => {
  it('checks the contents against the parent article', async () => {
    await rejects(w.as('sto', (c) => combo.createCombo(c, { parentId: brf, code: 'BRF-01-C3', name: 'Rib brief 3-pack', lines: [{ colour: 'BLK', qty: 1 }, { colour: 'WHT', qty: 1 }] })), 'article.edit');
    await rejects(w.as('md', (c) => combo.createCombo(c, { parentId: brf, code: 'BRF-01-C3', name: 'Rib brief 3-pack', lines: [{ colour: 'SKN', qty: 1 }, { colour: 'WHT', qty: 1 }] })), 'not one of the parent');
    await rejects(w.as('md', (c) => combo.createCombo(c, { parentId: brf, code: 'BRF-01-C3', name: 'Rib brief 3-pack', lines: [{ colour: 'BLK', qty: 1 }] })), 'at least 2 pieces');
    await rejects(w.as('md', (c) => combo.createCombo(c, { parentId: brf, code: 'BRF-01-C3', name: 'Rib brief 3-pack', lines: [{ colour: 'BLK', qty: 1 }, { colour: 'WHT', qty: 1 }], sizes: ['XXL'] })), 'Size XXL is not on BRF-01');
  });
  it('makes one combo SKU per size, each with a piece and box barcode, pointing at the colour SKUs', async () => {
    c3 = await w.as('md', (c) => combo.createCombo(c, { parentId: brf, code: 'BRF-01-C3', name: 'Rib brief 3-pack', lines: [{ colour: 'BLK', qty: 1 }, { colour: 'WHT', qty: 1 }, { colour: 'NVY', qty: 1 }], sizes: ['M', 'L'], packing: 'Single piece', rate: '190', mrp: '349' }));
    expect(c3).toMatchObject({ skus: 2, barcodes: 4 });
    for (const r of (await w.pool.query(`SELECT code, id FROM sku WHERE style_id=$1`, [c3.id])).rows) sku[r.code] = r.id;
    expect(Object.keys(sku).sort()).toEqual(['BRF-01-C3-L', 'BRF-01-C3-M']);
    const s = (await w.pool.query(`SELECT brand_id, category_id, hsn_code, combo_of FROM product_style WHERE id=$1`, [c3.id])).rows[0];
    expect(s.combo_of).toBe(brf); expect(s.hsn_code).toBe('6107');                    // brand, category and HSN come from the parent
    expect((await w.pool.query(`SELECT i.status FROM sku k JOIN item i ON i.id=k.item_id WHERE k.id=$1`, [sku['BRF-01-C3-M']])).rows[0].status).toBe('active');
    const g = await combo.getCombo(w.pool, uid('md'), c3.id);
    const m = g.skus.find((x) => x.sku === 'BRF-01-C3-M')!;
    expect(m.parts.map((p) => p.sku).sort()).toEqual(['BRF-01-BLK-M', 'BRF-01-NVY-M', 'BRF-01-WHT-M']);
    expect(m.canMake).toBe(0);
    const list = await bom.listStyles(w.pool, uid('md'));
    expect(list.find((x) => x.code === 'BRF-01-C3')).toMatchObject({ combo_of_code: 'BRF-01' });
    expect(list.find((x) => x.code === 'BRF-01')!.n_combos).toBe(1);
    await rejects(w.as('md', (c) => bom.startBom(c, { styleId: c3.id })), 'has no BOM of its own');
    await rejects(w.as('md', (c) => combo.createCombo(c, { parentId: c3.id, code: 'X-1', name: 'Combo of a combo', lines: [{ colour: 'BLK', qty: 2 }] })), 'itself a combo');
  });
  it('left blank, rate and MRP per combo are the parent\'s per piece × pieces in one combo', async () => {
    const c2 = await w.as('md', (c) => combo.createCombo(c, { parentId: brf, code: 'BRF-01-C2', name: 'Rib brief black 2-pack', lines: [{ colour: 'BLK', qty: 2 }], sizes: ['M'] }));
    expect(c2).toMatchObject({ rate: '136.00', mrp: '250.00' });                            // BRF-01 is ₹68 and ₹125 a piece
    const c4 = await w.as('md', (c) => combo.createCombo(c, { parentId: brf, code: 'BRF-01-C4', name: 'Rib brief 4-pack', lines: [{ colour: 'BLK', qty: 2 }, { colour: 'NVY', qty: 2 }], sizes: ['M'], rate: '250', mrp: '449' }));
    expect(c4).toMatchObject({ rate: '250.00', mrp: '449.00' });                            // a price typed in is kept
  });
  it('packs combos from free stock in one movement, and refuses when stock is short', async () => {
    await stock('BRF-01-BLK-M', '30'); await stock('BRF-01-WHT-M', '30'); await stock('BRF-01-NVY-M', '20');
    expect((await combo.getCombo(w.pool, uid('sto'), c3.id)).skus.find((x) => x.sku === 'BRF-01-C3-M')!.canMake).toBe(20);
    await rejects(w.as('buy', (c) => combo.makeCombos(c, { siteId: w.siteId, comboSkuId: sku['BRF-01-C3-M'], qty: 5 })), 'combo.make');
    await rejects(w.as('sto', (c) => combo.makeCombos(c, { siteId: w.siteId, comboSkuId: sku['BRF-01-C3-M'], qty: 25 })), 'BRF-01-NVY-M: needs 25, only 20 free');
    expect(await free('BRF-01-BLK-M')).toBe(30);                                           // nothing moved
    const r = await w.as('sto', (c) => combo.makeCombos(c, { siteId: w.siteId, comboSkuId: sku['BRF-01-C3-M'], qty: 12 }));
    expect(r.number).toMatch(/^CMB-KLY-/);
    expect(await free('BRF-01-BLK-M')).toBe(18); expect(await free('BRF-01-NVY-M')).toBe(8); expect(await free('BRF-01-C3-M')).toBe(12);
    const legs = (await w.pool.query(`SELECT sum(qty)::float AS net, count(*)::int AS n FROM stock_ledger WHERE movement_id=$1`, [r.movement_id])).rows[0];
    expect(legs.n).toBe(4); expect(legs.net).toBe(12 - 36);                                  // 3 children out, 1 combo in
    const g = await combo.getCombo(w.pool, uid('sto'), c3.id);
    expect(g.skus.find((x) => x.sku === 'BRF-01-C3-M')).toMatchObject({ canMake: 8, inStock: 12 });
    expect(g.runs[0]).toMatchObject({ qty: 12, sku: 'BRF-01-C3-M' });
    await rejects(w.as('md', (c) => combo.setComboLines(c, { styleId: c3.id, lines: [{ colour: 'BLK', qty: 3 }] })), 'already been packed');
  });
  it('the production plan makes colour SKUs for combo sales and counts combos in stock', async () => {
    const item = async (code: string) => (await w.pool.query('SELECT item_id FROM sku WHERE code=$1', [code])).rows[0].item_id as string;
    const k = (p: Awaited<ReturnType<typeof plan.computePlan>>, code: string) => p.skus.find((x) => x.code === code)!;
    const wht = await item('BRF-01-WHT-M');
    await w.as('pln', (c) => plan.setItemPlan(c, { itemId: wht, monthlyDemand: '100' }));
    const before = k(await plan.computePlan(w.pool, uid('pln')), 'BRF-01-WHT-M');
    expect(before).toMatchObject({ avg_demand: 100, from_combos: 0 });
    expect(before.on_hand).toBe(18 + 12);                                                   // 18 loose + 12 inside the combos
    const comboItem = await item('BRF-01-C3-M');
    await w.as('pln', (c) => plan.setItemPlan(c, { itemId: comboItem, monthlyDemand: '40' }));
    const after = k(await plan.computePlan(w.pool, uid('pln')), 'BRF-01-WHT-M');
    expect(after).toMatchObject({ avg_demand: 140, from_combos: 40 });
    expect(after.rows[0].demand).toBe(140);
    expect((await plan.computePlan(w.pool, uid('pln'))).skus.some((x) => x.code === 'BRF-01-C3-M')).toBe(false); // combos are packed, not cut
  });
});
