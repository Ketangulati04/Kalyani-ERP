import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freshWorld } from './helpers.js';
import type { World } from '../src/seed/demo.js';
import * as lv from '../src/domain/stock-levels.js';
import * as mm from '../src/domain/material-msl.js';
import { seedMastersDemo } from '../src/seed/masters-demo.js';

let w: World;
const q = async (sql: string, a: unknown[] = []) => (await w.pool.query(sql, a)).rows;
beforeAll(async () => { w = await freshWorld('matmsl'); await seedMastersDemo(w); });
afterAll(async () => { await w.pool.end(); });

describe('material MSL', () => {
  it('a colour new MSL changes the material MSL to all its colours added up', async () => {
    const base = (await q(`SELECT id, version FROM item WHERE code='LBL-001'`))[0];
    await w.as('md', (c) => lv.addColours(c, { itemId: base.id, colours: ['BLK', 'WHT'] }));
    const kids = await q(`SELECT id, version, colour_code FROM item WHERE parent_id=$1 ORDER BY colour_code`, [base.id]);
    await w.as('md', (c) => lv.setStockLevels(c, { itemId: kids[0].id, expectedVersion: kids[0].version, minStock: '300' }));
    expect(Number((await q('SELECT min_stock FROM item WHERE id=$1', [base.id]))[0].min_stock)).toBe(300);
    await w.as('md', (c) => lv.setStockLevels(c, { itemId: kids[1].id, expectedVersion: kids[1].version, minStock: '200' }));
    const b = (await q('SELECT min_stock::float AS m, msl_prev::float AS p FROM item WHERE id=$1', [base.id]))[0];
    expect(b).toEqual({ m: 500, p: 300 });
  });
  it('lists each material with its colours and the articles whose approved BOM uses it', async () => {
    const rows = (await mm.materialMsl(w.pool, w.actors.md.id))!;
    const rib = rows.find((r) => r.name === 'Rib knit 220 GSM, black')!;
    expect(rib.articles.map((a) => a.code)).toContain('BRF-01');
    const lbl = rows.find((r) => r.code === 'LBL-001')!;
    expect(lbl.colours.length).toBe(2); expect(lbl.msl).toBe(500);
  });
});
