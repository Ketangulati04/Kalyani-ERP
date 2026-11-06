import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freshWorld } from './helpers.js';
import type { World } from '../src/seed/demo.js';
import * as wh from '../src/domain/warehouses.js';
import * as gov from '../src/core/governance.js';

let w: World;
beforeAll(async () => { w = await freshWorld('warehouses'); });
afterAll(async () => { await w.pool.end(); });

describe('warehouse master', () => {
  it('builds a warehouse with rows, racks and shelves, numbered from their place', async () => {
    const h = await w.as('md', (c) => wh.createWarehouse(c, { siteId: w.siteId, code: 'fg-wh', name: 'Finished goods' })) as { id: string; code: string };
    expect(h.code).toBe('FG-WH');
    const [r1] = await w.as('md', (c) => wh.addPlaces(c, { parentId: h.id, count: 2 })) as { id: string; code: string }[];
    expect(r1.code).toBe('FGWH-R1');
    const ks = await w.as('md', (c) => wh.addPlaces(c, { parentId: r1.id, count: 2 })) as { id: string; code: string }[];
    const ss = await w.as('md', (c) => wh.addPlaces(c, { parentId: ks[1].id, count: 3 })) as { id: string; code: string }[];
    expect(ss.map((s) => s.code)).toEqual(['FGWH-R1-K2-S1', 'FGWH-R1-K2-S2', 'FGWH-R1-K2-S3']);
    const more = await w.as('md', (c) => wh.addPlaces(c, { parentId: ks[1].id, count: 1 })) as { code: string }[];
    expect(more[0].code).toBe('FGWH-R1-K2-S4');
    await expect(w.as('md', (c) => wh.addPlaces(c, { parentId: ss[0].id, count: 1 }))).rejects.toThrow('smallest');
    await expect(w.as('sto', (c) => wh.createWarehouse(c, { siteId: w.siteId, code: 'X1', name: 'x' }))).rejects.toThrow('location.configure');
    const l = (await wh.listWarehouses(w.pool, w.actors.md.id))!;
    expect(l.rows.filter((r) => r.level === 'SHELF').length).toBe(4);
  });
  it('switching off a warehouse switches off what is inside; with owner approval on it waits for the owner', async () => {
    const h = (await w.pool.query(`SELECT * FROM location WHERE code='FG-WH'`)).rows[0];
    await w.as('md', (c) => wh.updatePlace(c, { id: h.id, expectedVersion: h.version, active: false }));
    expect((await w.pool.query(`SELECT count(*)::int n FROM location WHERE code LIKE 'FGWH-%' AND status='active'`)).rows[0].n).toBe(0);
    await gov.setOwnerApproval(w.pool, true);
    const r = await w.as('md', (c) => wh.createWarehouse(c, { siteId: w.siteId, code: 'TRIM-WH', name: 'Trims store' }));
    expect(gov.isPending(r)).toBe(true);
    await w.as('own', (c) => gov.approveChange(c, { changeId: (r as unknown as gov.Pending).changeId }));
    expect((await w.pool.query(`SELECT 1 FROM location WHERE code='TRIM-WH'`)).rowCount).toBe(1);
  });
});
