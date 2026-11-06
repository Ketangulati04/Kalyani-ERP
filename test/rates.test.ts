import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freshWorld } from './helpers.js';
import type { World } from '../src/seed/demo.js';
import * as masters from '../src/domain/masters.js';
import * as rates from '../src/domain/rates.js';
import * as md from '../src/domain/master-data.js';
import * as lv from '../src/domain/stock-levels.js';
import * as po from '../src/domain/po.js';
import { seedMastersDemo } from '../src/seed/masters-demo.js';

async function rejects(p: Promise<unknown>, part: string) {
  try { await p; } catch (e) {
    const err = e as { code?: string; message?: string };
    if (err.code === part || (err.message ?? '').toLowerCase().includes(part.toLowerCase())) return err;
    throw new Error(`Expected "${part}" but got ${err.code}: ${err.message}`);
  }
  throw new Error(`Expected a refusal containing "${part}" but it succeeded`);
}
let w: World; let base: string; const col: Record<string, string> = {}; let anand: string; let shakti: string;
const uid = (u: string) => w.actors[u].id;
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const propose = (who: string, i: Parameters<typeof masters.proposeRate>[1]) => w.as(who, (c) => masters.proposeRate(c, i));
const approve = (id: string) => w.as('com', (c) => masters.approveRate(c, { rateId: id }));

beforeAll(async () => {
  w = await freshWorld('rates'); await seedMastersDemo(w);
  const t = (await w.pool.query(`SELECT id FROM material_type WHERE code='ELASTIC'`)).rows[0].id;
  const b = await w.as('md', (c) => md.createMaterial(c, { typeId: t, name: 'Cotton tape 10mm', attributes: { width: 10 } }));
  const s = await w.as('md', (c) => masters.submitItem(c, { itemId: b.id, expectedVersion: b.version }));
  await w.as('eng', (c) => masters.approveItem(c, { itemId: b.id, expectedVersion: s.version }));
  await w.as('md', (c) => lv.addColours(c, { itemId: b.id, colours: ['BLK', 'WHT'] }));
  base = b.id; for (const r of (await w.pool.query('SELECT id, colour_code FROM item WHERE parent_id=$1', [b.id])).rows) col[r.colour_code] = r.id;
  anand = (await w.pool.query(`SELECT id FROM partner WHERE name='Anand Elastics'`)).rows[0].id;
  shakti = (await w.pool.query(`SELECT id FROM partner WHERE name='Shakti Dyeing and Processing'`)).rows[0].id;
});
afterAll(async () => { await w.pool.end(); });

describe('vendor rates: purchase and job work, by material or colour, by date', () => {
  it('checks the vendor kind, the process, the rate and the dates', async () => {
    await rejects(propose('buy', { partnerId: shakti, itemId: base, rate: '3', effectiveFrom: '2026-01-01' }), 'not a purchase vendor');
    await rejects(propose('buy', { kind: 'job', partnerId: anand, itemId: base, rate: '3', effectiveFrom: '2026-01-01', process: 'Dyeing' }), 'not a sub-contracting vendor');
    await rejects(propose('buy', { kind: 'job', partnerId: shakti, itemId: base, rate: '3', effectiveFrom: '2026-01-01' }), 'Name the process');
    await rejects(propose('buy', { partnerId: anand, itemId: base, rate: 'abc', effectiveFrom: '2026-01-01' }), 'Rate');
    await rejects(propose('buy', { partnerId: anand, itemId: base, rate: '3', effectiveFrom: '2026-05-01', effectiveTo: '2026-04-01' }), 'ends before it starts');
  });
  it('a colour uses its own rate if it has one, otherwise the base material\'s', async () => {
    const rb = await propose('buy', { partnerId: anand, itemId: base, rate: '2.5000', effectiveFrom: '2026-01-01' });
    await rejects(w.as('buy', (c) => masters.approveRate(c, { rateId: rb.id })), 'FORBIDDEN');       // not the proposer, and not a buyer
    await approve(rb.id);
    const rk = await propose('own', { partnerId: anand, itemId: col.BLK, rate: '2.9000', effectiveFrom: '2026-01-01', quoteRef: 'Q-114' }); // the owner can propose
    await approve(rk.id);
    expect((await masters.currentRate(w.pool, anand, col.BLK, '10'))!.rate).toBe('2.9000');
    expect((await masters.currentRate(w.pool, anand, col.WHT, '10'))!.rate).toBe('2.5000');           // white has none: the base's
    expect(await po.pricedItems(w.pool, uid('buy'), anand)).toEqual(expect.arrayContaining([base, col.BLK, col.WHT]));
    const p = await w.as('buy', (c) => po.createPO(c, { siteId: w.siteId, partnerId: anand, lines: [{ itemId: col.BLK, qty: '100' }, { itemId: col.WHT, qty: '100' }] }));
    expect((await w.pool.query('SELECT rate::text FROM po_line WHERE po_id=$1 ORDER BY line_no', [p.id])).rows.map((r) => r.rate)).toEqual(['2.9000', '2.5000']);
  });
  it('job-work rates are per process; a newer rate ends only the same kind of rate', async () => {
    const fab = w.items.fabric;
    const d1 = await propose('buy', { kind: 'job', partnerId: shakti, itemId: fab, process: 'Dyeing', rate: '18', effectiveFrom: '2026-01-01' }); await approve(d1.id);
    const c1 = await propose('buy', { kind: 'job', partnerId: shakti, itemId: fab, process: 'Compacting', rate: '4', effectiveFrom: '2026-01-01' }); await approve(c1.id);
    const d2 = await propose('buy', { kind: 'job', partnerId: shakti, itemId: fab, process: 'Dyeing', rate: '20', effectiveFrom: '2026-06-01' }); await approve(d2.id);
    const all = await rates.listRates(w.pool, uid('buy'), { partnerId: shakti, on: '2026-07-01' });
    const by = (id: string) => all!.find((r) => r.id === id)!;
    expect(by(d1.id)).toMatchObject({ status: 'superseded', effective_to: '2026-05-31', in_force: false });
    expect(by(c1.id)).toMatchObject({ status: 'approved', in_force: true });                           // compacting is untouched
    expect(by(d2.id)).toMatchObject({ in_force: true, kind: 'job', process: 'Dyeing' });
    expect((await masters.currentRate(w.pool, shakti, fab, '1', '2026-03-01', 'job', 'Dyeing'))!.rate).toBe('18.0000');
    expect((await masters.currentRate(w.pool, shakti, fab, '1', '2026-07-01', 'job', 'Dyeing'))!.rate).toBe('20.0000');
    expect(await masters.currentRate(w.pool, shakti, fab, '1', '2026-07-01')).toBeNull();              // no purchase rate from a dyer
    expect((await rates.listRates(w.pool, uid('buy'), { kind: 'job', on: '2026-07-01', status: 'in_force' }))!.length).toBe(2);
  });
  it('the quotation image or PDF is attached to the rate', async () => {
    const r = (await rates.listRates(w.pool, uid('buy'), { itemId: col.BLK }))![0];
    await rejects(w.as('buy', (c) => rates.attachQuote(c, { rateId: r.id, fileName: 'q.exe', mime: 'application/x-msdownload', dataBase64: PNG })), 'JPG, PNG');
    await rejects(w.as('buy', (c) => rates.attachQuote(c, { rateId: r.id, fileName: 'big.png', mime: 'image/png', dataBase64: 'A'.repeat(4_300_000) })), 'over 3 MB');
    await rejects(w.as('sto', (c) => rates.attachQuote(c, { rateId: r.id, fileName: 'q.png', mime: 'image/png', dataBase64: PNG })), 'rate.propose');
    const d = await w.as('buy', (c) => rates.attachQuote(c, { rateId: r.id, fileName: 'anand-quote.png', mime: 'image/png', dataBase64: 'data:image/png;base64,' + PNG }));
    expect(d).toMatchObject({ file_name: 'anand-quote.png', mime: 'image/png' });
    const again = (await rates.listRates(w.pool, uid('buy'), { itemId: col.BLK }))![0];
    expect(again.docs).toHaveLength(1); expect(again.quote_ref).toBe('Q-114');
    expect((await rates.getQuote(w.pool, uid('buy'), d.id)).data).toBe(PNG);
    expect((await w.pool.query(`SELECT 1 FROM audit_log WHERE action='rate.quote' AND entity_id=$1`, [r.id])).rowCount).toBe(1);
  });
});
