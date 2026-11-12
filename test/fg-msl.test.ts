import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freshWorld } from './helpers.js';
import type { World } from '../src/seed/demo.js';
import * as lv from '../src/domain/stock-levels.js';
import { seedMastersDemo } from '../src/seed/masters-demo.js';

let w: World;
beforeAll(async () => { w = await freshWorld('fgmsl'); await seedMastersDemo(w); });
afterAll(async () => { await w.pool.end(); });

describe('finished goods MSL by season', () => {
  it('the seasons are the last Apr–Sep and Oct–Mar that have ended; the coming one is the one today falls in', () => {
    expect(lv.seasons('2026-11-12')).toMatchObject({ summer: { from: '2026-04-01', to: '2026-10-01' }, winter: { from: '2025-10-01', to: '2026-04-01' }, coming: 'winter' });
    expect(lv.seasons('2026-05-02')).toMatchObject({ summer: { from: '2025-04-01' }, winter: { from: '2025-10-01', to: '2026-04-01' }, coming: 'summer' });
    expect(lv.seasons('2026-02-10')).toMatchObject({ summer: { from: '2025-04-01' }, winter: { from: '2024-10-01' }, coming: 'winter' });
  });
  it('changing an MSL keeps the last one and the date; saving other levels does not', async () => {
    const k = (await w.pool.query(`SELECT i.id, i.version FROM sku s JOIN item i ON i.id=s.item_id LIMIT 1`)).rows[0];
    const a = await w.as('md', (c) => lv.setStockLevels(c, { itemId: k.id, expectedVersion: k.version, minStock: '24' }));
    const b = await w.as('md', (c) => lv.setStockLevels(c, { itemId: k.id, expectedVersion: a.version, minStock: '36' }));
    await w.as('md', (c) => lv.setStockLevels(c, { itemId: k.id, expectedVersion: b.version, reorderLevel: '60' }));
    const r = (await w.pool.query(`SELECT msl_prev::float, msl_revised_on IS NOT NULL AS dated, min_stock::float FROM item WHERE id=$1`, [k.id])).rows[0];
    expect(r).toEqual({ msl_prev: 24, dated: true, min_stock: 36 });
    const art = (await lv.fgLevels(w.pool, w.actors.md.id))!.find((x) => (x.skus as { id: string }[]).some((s) => s.id === k.id))!;
    expect((art.skus as { id: string }[]).find((s) => s.id === k.id)).toMatchObject({ msl: 36, msl_prev: 24, ord_s: 0, sale_w: 0 });
  });
});
