import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freshWorld } from './helpers.js';
import type { World } from '../src/seed/demo.js';
import * as masters from '../src/domain/masters.js';
import * as rates from '../src/domain/rates.js';
import { seedMastersDemo } from '../src/seed/masters-demo.js';

async function rejects(p: Promise<unknown>, part: string) {
  try { await p; } catch (e) {
    const err = e as { code?: string; message?: string };
    if (err.code === part || (err.message ?? '').toLowerCase().includes(part.toLowerCase())) return err;
    throw new Error(`Expected "${part}" but got ${err.code}: ${err.message}`);
  }
  throw new Error(`Expected a refusal containing "${part}" but it succeeded`);
}
let w: World; let job: string; let brf: string;
const uid = (u: string) => w.actors[u].id;
beforeAll(async () => {
  w = await freshWorld('jobrates'); await seedMastersDemo(w);
  job = (await w.pool.query(`SELECT id FROM partner WHERE is_subcontractor LIMIT 1`)).rows[0].id;
  brf = (await w.pool.query(`SELECT id FROM product_style WHERE code='BRF-01'`)).rows[0].id;
});
afterAll(async () => { await w.pool.end(); });

describe('sub-contracting rates per article', () => {
  it('stitching and cutting are priced per piece of an article; a newer approved rate ends the old one', async () => {
    await rejects(w.as('buy', (c) => masters.proposeRate(c, { kind: 'purchase', partnerId: job, styleId: brf, rate: '4', effectiveFrom: '2026-04-01' })), 'not purchase rates');
    await rejects(w.as('buy', (c) => masters.proposeRate(c, { kind: 'job', process: 'Stitching', partnerId: job, rate: '4', effectiveFrom: '2026-04-01' })), 'Choose a material');
    const a = await w.as('buy', (c) => masters.proposeRate(c, { kind: 'job', process: 'Stitching', partnerId: job, styleId: brf, rate: '4.25', effectiveFrom: '2026-04-01' }));
    expect(a).toMatchObject({ unit: 'PC', item_id: null, style_id: brf });
    await w.as('com', (c) => masters.approveRate(c, { rateId: a.id }));
    const b = await w.as('buy', (c) => masters.proposeRate(c, { kind: 'job', process: 'Stitching', partnerId: job, styleId: brf, rate: '4.50', effectiveFrom: '2026-10-01' }));
    await w.as('com', (c) => masters.approveRate(c, { rateId: b.id }));
    const list = (await rates.listRates(w.pool, uid('buy'), { kind: 'job' }))!.filter((r) => r.style_id === brf);
    expect(list.find((r) => r.id === a.id)).toMatchObject({ status: 'superseded', effective_to: '2026-09-30', item_code: 'BRF-01' });
  });
  it('a proposed rate can be rejected by an approver, with a reason, or withdrawn by the person who proposed it', async () => {
    const r = await w.as('buy', (c) => masters.proposeRate(c, { kind: 'job', process: 'Cutting', partnerId: job, styleId: brf, rate: '0.80', effectiveFrom: '2026-04-01' }));
    await rejects(w.as('com', (c) => masters.rejectRate(c, { rateId: r.id, reason: '' })), 'Say why');
    await rejects(w.as('sto', (c) => masters.rejectRate(c, { rateId: r.id, reason: 'no' })), 'Not permitted');
    expect((await w.as('com', (c) => masters.rejectRate(c, { rateId: r.id, reason: 'Too high' }))).status).toBe('rejected');
    await rejects(w.as('com', (c) => masters.approveRate(c, { rateId: r.id })), 'rejected');
    const s = await w.as('buy', (c) => masters.proposeRate(c, { kind: 'job', process: 'Cutting', partnerId: job, styleId: brf, rate: '0.70', effectiveFrom: '2026-04-01' }));
    expect((await w.as('buy', (c) => masters.rejectRate(c, { rateId: s.id, reason: 'Typed wrong' }))).status).toBe('rejected');
  });
});
