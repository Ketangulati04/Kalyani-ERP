import type { World } from './demo.js';
import * as wh from '../domain/warehouses.js';
import * as po from '../domain/po.js';
import * as rcv from '../domain/receipt.js';
import * as qc from '../domain/qc.js';
import * as lv from '../domain/stock-levels.js';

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

/** Browser demo only: knit fabric bought and kept in KG. One roll measured at quality (width and GSM → metres), two waiting to be measured. */
export async function seedKnitRolls(w: World) {
  const q = async (sql: string, args: unknown[] = []) => (await w.pool.query(sql, args)).rows;
  const jersey = (await q(`SELECT id FROM item WHERE name LIKE 'Cotton lycra jersey 200 GSM%'`))[0].id;
  const ver = async (db: { query: (s: string, a?: unknown[]) => Promise<{ rows: { version: number }[] }> }, t: string, id: string) => (await db.query(`SELECT version FROM ${t} WHERE id=$1`, [id])).rows[0].version;
  const p = await w.as('buy', (c) => po.createPO(c, { siteId: w.siteId, partnerId: w.vendorId, lines: [{ itemId: jersey, qty: '75', rate: '420' }] }));
  const s = await w.as('buy', (c) => po.submitPO(c, { poId: p.id, expectedVersion: p.version }));
  const a = await w.as('com', (c) => po.approvePO(c, { poId: p.id, expectedVersion: s.version }));
  await w.as('com', (c) => po.releasePO(c, { poId: p.id, expectedVersion: a.version }));
  const line = (await q('SELECT id FROM po_line WHERE po_id=$1', [p.id]))[0].id;
  const rec = await w.as('sto', (c) => rcv.postReceipt(c, { siteId: w.siteId, partnerId: w.vendorId, poId: p.id, challanNo: 'SRT-2291', lines: [{ poLineId: line, itemId: jersey, qty: '25.4' }, { poLineId: line, itemId: jersey, qty: '24.8' }, { poLineId: line, itemId: jersey, qty: '24.6' }] }));
  const first = rec.lines[0];
  await w.as('qci', (c) => qc.startInspection(c, { inspectionId: first.inspectionId }));
  await w.as('qci', async (c) => qc.submitInspection(c, { inspectionId: first.inspectionId, expectedVersion: await ver(c.db, 'qc_inspection', first.inspectionId), inspectedQty: '2', recommendAccept: '25.4', recommendReject: '0', rollWidth: '178', rollGsm: '205' }));
  await w.as('qcm', async (c) => qc.dispositionInspection(c, { inspectionId: first.inspectionId, expectedVersion: await ver(c.db, 'qc_inspection', first.inspectionId), acceptQty: '25.4', rejectQty: '0' }));
}

/** Browser demo only: levels for whole material types and for the SKUs of two articles. */
export async function seedMoreLevels(w: World) {
  const q = async (sql: string, args: unknown[] = []) => (await w.pool.query(sql, args)).rows;
  for (const [code, msl, rl, rq] of [['KNIT', '1000', '1500', '2000'], ['KNITKG', '150', '250', '300'], ['ELASTIC', '2000', '3000', '5000'], ['THREAD', '20', '30', '50'], ['CUP', '1000', '2000', '4000']] as const) {
    const t = (await q('SELECT id FROM material_type WHERE code=$1', [code]))[0]; if (!t) continue;
    await w.as('md', (c) => lv.setTypeLevels(c, { typeId: t.id, minStock: msl, reorderLevel: rl, reorderQty: rq }));
  }
  const skus = await q(`SELECT i.id, i.version FROM sku k JOIN item i ON i.id=k.item_id JOIN product_style s ON s.id=k.style_id WHERE s.combo_of IS NULL ORDER BY s.code, k.colour_code, k.size LIMIT 14`);
  for (const [n, k] of skus.entries()) await w.as('md', (c) => lv.setStockLevels(c, { itemId: k.id, expectedVersion: k.version, minStock: String(24 + (n % 3) * 12), reorderLevel: String(48 + (n % 3) * 24), reorderQty: '120' }));
}
