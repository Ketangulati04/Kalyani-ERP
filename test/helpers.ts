import pg from 'pg';
import { createPool } from '../src/db/pool.js';
import { buildWorld, type World } from '../src/seed/demo.js';
import { setOwnerApproval } from '../src/core/governance.js';

const ADMIN_URL = process.env.PG_ADMIN_URL;

/** A fresh, fully-built database per test file. With PG_ADMIN_URL set it is a real PostgreSQL database;
 *  without it, an in-memory PGlite (the same engine the browser demo runs on), so tests need no Docker. */
export async function freshWorld(name: string): Promise<World> {
  if (!ADMIN_URL) {
    const { LitePool } = await import('../ui/lite-pool.js');
    const w = await buildWorld((await LitePool.create()) as unknown as Parameters<typeof buildWorld>[0]);
    await setOwnerApproval(w.pool, false); // tests switch owner approval of masters on where they test it
    return w;
  }
  const db = `erp_test_${name}`;
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${db}`);
  await admin.end();
  const pool = createPool(ADMIN_URL.replace(/\/postgres$/, `/${db}`), 20);
  const w = await buildWorld(pool);
  await setOwnerApproval(w.pool, false);
  return w;
}

export async function rejects(p: Promise<unknown>, code: string, status?: number) {
  try { await p; } catch (e) {
    const err = e as { code?: string; status?: number; message?: string };
    if (err.code !== code) throw new Error(`Expected error ${code} but got ${err.code}: ${err.message}`);
    if (status && err.status !== status) throw new Error(`Expected status ${status} got ${err.status}`);
    return err;
  }
  throw new Error(`Expected error ${code} but the command succeeded`);
}
