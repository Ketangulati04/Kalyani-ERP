// Warehouses. The master is simple: location, department, store name and address.
// Under stock management each warehouse gets rows, racks in a row and shelves in a rack, and articles are allotted to shelves with a quantity.
// Every place is a location row; a shelf's code is built from its place (WH01 / R1 / K2 / S3 → WH01-R1-K2-S3).
import type { Ctx } from '../core/command.js';
import type { Db } from '../db/pool.js';
import { can } from '../core/permissions.js';
import { audit } from '../core/audit.js';
import { badRequest, forbidden, notFound, staleVersion } from '../core/errors.js';
import { govern, type Meta } from '../core/governance.js';

const ANY = { anySite: true } as const;
export type Level = 'WAREHOUSE' | 'ROW' | 'RACK' | 'SHELF';
const CHILD: Record<Level, Level | null> = { WAREHOUSE: 'ROW', ROW: 'RACK', RACK: 'SHELF', SHELF: null };
const PREFIX: Record<Level, string> = { WAREHOUSE: '', ROW: 'R', RACK: 'K', SHELF: 'S' };
export const NOUN: Record<Level, string> = { WAREHOUSE: 'Warehouse', ROW: 'Row', RACK: 'Rack', SHELF: 'Shelf' };
export const DEPARTMENTS = ['Fabric', 'Trims & accessories', 'Packing material', 'Production (WIP)', 'Finished goods', 'Dispatch', 'General'] as const;
type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const may = async (db: Db, userId: string, p: string) => (await can(db, userId, p, ANY)) || (p === 'location.configure' && (await can(db, userId, 'org.create', ANY)));
async function must(db: Db, userId: string, p: string) { if (!(await may(db, userId, p))) throw forbidden(`Not permitted: ${p}`); }
const text = (v: string | null | undefined, max: number, what: string) => { const t = (v ?? '').trim(); if (t.length > max) throw badRequest(`${what}: up to ${max} characters`); return t || null; };

// ───────────── the warehouse master ─────────────
export type WarehouseInput = { place: string; department: string; name: string; address?: string };
function checkWh(i: Partial<WarehouseInput>) {
  if (i.name !== undefined && !(i.name ?? '').trim()) throw badRequest('Give the store a name');
  if (i.place !== undefined && !(i.place ?? '').trim()) throw badRequest('Say where the warehouse is (town, area or plant)');
  if (i.department !== undefined && !(DEPARTMENTS as readonly string[]).includes(i.department)) throw badRequest(`Department: one of ${DEPARTMENTS.join(', ')}`);
}

/** Every warehouse with how much of its layout is set up and how much is allotted to its shelves. */
export async function listWarehouses(db: Db, userId: string) {
  if (!(await may(db, userId, 'location.configure')) && !(await can(db, userId, 'inventory.view', ANY)) && !(await can(db, userId, 'item.view', ANY))) return null;
  const rows = (await db.query(`WITH RECURSIVE t AS (SELECT id, id AS wh, level FROM location WHERE level='WAREHOUSE' UNION ALL SELECT l.id, t.wh, l.level FROM location l JOIN t ON l.parent_id=t.id)
    SELECT w.id, w.code, w.name, w.place, w.department, w.address, w.status, w.version,
      (SELECT count(*) FROM t WHERE t.wh=w.id AND t.level='ROW')::int AS n_rows, (SELECT count(*) FROM t WHERE t.wh=w.id AND t.level='RACK')::int AS n_racks,
      (SELECT count(*) FROM t WHERE t.wh=w.id AND t.level='SHELF')::int AS n_shelves,
      (SELECT count(DISTINCT a.item_id) FROM shelf_allotment a JOIN t ON t.id=a.location_id WHERE t.wh=w.id)::int AS n_articles
    FROM location w WHERE w.level='WAREHOUSE' ORDER BY w.status, w.name`)).rows;
  return { rows, edit: await may(db, userId, 'location.configure'), allot: await may(db, userId, 'storage.allot') };
}

async function nextCode(db: Db) {
  const n = (await db.query(`SELECT code FROM location WHERE level='WAREHOUSE' AND code ~ '^WH[0-9]+$'`)).rows.map((r) => Number(String(r.code).slice(2)));
  return `WH${String((n.length ? Math.max(...n) : 0) + 1).padStart(2, '0')}`;
}
async function createWarehouseNow(ctx: Ctx, i: WarehouseInput) {
  await must(ctx.db, ctx.actor.id, 'location.configure');
  checkWh({ place: i.place ?? '', department: i.department, name: i.name ?? '' });
  const name = text(i.name, 60, 'Store name')!;
  if ((await ctx.db.query(`SELECT 1 FROM location WHERE level='WAREHOUSE' AND lower(name)=lower($1)`, [name])).rowCount) throw badRequest(`There is already a store called ${name}`);
  const site = (await ctx.db.query(`SELECT id FROM site WHERE status='active' ORDER BY code LIMIT 1`)).rows[0]; if (!site) throw notFound('Site');
  const r = (await ctx.db.query(`INSERT INTO location(site_id, code, name, kind, level, place, department, address) VALUES ($1,$2,$3,'STORE','WAREHOUSE',$4,$5,$6) RETURNING *`,
    [site.id, await nextCode(ctx.db), name, text(i.place, 80, 'Location'), i.department, text(i.address, 200, 'Address')])).rows[0];
  await audit(ctx, { action: 'warehouse.create', entityType: 'location', entityId: r.id, after: { code: r.code, name, place: r.place, department: r.department } });
  return r;
}
async function updateWarehouseNow(ctx: Ctx, i: Partial<WarehouseInput> & { id: string; expectedVersion: number; active?: boolean }) {
  await must(ctx.db, ctx.actor.id, 'location.configure');
  const r = (await ctx.db.query(`SELECT * FROM location WHERE id=$1 AND level='WAREHOUSE' FOR UPDATE`, [i.id])).rows[0];
  if (!r) throw notFound('Warehouse');
  if (r.version !== i.expectedVersion) throw staleVersion(i.expectedVersion, r.version);
  checkWh(i);
  if (i.active === false) await mustBeEmpty(ctx.db, r.id);
  const status = i.active === undefined ? r.status : i.active ? 'active' : 'inactive';
  const u = (await ctx.db.query(`UPDATE location SET name=$2, place=$3, department=$4, address=$5, status=$6, version=version+1 WHERE id=$1 RETURNING *`,
    [r.id, i.name === undefined ? r.name : text(i.name, 60, 'Store name'), i.place === undefined ? r.place : text(i.place, 80, 'Location'), i.department ?? r.department, i.address === undefined ? r.address : text(i.address, 200, 'Address'), status])).rows[0];
  if (i.active !== undefined) await ctx.db.query(`WITH RECURSIVE t AS (SELECT id FROM location WHERE parent_id=$1 UNION ALL SELECT l.id FROM location l JOIN t ON l.parent_id=t.id) UPDATE location SET status=$2 WHERE id IN (SELECT id FROM t)`, [r.id, status]);
  await audit(ctx, { action: 'warehouse.update', entityType: 'location', entityId: r.id, before: { name: r.name, place: r.place, department: r.department, address: r.address, status: r.status }, after: { name: u.name, place: u.place, department: u.department, address: u.address, status: u.status } });
  return u;
}
async function mustBeEmpty(db: Db, id: string) {
  const n = (await db.query(`WITH RECURSIVE t AS (SELECT id FROM location WHERE id=$1 UNION ALL SELECT l.id FROM location l JOIN t ON l.parent_id=t.id)
    SELECT (SELECT count(*) FROM shelf_allotment a JOIN t ON t.id=a.location_id) + (SELECT count(*) FROM stock_balance b JOIN t ON t.id=b.location_id WHERE b.qty > 0) AS n`, [id])).rows[0].n;
  if (Number(n)) throw badRequest('Articles are still kept here; move them before switching this off');
}

// ───────────── stock management: layout ─────────────
/** One warehouse's rows, racks and shelves, with what is allotted to each shelf. */
export async function layout(db: Db, userId: string, warehouseId: string) {
  if (!(await listWarehouses(db, userId))) return null;
  const places = (await db.query(`WITH RECURSIVE t AS (SELECT * FROM location WHERE id=$1 UNION ALL SELECT l.* FROM location l JOIN t ON l.parent_id=t.id)
    SELECT id, parent_id, level, code, name, status, version FROM t ORDER BY code`, [warehouseId])).rows as Row[];
  if (!places.length) throw notFound('Warehouse');
  const allot = (await db.query(`SELECT a.id, a.location_id, a.item_id, a.qty::float AS qty, a.note, a.updated_at, i.code, i.name, i.stock_unit AS unit, i.kind, u.display_name AS who
    FROM shelf_allotment a JOIN item i ON i.id=a.item_id JOIN app_user u ON u.id=a.updated_by WHERE a.location_id = ANY($1::uuid[]) ORDER BY i.code`, [places.map((p) => p.id)])).rows as Row[];
  return { places, allot };
}

/** Add rows to a warehouse, racks to a row, or shelves to a rack: `count` of them, numbered on from the last one. */
export async function addPlaces(ctx: Ctx, i: { parentId: string; count: number }) {
  await must(ctx.db, ctx.actor.id, 'location.configure');
  const p = (await ctx.db.query('SELECT * FROM location WHERE id=$1', [i.parentId])).rows[0];
  if (!p || !p.level) throw notFound('Place');
  const level = CHILD[p.level as Level]; if (!level) throw badRequest('A shelf is the smallest place; it holds no more places');
  const n = Math.floor(Number(i.count)); if (!(n >= 1 && n <= 50)) throw badRequest('Add 1 to 50 at a time');
  const have = (await ctx.db.query(`SELECT code FROM location WHERE parent_id=$1`, [p.id])).rows.map((r) => Number(String(r.code).split('-').pop()!.slice(1)) || 0);
  let next = have.length ? Math.max(...have) + 1 : 1;
  const base = p.level === 'WAREHOUSE' ? String(p.code).replace(/-/g, '') : p.code;
  const made = [];
  for (let k = 0; k < n; k++, next++)
    made.push((await ctx.db.query(`INSERT INTO location(site_id, code, name, kind, level, parent_id) VALUES ($1,$2,$3,'RACK',$4,$5) RETURNING *`, [p.site_id, `${base}-${PREFIX[level]}${next}`, `${NOUN[level]} ${next}`, level, p.id])).rows[0]);
  await audit(ctx, { action: 'warehouse.places.add', entityType: 'location', entityId: p.id, after: { level, codes: made.map((m) => m.code) } });
  return made;
}

/**
 * Lay out a warehouse from counts: this many rows, racks in each row and shelves in each rack. Only what is missing is added
 * (numbered on from the last one); nothing is removed, so shelves with material on them are never touched.
 */
export async function setupLayout(ctx: Ctx, i: { warehouseId: string; rows: number; racks: number; shelves: number }) {
  await must(ctx.db, ctx.actor.id, 'location.configure');
  const w = (await ctx.db.query(`SELECT id FROM location WHERE id=$1 AND level='WAREHOUSE'`, [i.warehouseId])).rows[0];
  if (!w) throw notFound('Warehouse');
  for (const [v, what] of [[i.rows, 'Rows'], [i.racks, 'Racks in each row'], [i.shelves, 'Shelves in each rack']] as const)
    if (!(Number.isInteger(Number(v)) && Number(v) >= 1 && Number(v) <= 50)) throw badRequest(`${what}: 1 to 50`);
  const kids = async (id: string) => (await ctx.db.query(`SELECT id FROM location WHERE parent_id=$1 AND status='active' ORDER BY code`, [id])).rows.map((r) => r.id as string);
  const fill = async (id: string, n: number) => { const have = await kids(id); if (have.length < n) await addPlaces(ctx, { parentId: id, count: n - have.length }); return (await kids(id)).length - have.length; };
  const added = { rows: await fill(w.id, Number(i.rows)), racks: 0, shelves: 0 };
  for (const r of await kids(w.id)) { added.racks += await fill(r, Number(i.racks)); for (const k of await kids(r)) added.shelves += await fill(k, Number(i.shelves)); }
  await audit(ctx, { action: 'warehouse.layout', entityType: 'location', entityId: w.id, after: { rows: i.rows, racks: i.racks, shelves: i.shelves, added } });
  return added;
}

/** Rename a row, rack or shelf, or switch it off (only when nothing is kept in it). */
export async function updatePlace(ctx: Ctx, i: { id: string; expectedVersion: number; name?: string; active?: boolean }) {
  await must(ctx.db, ctx.actor.id, 'location.configure');
  const r = (await ctx.db.query(`SELECT * FROM location WHERE id=$1 AND level IN ('ROW','RACK','SHELF') FOR UPDATE`, [i.id])).rows[0];
  if (!r) throw notFound('Place');
  if (r.version !== i.expectedVersion) throw staleVersion(i.expectedVersion, r.version);
  const name = i.name === undefined ? r.name : text(i.name, 40, 'Name'); if (!name) throw badRequest('Give it a name');
  if (i.active === false) await mustBeEmpty(ctx.db, r.id);
  const status = i.active === undefined ? r.status : i.active ? 'active' : 'inactive';
  const u = (await ctx.db.query(`UPDATE location SET name=$2, status=$3, version=version+1 WHERE id=$1 RETURNING *`, [r.id, name, status])).rows[0];
  if (i.active !== undefined) await ctx.db.query(`WITH RECURSIVE t AS (SELECT id FROM location WHERE parent_id=$1 UNION ALL SELECT l.id FROM location l JOIN t ON l.parent_id=t.id) UPDATE location SET status=$2 WHERE id IN (SELECT id FROM t)`, [r.id, status]);
  await audit(ctx, { action: 'warehouse.place.update', entityType: 'location', entityId: r.id, before: { name: r.name, status: r.status }, after: { name, status } });
  return u;
}

// ───────────── stock management: articles on shelves ─────────────
/** Set how much of an article is kept on a shelf (0 takes it off the shelf). */
export async function allot(ctx: Ctx, i: { shelfId: string; itemId: string; qty: string | number; note?: string }) {
  await must(ctx.db, ctx.actor.id, 'storage.allot');
  const s = (await ctx.db.query(`SELECT * FROM location WHERE id=$1`, [i.shelfId])).rows[0];
  if (!s || s.level !== 'SHELF') throw badRequest('Pick a shelf');
  if (s.status !== 'active') throw badRequest('This shelf is switched off');
  const it = (await ctx.db.query(`SELECT id, code, status FROM item WHERE id=$1`, [i.itemId])).rows[0]; if (!it) throw notFound('Article');
  const q = Number(i.qty); if (!(q >= 0) || !Number.isFinite(q)) throw badRequest('Quantity: 0 or more');
  const before = (await ctx.db.query(`SELECT qty::float AS qty FROM shelf_allotment WHERE location_id=$1 AND item_id=$2`, [s.id, it.id])).rows[0]?.qty ?? 0;
  if (q === 0) await ctx.db.query(`DELETE FROM shelf_allotment WHERE location_id=$1 AND item_id=$2`, [s.id, it.id]);
  else await ctx.db.query(`INSERT INTO shelf_allotment(location_id, item_id, qty, note, updated_by) VALUES ($1,$2,$3,$4,$5)
      ON CONFLICT (location_id, item_id) DO UPDATE SET qty=EXCLUDED.qty, note=EXCLUDED.note, updated_by=EXCLUDED.updated_by, updated_at=now()`, [s.id, it.id, q, text(i.note, 120, 'Note'), ctx.actor.id]);
  await audit(ctx, { action: 'storage.allot', entityType: 'location', entityId: s.id, before: { item: it.code, qty: before }, after: { item: it.code, qty: q } });
  return { shelf: s.code, item: it.code, qty: q };
}

/** Where an article is kept: every shelf it is allotted to, in every warehouse. */
export async function whereIs(db: Db, userId: string, q: string) {
  if (!(await listWarehouses(db, userId))) return null;
  const like = `%${q.trim()}%`; if (q.trim().length < 2) return [];
  return (await db.query(`WITH RECURSIVE up AS (SELECT a.id AS aid, l.id, l.parent_id, l.level, l.name, l.code FROM shelf_allotment a JOIN location l ON l.id=a.location_id
      UNION ALL SELECT up.aid, p.id, p.parent_id, p.level, p.name, p.code FROM up JOIN location p ON p.id=up.parent_id)
    SELECT a.id, i.code, i.name, i.stock_unit AS unit, a.qty::float AS qty, s.code AS shelf, (SELECT name FROM up WHERE up.aid=a.id AND up.level='WAREHOUSE') AS warehouse,
           (SELECT id FROM up WHERE up.aid=a.id AND up.level='WAREHOUSE') AS warehouse_id
      FROM shelf_allotment a JOIN item i ON i.id=a.item_id JOIN location s ON s.id=a.location_id WHERE i.code ILIKE $1 OR i.name ILIKE $1 ORDER BY i.code, s.code LIMIT 100`, [like])).rows;
}

/** Articles that can go on a shelf: materials (and their colours) and finished-goods SKUs. */
export async function allotable(db: Db) {
  return (await db.query(`SELECT id, code, name, stock_unit AS unit, kind FROM item WHERE status IN ('active','submitted','draft') ORDER BY (kind='FG'), code`)).rows;
}

// owner approval for the warehouse master (the layout and allotments are day-to-day work and need none)
const whLabel = async (db: Db, id: string) => { const r = (await db.query('SELECT code, name FROM location WHERE id=$1', [id])).rows[0]; return r ? `${r.code} · ${r.name}` : 'a warehouse'; };
export const createWarehouse = govern('warehouse.create', createWarehouseNow, async (_c, i): Promise<Meta> => ({ entityType: 'location', summary: `New warehouse ${i.name} (${i.department}, ${i.place})` }));
export const updateWarehouse = govern('warehouse.update', updateWarehouseNow, async (c, i): Promise<Meta> => ({ entityType: 'location', entityId: i.id, summary: `${i.active === false ? 'Switch off' : i.active === true ? 'Switch on' : 'Change'} warehouse ${await whLabel(c.db, i.id)}` }));
