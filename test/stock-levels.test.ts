import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freshWorld } from './helpers.js';
import type { World } from '../src/seed/demo.js';
import * as lv from '../src/domain/stock-levels.js';
import * as md from '../src/domain/master-data.js';
import * as masters from '../src/domain/masters.js';
import * as po from '../src/domain/po.js';
import * as rcv from '../src/domain/receipt.js';
import * as qc from '../src/domain/qc.js';
import * as bom from '../src/domain/bom.js';
import { seedMastersDemo } from '../src/seed/masters-demo.js';

async function rejects(p: Promise<unknown>, part: string) {
  try { await p; } catch (e) {
    const err = e as { code?: string; message?: string };
    if (err.code === part || (err.message ?? '').toLowerCase().includes(part.toLowerCase())) return err;
    throw new Error(`Expected "${part}" but got ${err.code}: ${err.message}`);
  }
  throw new Error(`Expected a refusal containing "${part}" but it succeeded`);
}
let w: World; let base: { id: string; version: number }; const col: Record<string, string> = {};
const uid = (u: string) => w.actors[u].id;
const ver = async (id: string) => Number((await w.pool.query('SELECT version FROM item WHERE id=$1', [id])).rows[0].version);
const row = async (code: string) => {
  const all = (await lv.stockLevels(w.pool, uid('md')))!;
  return all.find((x) => x.code === code) ?? all.flatMap((x) => x.colours).find((x) => x.code === code)!;
};
let n = 0;
/** Order and receive. It arrives on quality hold (coming, not yet usable); with pass = true quality accepts it into stock. */
async function receive(itemId: string, qty: string, pass = true) {
  const p = await w.as('buy', (c) => po.createPO(c, { siteId: w.siteId, partnerId: w.vendorId, lines: [{ itemId, qty, rate: '3' }] }));
  const s = await w.as('buy', (c) => po.submitPO(c, { poId: p.id, expectedVersion: p.version }));
  const a = await w.as('com', (c) => po.approvePO(c, { poId: p.id, expectedVersion: s.version }));
  await w.as('com', (c) => po.releasePO(c, { poId: p.id, expectedVersion: a.version }));
  const line = (await w.pool.query('SELECT id FROM po_line WHERE po_id=$1', [p.id])).rows[0].id;
  await w.as('sto', (c) => rcv.postReceipt(c, { siteId: w.siteId, partnerId: w.vendorId, poId: p.id, challanNo: `CH-L${++n}`, lines: [{ poLineId: line, itemId, qty }] }));
  if (!pass) return;
  const insp = (await w.pool.query(`SELECT i.id FROM qc_inspection i JOIN lot l ON l.id=i.lot_id WHERE l.item_id=$1 ORDER BY i.created_at DESC LIMIT 1`, [itemId])).rows[0].id;
  await w.as('qci', (c) => qc.startInspection(c, { inspectionId: insp }));
  const v1 = Number((await w.pool.query('SELECT version FROM qc_inspection WHERE id=$1', [insp])).rows[0].version);
  await w.as('qci', (c) => qc.submitInspection(c, { inspectionId: insp, expectedVersion: v1, inspectedQty: qty, recommendAccept: qty, recommendReject: '0' }));
  const v2 = Number((await w.pool.query('SELECT version FROM qc_inspection WHERE id=$1', [insp])).rows[0].version);
  await w.as('qcm', (c) => qc.dispositionInspection(c, { inspectionId: insp, expectedVersion: v2, acceptQty: qty, rejectQty: '0' }));
}

beforeAll(async () => {
  w = await freshWorld('levels'); await seedMastersDemo(w);
  const t = (await w.pool.query(`SELECT id FROM material_type WHERE code='ELASTIC'`)).rows[0].id;
  base = await w.as('md', (c) => md.createMaterial(c, { typeId: t, name: 'Cotton tape 10mm', attributes: { width: 10 } }));
  const s = await w.as('md', (c) => masters.submitItem(c, { itemId: base.id, expectedVersion: base.version }));
  await w.as('eng', (c) => masters.approveItem(c, { itemId: base.id, expectedVersion: s.version }));
});
afterAll(async () => { await w.pool.end(); });

describe('a material with colours', () => {
  it('makes one colour material per colour, with the base\'s type, unit and approval', async () => {
    await rejects(w.as('sto', (c) => lv.addColours(c, { itemId: base.id, colours: ['BLK'] })), 'item.create');
    await rejects(w.as('md', (c) => lv.addColours(c, { itemId: base.id, colours: ['RED'] })), 'not in the Colours master');
    const r = await w.as('md', (c) => lv.addColours(c, { itemId: base.id, colours: ['BLK', 'WHT', 'SKN'] }));
    expect(r.made.sort()).toEqual(['TRM-003-BLK', 'TRM-003-SKN', 'TRM-003-WHT']);
    for (const x of (await w.pool.query('SELECT id, code, name, status, stock_unit, colour_code FROM item WHERE parent_id=$1', [base.id])).rows) { col[x.colour_code] = x.id; expect(x).toMatchObject({ status: 'active', stock_unit: 'M' }); }
    expect((await w.pool.query(`SELECT name FROM item WHERE code='TRM-003-BLK'`)).rows[0].name).toBe('Cotton tape 10mm, black');
    expect((await w.as('md', (c) => lv.addColours(c, { itemId: base.id, colours: ['BLK'] }))).made).toEqual([]); // already there
    await rejects(w.as('md', (c) => lv.addColours(c, { itemId: col.BLK, colours: ['WHT'] })), 'itself a colour');
  });
  it('the base is not bought or put in a BOM: the colour is', async () => {
    await rejects(w.as('buy', (c) => po.createPO(c, { siteId: w.siteId, partnerId: w.vendorId, lines: [{ itemId: base.id, qty: '10', rate: '3' }] })), 'comes in colours');
    const brf = (await w.pool.query(`SELECT id FROM product_style WHERE code='BRF-01'`)).rows[0].id;
    const b = await w.as('md', (c) => bom.startBom(c, { styleId: brf }));
    await rejects(w.as('md', (c) => bom.saveBomLines(c, { bomId: b.id, expectedRev: b.rev, lines: [{ section: 'TRIM', itemId: base.id, qty: '0.5' }] })), 'comes in colours');
    await w.as('md', (c) => bom.discardBom(c, { bomId: b.id, expectedRev: b.rev }));
  });
  it('an existing material can be put under a base as one of its colours', async () => {
    const picot = (await w.pool.query(`SELECT * FROM item WHERE name='Picot elastic 8mm, skin'`)).rows[0];
    const t = (await w.pool.query(`SELECT id FROM material_type WHERE code='ELASTIC'`)).rows[0].id;
    const pb = await w.as('md', (c) => md.createMaterial(c, { typeId: t, name: 'Picot elastic 8mm', attributes: { width: 8 } }));
    await rejects(w.as('md', (c) => lv.attachColour(c, { itemId: picot.id, baseId: col.BLK, colour: 'SKN' })), 'is a colour, not a base');
    const r = await w.as('md', (c) => lv.attachColour(c, { itemId: picot.id, baseId: pb.id, colour: 'SKN' }));
    expect(r).toMatchObject({ parent_id: pb.id, colour_code: 'SKN' });
    await rejects(w.as('md', (c) => lv.attachColour(c, { itemId: base.id, baseId: pb.id, colour: 'BLK' })), 'has colours of its own');
  });
});

describe('MSL, reorder level and reorder quantity', () => {
  it('checks the levels', async () => {
    await rejects(w.as('md', async (c) => lv.setStockLevels(c, { itemId: col.BLK, expectedVersion: 1, minStock: '200', reorderLevel: '100' })), 'below the MSL');
    await rejects(w.as('md', (c) => lv.setStockLevels(c, { itemId: col.BLK, expectedVersion: 1, reorderQty: '0' })), 'above zero');
    await rejects(w.as('sto', (c) => lv.setStockLevels(c, { itemId: col.BLK, expectedVersion: 1, minStock: '1' })), 'item.edit');
    expect(lv.statusOf(5, 0, 10, 20)).toBe('below_msl'); expect(lv.statusOf(15, 0, 10, 20)).toBe('reorder');
    expect(lv.statusOf(15, 10, 10, 20)).toBe('ok'); expect(lv.statusOf(15, 0, null, null)).toBe('unset');
  });
  it('tracks each colour against its own levels and the base against all colours added up', async () => {
    const set = async (id: string, msl: string, rl: string, rq: string) => { const v = await ver(id); await w.as('md', (c) => lv.setStockLevels(c, { itemId: id, expectedVersion: v, minStock: msl, reorderLevel: rl, reorderQty: rq })); };
    await set(col.BLK, '100', '200', '500'); await set(col.WHT, '50', '100', '300'); await set(base.id, '300', '600', '1000');
    await receive(col.BLK, '150'); await receive(col.WHT, '400');
    const b = (await lv.stockLevels(w.pool, uid('md')))!.find((x) => x.code === 'TRM-003')!;
    expect(b).toMatchObject({ base: true, stock: 550, msl: 300, reorder_level: 600, status: 'reorder', buy: 1000 }); // 550 ≤ 600: reorder, but above the MSL
    const blk = b.colours.find((x) => x.colour === 'BLK')!, wht = b.colours.find((x) => x.colour === 'WHT')!, skn = b.colours.find((x) => x.colour === 'SKN')!;
    expect(blk).toMatchObject({ stock: 150, status: 'reorder', buy: 500 });                  // 150: above MSL 100, at or below reorder 200
    expect(wht).toMatchObject({ stock: 400, status: 'ok', buy: null });
    expect(skn).toMatchObject({ stock: 0, status: 'unset' });
    // ordering counts: stock + on order above the reorder level is fine
    const p = await w.as('buy', (c) => po.createPO(c, { siteId: w.siteId, partnerId: w.vendorId, lines: [{ itemId: col.BLK, qty: '500', rate: '3' }] }));
    const s = await w.as('buy', (c) => po.submitPO(c, { poId: p.id, expectedVersion: p.version }));
    await w.as('com', (c) => po.approvePO(c, { poId: p.id, expectedVersion: s.version }));
    expect((await row('TRM-003-BLK'))).toMatchObject({ on_order: 500, status: 'ok' });
    // below the minimum is red even with stock on order
    const v = await ver(col.BLK); await w.as('md', (c) => lv.setStockLevels(c, { itemId: col.BLK, expectedVersion: v, minStock: '160', reorderLevel: '200' }));
    expect((await row('TRM-003-BLK')).status).toBe('below_msl');
    await rejects(w.as('md', (c) => lv.addColours(c, { itemId: col.WHT, colours: ['NVY'] })), 'itself a colour');
  });
  it('material on quality hold is coming, not stock: it counts for reordering but not against the MSL', async () => {
    const v = await ver(col.SKN); await w.as('md', (c) => lv.setStockLevels(c, { itemId: col.SKN, expectedVersion: v, minStock: '50', reorderLevel: '100' }));
    await receive(col.SKN, '120', false);
    expect(await row('TRM-003-SKN')).toMatchObject({ stock: 0, hold: 120, status: 'below_msl' });   // nothing usable yet
    const v2 = await ver(col.SKN); await w.as('md', (c) => lv.setStockLevels(c, { itemId: col.SKN, expectedVersion: v2, minStock: null }));
    expect((await row('TRM-003-SKN')).status).toBe('ok');                                        // 0 + 120 coming is above the reorder level of 100
  });
  it('a reorder quantity is bought in whole packs', async () => {
    const lbl = (await w.pool.query(`SELECT id FROM item WHERE name='Woven brand label'`)).rows[0].id; // packs of 1000
    const v = await ver(lbl); await w.as('md', (c) => lv.setStockLevels(c, { itemId: lbl, expectedVersion: v, minStock: '500', reorderLevel: '2000', reorderQty: '2500' }));
    expect(await row('LBL-001')).toMatchObject({ status: 'below_msl', buy: 3000 });
  });
});
