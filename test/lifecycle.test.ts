import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freshWorld } from './helpers.js';
import type { World } from '../src/seed/demo.js';
import * as life from '../src/domain/lifecycle.js';
import * as bom from '../src/domain/bom.js';
import * as plan from '../src/domain/planning.js';
import * as prod from '../src/domain/production.js';
import * as gov from '../src/core/governance.js';
import { seedMastersDemo } from '../src/seed/masters-demo.js';

async function rejects(p: Promise<unknown>, part: string) {
  try { await p; } catch (e) {
    const err = e as { code?: string; message?: string };
    if (err.code === part || (err.message ?? '').toLowerCase().includes(part.toLowerCase())) return err;
    throw new Error(`Expected "${part}" but got ${err.code}: ${err.message}`);
  }
  throw new Error(`Expected a refusal containing "${part}" but it succeeded`);
}
let w: World;
const uid = (u: string) => w.actors[u].id;
const q = async (sql: string, a: unknown[] = []) => (await w.pool.query(sql, a)).rows;
let brf: string;
const sku = async (code: string) => (await q('SELECT id, item_id FROM sku WHERE code=$1', [code]))[0];
const planned = async (code: string) => (await plan.computePlan(w.pool, uid('pln'))).skus.some((k) => k.code === code);
beforeAll(async () => {
  w = await freshWorld('lifecycle'); await seedMastersDemo(w); await w.addUser('pln', 'PLN');
  brf = (await q(`SELECT id FROM product_style WHERE code='BRF-01'`))[0].id;
  for (const c of ['BRF-01-BLK-M', 'BRF-01-WHT-M']) { const k = await sku(c); await w.as('pln', (x) => plan.setItemPlan(x, { itemId: k.item_id, monthlyDemand: '100' })); }
});
afterAll(async () => { await w.pool.end(); });

describe('article lifecycle', () => {
  it('status is active or inactive; a new article can start inactive and then has no SKUs', async () => {
    await rejects(w.as('md', (c) => bom.createArticle(c, { code: 'KL-990', name: 'Old status', colours: ['WHT'], sizes: ['M'], status: 'close' as never })), 'Status');
    const r = await w.as('md', (c) => bom.createArticle(c, { code: 'KL-991', name: 'Not yet', colours: ['WHT'], sizes: ['M'], status: 'disable' }));
    expect(r.status).toBe('disable');
    expect((await q('SELECT count(*)::int n FROM sku WHERE style_id=$1', [r.id]))[0].n).toBe(0);
  });
  it('closing a colour keeps its SKUs, stops planning and cutting them, and adds the colour that replaces it', async () => {
    expect(await planned('BRF-01-WHT-M')).toBe(true);
    await rejects(w.as('md', (c) => life.closeColour(c, { styleId: brf, colour: 'WHT', reason: '' })), 'Say why');
    await w.as('md', (c) => life.closeColour(c, { styleId: brf, colour: 'WHT', replaceWith: 'SKN', reason: 'White not selling' }));
    expect(await planned('BRF-01-WHT-M')).toBe(false);
    expect(await planned('BRF-01-BLK-M')).toBe(true);                       // other colours carry on
    expect((await q(`SELECT closed_at IS NOT NULL AS c, replaced_by FROM sku WHERE code='BRF-01-WHT-M'`))[0]).toEqual({ c: true, replaced_by: 'SKN' });
    expect((await q(`SELECT count(*)::int n FROM sku WHERE style_id=$1 AND colour_code='SKN'`, [brf]))[0].n).toBeGreaterThan(0); // the new colour's SKUs are made
    const wht = await sku('BRF-01-WHT-M');
    await rejects(w.as('pln', (c) => prod.createCutOrder(c, { siteId: w.siteId, styleId: brf, lines: [{ skuId: wht.id, qty: 10 }] })), 'closed');
    await rejects(w.as('md', (c) => life.closeColour(c, { styleId: brf, colour: 'WHT', reason: 'again' })), 'already closed');
    await w.as('md', (c) => life.reopenColour(c, { styleId: brf, colour: 'WHT' }));
    expect(await planned('BRF-01-WHT-M')).toBe(true);
  });
  it('stopping production of a colour or the article blocks that stage and later ones', async () => {
    const blk = await sku('BRF-01-BLK-M');
    await w.as('md', (c) => life.stopProduction(c, { styleId: brf, colour: 'BLK', stage: 'CUTTING', reason: 'Fabric shade issue' }));
    expect(await planned('BRF-01-BLK-M')).toBe(false);
    await rejects(w.as('pln', (c) => prod.createCutOrder(c, { siteId: w.siteId, styleId: brf, lines: [{ skuId: blk.id, qty: 10 }] })), 'stopped from Cutting');
    await w.as('md', (c) => life.resumeProduction(c, { styleId: brf, colour: 'BLK' }));
    expect(await planned('BRF-01-BLK-M')).toBe(true);
    await w.as('md', (c) => life.stopProduction(c, { styleId: brf, stage: 'PACKING', reason: 'Packing redesign' }));
    expect(await planned('BRF-01-BLK-M')).toBe(false);
    expect(life.blocks('PACKING', 'CUTTING')).toBe(false); expect(life.blocks('CUTTING', 'PACKING')).toBe(true);
    const lc = await life.lifecycleOf(w.pool, brf);
    expect(lc.stop).toBe('PACKING');
    await w.as('md', (c) => life.resumeProduction(c, { styleId: brf }));
    await rejects(w.as('md', (c) => life.resumeProduction(c, { styleId: brf })), 'not stopped');
  });
  it('with owner approval on, someone else\'s stop waits for the owner', async () => {
    await gov.setOwnerApproval(w.pool, true);
    const r = await w.as('md', (c) => life.stopProduction(c, { styleId: brf, colour: 'BLK', stage: 'PLANNING', reason: 'Owner to decide' }));
    expect(gov.isPending(r)).toBe(true);
    expect(await planned('BRF-01-BLK-M')).toBe(true);
    await w.as('own', (c) => gov.approveChange(c, { changeId: (r as unknown as gov.Pending).changeId }));
    expect(await planned('BRF-01-BLK-M')).toBe(false);
    await gov.setOwnerApproval(w.pool, false);
  });
});
