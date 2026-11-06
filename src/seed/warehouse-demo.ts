import type { World } from './demo.js';
import * as wh from '../domain/warehouses.js';

/** Browser demo only: two warehouses with rows, racks and shelves, and some articles allotted to shelves. */
export async function seedWarehouseDemo(w: World) {
  const q = async (sql: string, args: unknown[] = []) => (await w.pool.query(sql, args)).rows;
  type P = { id: string; code: string };
  const fill = async (whId: string, rows: number, racks: number, shelves: number) => {
    const out: P[] = [];
    for (const r of await w.as('md', (c) => wh.addPlaces(c, { parentId: whId, count: rows })) as P[])
      for (const k of await w.as('md', (c) => wh.addPlaces(c, { parentId: r.id, count: racks })) as P[])
        out.push(...(await w.as('md', (c) => wh.addPlaces(c, { parentId: k.id, count: shelves })) as P[]));
    return out;
  };
  const store = (await q(`SELECT id, version FROM location WHERE code='STORE-A'`))[0];
  await w.as('md', (c) => wh.updateWarehouse(c, { id: store.id, expectedVersion: store.version, name: 'Fabric store A', place: 'Plant 1, Peenya', department: 'Fabric', address: 'Ground floor, east block, Peenya Industrial Area, Bengaluru' }));
  const fabricShelves = await fill(store.id, 2, 3, 4);
  const fg = await w.as('md', (c) => wh.createWarehouse(c, { name: 'Finished goods warehouse', place: 'Plant 1, Peenya', department: 'Finished goods', address: 'First floor, packing hall' })) as P;
  const fgShelves = await fill(fg.id, 3, 2, 5);
  await w.as('md', (c) => wh.createWarehouse(c, { name: 'Trims store', place: 'Plant 1, Peenya', department: 'Trims & accessories', address: 'Ground floor, next to cutting' }));
  const mats = await q(`SELECT id FROM item WHERE kind IN ('FABRIC') AND status='active' ORDER BY code LIMIT 6`);
  for (const [k, m] of mats.entries()) await w.as('sto', (c) => wh.allot(c, { shelfId: fabricShelves[k * 2].id, itemId: m.id, qty: 120 + k * 35 }));
  const skus = await q(`SELECT item_id AS id FROM sku ORDER BY code LIMIT 8`);
  for (const [k, s] of skus.entries()) await w.as('sto', (c) => wh.allot(c, { shelfId: fgShelves[k].id, itemId: s.id, qty: 48 + k * 12 }));
}
