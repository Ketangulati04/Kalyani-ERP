import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freshWorld } from './helpers.js';
import type { World } from '../src/seed/demo.js';
import * as sm from '../src/domain/sampling.js';
import * as vp from '../src/domain/vendor-portal.js';

let w: World;
beforeAll(async () => { w = await freshWorld('sampling'); });
afterAll(async () => { await w.pool.end(); });

describe('sampling', () => {
  it('fabric and trim samples recorded by us appear in the list with vendor, type and price', async () => {
    await w.as('buy', (c) => vp.recordSample(c, { partnerId: w.vendorId, sampleName: 'Picot elastic 8 mm', sampleType: 'Elastic', price: '3.1', priceUnit: 'm', remarks: 'at the visit' }));
    const l = (await sm.materialSamples(w.pool, w.actors.buy.id, { type: 'elastic' }))!;
    expect(l.map((x) => [x.sample_name, x.price, x.price_unit, x.status])).toEqual([['Picot elastic 8 mm', 3.1, 'M', 'received']]);
    expect(await sm.materialSamples(w.pool, w.actors.sto.id)).toBeNull();
  });
  it('a new product sample moves to review; only an approver approves; rejecting needs a reason', async () => {
    const s = await w.as('eng', (c) => sm.createProductSample(c, { name: 'Seamless bra', costPrice: '185', targetMrp: '699' }));
    expect(s.number).toMatch(/^SMP-/);
    await expect(w.as('eng', (c) => sm.createProductSample(c, { name: 'x', source: 'vendor' }))).rejects.toThrow('Which vendor');
    const r = await w.as('eng', (c) => sm.updateProductSample(c, { id: s.id, expectedVersion: s.version, status: 'review' }));
    await expect(w.as('eng', (c) => sm.updateProductSample(c, { id: s.id, expectedVersion: r.version, status: 'approved' }))).rejects.toThrow('sample.approve');
    await expect(w.as('own', (c) => sm.updateProductSample(c, { id: s.id, expectedVersion: r.version, status: 'rejected' }))).rejects.toThrow('Say why');
    const a = await w.as('own', (c) => sm.updateProductSample(c, { id: s.id, expectedVersion: r.version, status: 'approved', decision: 'Go ahead' }));
    expect(a.status).toBe('approved');
    const l = (await sm.listProductSamples(w.pool, w.actors.eng.id))!;
    expect(l[0]).toMatchObject({ name: 'Seamless bra', status: 'approved', decision: 'Go ahead', cost_price: 185 });
  });
});
