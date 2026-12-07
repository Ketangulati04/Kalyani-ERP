import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freshWorld } from './helpers.js';
import type { World } from '../src/seed/demo.js';
import { seedMastersDemo } from '../src/seed/masters-demo.js';
import * as cs from '../src/domain/costing.js';

let w: World; let style: string;
beforeAll(async () => { w = await freshWorld('costing'); await seedMastersDemo(w); style = (await w.pool.query(`SELECT id FROM product_style WHERE code='BRF-01'`)).rows[0].id; }, 240000);
afterAll(async () => { await w.pool.end(); });

describe('costing', () => {
  it('prices the BOM from vendor rates; a sub-contracted line costs its input', async () => {
    const c = (await cs.getCosting(w.pool, w.actors.own.id, { styleId: style }))!;
    expect(c.lines.length).toBeGreaterThan(3);
    const fab = c.lines.find((l) => l.code === 'FAB-002')!;
    expect(fab.job).toMatchObject({ input_code: 'FAB-001', loss: 8 });
    expect(c.calc.material).toBeGreaterThan(0);
    expect(await cs.getCosting(w.pool, w.actors.sto.id, { styleId: style })).toBeNull();
  });
  it('averages over every size, lets a colour be picked, another vendor price be chosen and waste be changed', async () => {
    const c = (await cs.getCosting(w.pool, w.actors.own.id, { styleId: style }))!;
    expect(c.n_skus).toBe(12); expect(c.avg_mrp).toBe(125);
    const pic = c.lines.find((l) => l.code === 'TRM-002')!;                        // 0.85 m with 3% waste in every size of v1? v1 has sizes S..XL
    const blk = (await cs.getCosting(w.pool, w.actors.own.id, { styleId: style, colour: 'BLK' }))!;
    expect(blk.n_skus).toBe(4);
    const lbl = c.lines.find((l) => l.code === 'LBL-001')!;
    const dr = await cs.getCosting(w.pool, w.actors.own.id, { styleId: style, draft: { ...c.sheet, waste: { [lbl.item_id]: 10 } } });
    expect(dr!.lines.find((l) => l.code === 'LBL-001')).toMatchObject({ waste: 10, gross: 1.1, waste_changed: true });
    expect(pic.options.length).toBeGreaterThan(0);
    expect(pic.options[0]).toHaveProperty('bought_qty'); expect(pic.options[0]).toHaveProperty('received_qty');
  });
  it('adds direct and indirect expenses and works the margins up to the consumer price', async () => {
    await expect(w.as('eng', (c) => cs.saveCosting(c, { styleId: style, expectedVersion: 0, direct: [], indirect: [], distributor: { kind: 'pct', value: 0 }, retailer: { kind: 'pct', value: 0 } }))).rejects.toThrow('costing.manage');
    await w.as('own', (c) => cs.saveCosting(c, { styleId: style, expectedVersion: 0, direct: [{ name: 'Stitching', kind: 'amount', value: 10 }], indirect: [{ name: 'Overheads', kind: 'pct', value: 10 }], distributor: { kind: 'pct', value: 10 }, retailer: { kind: 'amount', value: 20 } }));
    const c = (await cs.getCosting(w.pool, w.actors.own.id, { styleId: style }))!.calc;
    const m = c.material;
    expect(c.prime).toBeCloseTo(m + 10, 2);
    expect(c.total).toBeCloseTo((m + 10) * 1.1, 1);
    expect(c.wsp).toBe(68); expect(c.distributor).toBe(6.8); expect(c.distributor_price).toBe(74.8); expect(c.retail_price).toBe(94.8);
    expect(c.consumer_price).toBe(99.54);                          // with 5% GST
    await expect(w.as('own', (c2) => cs.saveCosting(c2, { styleId: style, expectedVersion: 0, direct: [], indirect: [], distributor: { kind: 'pct', value: 0 }, retailer: { kind: 'pct', value: 0 } }))).rejects.toThrow();  // stale
  });
});
