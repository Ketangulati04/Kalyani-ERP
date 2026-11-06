// Warehouse master: warehouses, and inside each its rows, racks in a row, and shelves in a rack.
// Each is a location (so stock can be put on a shelf); the code of a place below a warehouse is built from its parents (FG-WH / R1 / K2 / S3 → FGWH-R1-K2-S3).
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
const KIND: Record<Level, string> = { WAREHOUSE: 'STORE', ROW: 'RACK', RACK: 'RACK', SHELF: 'RACK' };

async function mayEdit(db: Db, userId: string) {
  if (!(await can(db, userId, 'location.configure', ANY)) && !(await can(db, userId, 'org.create', ANY))) throw forbidden('Not permitted: location.configure');
}

/** Every warehouse with its rows, racks and shelves, and how much stock sits in each. */
export async function listWarehouses(db: Db, userId: string) {
  if (!(await can(db, userId, 'location.configure', ANY)) && !(await can(db, userId, 'inventory.view', ANY)) && !(await can(db, userId, 'org.create', ANY))) return null;
  const rows = (await db.query(`SELECT l.id, l.site_id, l.parent_id, l.level, l.code, l.name, l.address, l.note, l.status, l.version, s.name AS site,
      (SELECT count(*) FROM stock_balance b WHERE b.location_id=l.id AND b.qty > 0)::int AS n_stock
    FROM location l JOIN site s ON s.id=l.site_id WHERE l.level IS NOT NULL ORDER BY l.code`)).rows;
  const sites = (await db.query(`SELECT id, code, name FROM site WHERE status='active' ORDER BY name`)).rows;
  return { rows, sites, edit: (await can(db, userId, 'location.configure', ANY)) || (await can(db, userId, 'org.create', ANY)) };
}

/** A new warehouse. */
async function createWarehouseNow(ctx: Ctx, i: { siteId: string; code: string; name: string; address?: string; note?: string }) {
  await mayEdit(ctx.db, ctx.actor.id);
  const code = (i.code ?? '').trim().toUpperCase(); const name = (i.name ?? '').trim();
  if (!/^[A-Z0-9][A-Z0-9-]{1,11}$/.test(code)) throw badRequest('Warehouse code: 2 to 12 capital letters, digits or dashes, like FG-WH');
  if (!name || name.length > 60) throw badRequest('Give the warehouse a name (up to 60 characters)');
  if (!(await ctx.db.query('SELECT 1 FROM site WHERE id=$1', [i.siteId])).rowCount) throw notFound('Site');
  if ((await ctx.db.query('SELECT 1 FROM location WHERE site_id=$1 AND code=$2', [i.siteId, code])).rowCount) throw badRequest(`Code ${code} is already used at this site`);
  const r = (await ctx.db.query(`INSERT INTO location(site_id, code, name, kind, level, address, note) VALUES ($1,$2,$3,'STORE','WAREHOUSE',$4,$5) RETURNING *`,
    [i.siteId, code, name, i.address?.trim() || null, i.note?.trim() || null])).rows[0];
  await audit(ctx, { action: 'warehouse.create', entityType: 'location', entityId: r.id, after: { code, name } });
  return r;
}

/** Add rows to a warehouse, racks to a row, or shelves to a rack: `count` of them, numbered on from the last one. */
async function addPlacesNow(ctx: Ctx, i: { parentId: string; count: number; namePrefix?: string }) {
  await mayEdit(ctx.db, ctx.actor.id);
  const p = (await ctx.db.query('SELECT * FROM location WHERE id=$1', [i.parentId])).rows[0];
  if (!p || !p.level) throw notFound('Place');
  const level = CHILD[p.level as Level]; if (!level) throw badRequest('A shelf is the smallest place; it holds no more places');
  const n = Math.floor(Number(i.count)); if (!(n >= 1 && n <= 50)) throw badRequest('Add 1 to 50 at a time');
  const have = (await ctx.db.query(`SELECT code FROM location WHERE parent_id=$1`, [p.id])).rows.map((r) => Number(String(r.code).split('-').pop()!.slice(1)) || 0);
  let next = have.length ? Math.max(...have) + 1 : 1;
  const base = p.level === 'WAREHOUSE' ? String(p.code).replace(/-/g, '') : p.code;
  const made = [];
  for (let k = 0; k < n; k++, next++) {
    const code = `${base}-${PREFIX[level]}${next}`;
    const name = `${(i.namePrefix ?? '').trim() || NOUN[level]} ${next}`;
    made.push((await ctx.db.query(`INSERT INTO location(site_id, code, name, kind, level, parent_id) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`, [p.site_id, code, name, KIND[level], level, p.id])).rows[0]);
  }
  await audit(ctx, { action: 'warehouse.places.add', entityType: 'location', entityId: p.id, after: { level, codes: made.map((m) => m.code) } });
  return made;
}

/** Rename a place, change its address or note, or switch it off (only when nothing is stored in it or below it). */
async function updatePlaceNow(ctx: Ctx, i: { id: string; expectedVersion: number; name?: string; address?: string | null; note?: string | null; active?: boolean }) {
  await mayEdit(ctx.db, ctx.actor.id);
  const r = (await ctx.db.query('SELECT * FROM location WHERE id=$1 FOR UPDATE', [i.id])).rows[0];
  if (!r || !r.level) throw notFound('Place');
  if (r.version !== i.expectedVersion) throw staleVersion(i.expectedVersion, r.version);
  const name = i.name === undefined ? r.name : i.name.trim();
  if (!name || name.length > 60) throw badRequest('Give it a name (up to 60 characters)');
  if (i.active === false) {
    const busy = (await ctx.db.query(`WITH RECURSIVE t AS (SELECT id FROM location WHERE id=$1 UNION ALL SELECT l.id FROM location l JOIN t ON l.parent_id=t.id)
      SELECT count(*)::int n FROM stock_balance b JOIN t ON t.id=b.location_id WHERE b.qty > 0`, [r.id])).rows[0].n;
    if (busy) throw badRequest(`Stock is still kept here (${busy} item${busy === 1 ? '' : 's'}); move it before switching this off`);
  }
  const status = i.active === undefined ? r.status : i.active ? 'active' : 'inactive';
  const u = (await ctx.db.query(`UPDATE location SET name=$2, address=$3, note=$4, status=$5, version=version+1 WHERE id=$1 RETURNING *`,
    [r.id, name, i.address === undefined ? r.address : i.address?.trim() || null, i.note === undefined ? r.note : i.note?.trim() || null, status])).rows[0];
  if (i.active !== undefined) await ctx.db.query(`WITH RECURSIVE t AS (SELECT id FROM location WHERE parent_id=$1 UNION ALL SELECT l.id FROM location l JOIN t ON l.parent_id=t.id) UPDATE location SET status=$2 WHERE id IN (SELECT id FROM t)`, [r.id, status]);
  await audit(ctx, { action: 'warehouse.update', entityType: 'location', entityId: r.id, before: { name: r.name, status: r.status }, after: { name: u.name, status: u.status } });
  return u;
}

const placeLabel = async (db: Db, id: string) => { const r = (await db.query('SELECT code, name, level FROM location WHERE id=$1', [id])).rows[0]; return r ? `${NOUN[r.level as Level] ?? 'place'} ${r.code} · ${r.name}` : 'a place'; };
export const createWarehouse = govern('warehouse.create', createWarehouseNow, async (_c, i): Promise<Meta> => ({ entityType: 'location', summary: `New warehouse ${String(i.code ?? '').toUpperCase()} · ${i.name}` }));
export const addPlaces = govern('warehouse.places.add', addPlacesNow, async (c, i): Promise<Meta> => ({ entityType: 'location', entityId: i.parentId, summary: `Add ${i.count} place${Number(i.count) === 1 ? '' : 's'} to ${await placeLabel(c.db, i.parentId)}` }));
export const updatePlace = govern('warehouse.update', updatePlaceNow, async (c, i): Promise<Meta> => ({ entityType: 'location', entityId: i.id, summary: `${i.active === false ? 'Switch off' : i.active === true ? 'Switch on' : 'Change'} ${await placeLabel(c.db, i.id)}` }));
