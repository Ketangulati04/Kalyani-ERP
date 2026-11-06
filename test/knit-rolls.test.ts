import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freshWorld } from './helpers.js';
import type { World } from '../src/seed/demo.js';
import { seedMastersDemo } from '../src/seed/masters-demo.js';
import { seedKnitRolls } from '../src/seed/warehouse-demo.js';
import { rollMetres } from '../src/domain/master-data.js';
import * as qc from '../src/domain/qc.js';
import * as q from '../src/domain/queries.js';

let w: World;
beforeAll(async () => { w = await freshWorld('knitrolls'); await seedMastersDemo(w); await seedKnitRolls(w); }, 240000);
afterAll(async () => { await w.pool.end(); });

describe('knit fabric kept in KG, metres from each roll', () => {
  it('uses metres = kg × 1000 ÷ (GSM × width in m)', () => {
    expect(rollMetres(25, 200, 180)).toBe(69.44);
    expect(rollMetres(1, 180, 160)).toBe(3.47);
  });
  it('quality must measure width and GSM; the roll then shows its metres', async () => {
    const list = await qc.listInspections(w.pool, w.actors.qci.id);
    const done = list.find((i) => i.roll)!;
    expect(done.roll).toMatchObject({ width_cm: 178, gsm: 205, metres: 69.61 });
    const open = list.find((i) => !i.roll && i.status === 'pending' && i.unit === 'KG')!;
    await w.as('qci', (c) => qc.startInspection(c, { inspectionId: open.id }));
    await expect(w.as('qci', (c) => qc.submitInspection(c, { inspectionId: open.id, expectedVersion: 2, inspectedQty: '1', recommendAccept: '24', recommendReject: '0' }))).rejects.toThrow('Measure the roll');
    const r = await w.as('qci', (c) => qc.submitInspection(c, { inspectionId: open.id, expectedVersion: 2, inspectedQty: '1', recommendAccept: '24', recommendReject: '0', rollWidth: '180', rollGsm: '200' }));
    expect(r.roll!.metres).toBe(rollMetres(Number(open.qty), 200, 180));
    const s = (await q.stockSummary(w.pool, w.actors.inv.id)).find((x) => x.roll?.gsm === 205);
    expect(s?.roll?.metres_per_kg).toBeCloseTo(2.74, 2);
  });
});
