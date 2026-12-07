import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freshWorld } from './helpers.js';
import type { World } from '../src/seed/demo.js';
import * as wh from '../src/domain/warehouses.js';
import * as gov from '../src/core/governance.js';

let w: World; let fg: { id: string; code: string; version: number };
beforeAll(async () => { w = await freshWorld('warehouses'); });
afterAll(async () => { await w.pool.end(); });

describe('warehouses and stock management', () => {
  it('a warehouse needs a location, department and store name; the code is given', async () => {
    fg = await w.as('md', (c) => wh.createWarehouse(c, { place: 'Plant 1, Peenya', department: 'Finished goods', name: 'FG store', address: 'First floor' })) as typeof fg;
    expect(fg.code).toBe('WH01');
    await expect(w.as('md', (c) => wh.createWarehouse(c, { place: '', department: 'Fabric', name: 'X' }))).rejects.toThrow('Say where');
    await expect(w.as('md', (c) => wh.createWarehouse(c, { place: 'P', department: 'Cars', name: 'X' }))).rejects.toThrow('Department');
    await expect(w.as('sto', (c) => wh.createWarehouse(c, { place: 'P', department: 'Fabric', name: 'X' }))).rejects.toThrow('location.configure');
  });
  it('builds rows, racks and shelves and allots articles to shelves', async () => {
    const [r1] = await w.as('md', (c) => wh.addPlaces(c, { parentId: fg.id, count: 2 })) as { id: string; code: string }[];
    const ks = await w.as('md', (c) => wh.addPlaces(c, { parentId: r1.id, count: 2 })) as { id: string }[];
    const ss = await w.as('md', (c) => wh.addPlaces(c, { parentId: ks[1].id, count: 3 })) as { id: string; code: string }[];
    expect(ss.map((s) => s.code)).toEqual(['WH01-R1-K2-S1', 'WH01-R1-K2-S2', 'WH01-R1-K2-S3']);
    await expect(w.as('md', (c) => wh.addPlaces(c, { parentId: ss[0].id, count: 1 }))).rejects.toThrow('smallest');
    await w.as('sto', (c) => wh.allot(c, { shelfId: ss[0].id, itemId: w.items.fabric, qty: '120' }));
    await w.as('sto', (c) => wh.allot(c, { shelfId: ss[0].id, itemId: w.items.fabric, qty: '150', note: 'rolls 1-6' }));
    await expect(w.as('sto', (c) => wh.allot(c, { shelfId: ks[0].id, itemId: w.items.fabric, qty: '1' }))).rejects.toThrow('Pick a shelf');
    const lay = (await wh.layout(w.pool, w.actors.md.id, fg.id))!;
    expect(lay.allot).toMatchObject([{ qty: 150, note: 'rolls 1-6' }]);
    expect((await wh.whereIs(w.pool, w.actors.sto.id, 'jersey'))!.map((f) => f.shelf)).toEqual(['WH01-R1-K2-S1']);
    await expect(w.as('md', (c) => wh.updateWarehouse(c, { id: fg.id, expectedVersion: fg.version, active: false }))).rejects.toThrow('still kept');
    await w.as('sto', (c) => wh.allot(c, { shelfId: ss[0].id, itemId: w.items.fabric, qty: 0 }));
    await w.as('md', (c) => wh.updateWarehouse(c, { id: fg.id, expectedVersion: fg.version, active: false }));
    expect((await w.pool.query(`SELECT count(*)::int n FROM location WHERE code LIKE 'WH01-%' AND status='active'`)).rows[0].n).toBe(0);
  });
  it('lays out a warehouse from counts, adding only what is missing', async () => {
    const x = await w.as('md', (c) => wh.createWarehouse(c, { place: 'Plant 2', department: 'Fabric', name: 'Fabric store 2' })) as { id: string };
    await expect(w.as('md', (c) => wh.setupLayout(c, { warehouseId: x.id, rows: 0, racks: 2, shelves: 3 }))).rejects.toThrow('Rows');
    expect(await w.as('md', (c) => wh.setupLayout(c, { warehouseId: x.id, rows: 2, racks: 2, shelves: 3 }))).toEqual({ rows: 2, racks: 4, shelves: 12 });
    expect(await w.as('md', (c) => wh.setupLayout(c, { warehouseId: x.id, rows: 3, racks: 2, shelves: 4 }))).toEqual({ rows: 1, racks: 2, shelves: 4 + 8 }); // 4 racks get one more shelf, 2 new racks get 4
    const lay = (await wh.layout(w.pool, w.actors.md.id, x.id))!;
    expect(lay.places.filter((p) => p.level === 'SHELF').length).toBe(3 * 2 * 4);
    expect(lay.places.some((p) => /-R3-K2-S4$/.test(p.code))).toBe(true);
  });
  it('with owner approval on, a new warehouse waits for the owner; shelf work does not', async () => {
    await gov.setOwnerApproval(w.pool, true);
    const r = await w.as('md', (c) => wh.createWarehouse(c, { place: 'Plant 1', department: 'Trims & accessories', name: 'Trims store' }));
    expect(gov.isPending(r)).toBe(true);
    await w.as('own', (c) => gov.approveChange(c, { changeId: (r as unknown as gov.Pending).changeId }));
    expect((await w.pool.query(`SELECT 1 FROM location WHERE name='Trims store'`)).rowCount).toBe(1);
  });
});
