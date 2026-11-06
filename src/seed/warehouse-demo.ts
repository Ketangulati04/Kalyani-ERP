import type { World } from './demo.js';
import * as wh from '../domain/warehouses.js';

/** Browser demo only: rows, racks and shelves in fabric store A, and a finished-goods warehouse. */
export async function seedWarehouseDemo(w: World) {
  const q = async (sql: string, args: unknown[] = []) => (await w.pool.query(sql, args)).rows;
  const fill = async (whId: string, rows: number, racks: number, shelves: number) => {
    const rs = await w.as('md', (c) => wh.addPlaces(c, { parentId: whId, count: rows })) as { id: string }[];
    for (const r of rs) {
      const ks = await w.as('md', (c) => wh.addPlaces(c, { parentId: r.id, count: racks })) as { id: string }[];
      for (const k of ks) await w.as('md', (c) => wh.addPlaces(c, { parentId: k.id, count: shelves }));
    }
  };
  const store = (await q(`SELECT id FROM location WHERE code='STORE-A'`))[0].id;
  await q(`UPDATE location SET address='Ground floor, east block', note='Knitted and woven fabric rolls' WHERE id=$1`, [store]);
  await fill(store, 2, 3, 4);
  const fg = await w.as('md', (c) => wh.createWarehouse(c, { siteId: w.siteId, code: 'FG-WH', name: 'Finished goods warehouse', address: 'First floor, packing hall', note: 'Boxed garments ready for dispatch' })) as { id: string };
  await fill(fg.id, 3, 2, 5);
}
