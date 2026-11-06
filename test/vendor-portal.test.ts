import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freshWorld } from './helpers.js';
import type { World } from '../src/seed/demo.js';
import * as vp from '../src/domain/vendor-portal.js';
import * as po from '../src/domain/po.js';
import * as masters from '../src/domain/masters.js';
import { seedMastersDemo } from '../src/seed/masters-demo.js';

async function rejects(p: Promise<unknown>, part: string) {
  try { await p; } catch (e) {
    const err = e as { code?: string; message?: string };
    if (err.code === part || (err.message ?? '').toLowerCase().includes(part.toLowerCase())) return err;
    throw new Error(`Expected "${part}" but got ${err.code}: ${err.message}`);
  }
  throw new Error(`Expected a refusal containing "${part}" but it succeeded`);
}
let w: World; let sunrise: string; let shakti: string; let poId: string; let poNo: string; let draftId: string;
const uid = (u: string) => w.actors[u].id;
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

beforeAll(async () => {
  w = await freshWorld('vendorapp'); await seedMastersDemo(w);
  sunrise = w.vendorId; shakti = (await w.pool.query(`SELECT id FROM partner WHERE name='Shakti Dyeing and Processing'`)).rows[0].id;
  for (const [u, pid, name] of [['sunrise', sunrise, 'S. Gowda'], ['shakti', shakti, 'R. Senthil']] as const) {
    const user = await w.as('admin', (c) => vp.addVendorUser(c, { partnerId: pid, username: u, displayName: name, password: 'Demo-Passw0rd!' }));
    w.actors[u] = { id: user.id, username: u };
  }
  const p = await w.as('buy', (c) => po.createPO(c, { siteId: w.siteId, partnerId: sunrise, lines: [{ itemId: w.items.fabric, qty: '300', rate: '250', dueDate: '2026-12-10' }] }));
  const s = await w.as('buy', (c) => po.submitPO(c, { poId: p.id, expectedVersion: p.version }));
  const a = await w.as('com', (c) => po.approvePO(c, { poId: p.id, expectedVersion: s.version }));
  await w.as('com', (c) => po.releasePO(c, { poId: p.id, expectedVersion: a.version }));
  poId = p.id; poNo = p.number;
  draftId = (await w.as('buy', (c) => po.createPO(c, { siteId: w.siteId, partnerId: sunrise, lines: [{ itemId: w.items.fabric, qty: '50', rate: '250' }] }))).id;
});
afterAll(async () => { await w.pool.end(); });

describe('vendor app: a vendor sees only its own company', () => {
  it('lists its released orders, not drafts, and nothing of other vendors or the company', async () => {
    const mine = await vp.vendorOrders(w.pool, uid('sunrise'));
    expect(mine.map((o) => o.id)).toContain(poId); expect(mine.map((o) => o.id)).not.toContain(draftId);
    expect(await vp.vendorOrders(w.pool, uid('shakti'))).toEqual([]);
    expect(await po.listPOs(w.pool, uid('sunrise'))).toEqual([]);                                  // the company's order list shows a vendor nothing
    await rejects(w.as('shakti', (c) => vp.acceptPO(c, { poId })), 'not found');
    await rejects(vp.vendorOrders(w.pool, uid('buy')), 'vendor.portal');                          // the company uses the inbox instead
    expect((await vp.vendorOrders(w.pool, uid('buy'), sunrise)).length).toBeGreaterThan(0);
  });
  it('accepts an order with promised delivery dates, then posts updates and marks it dispatched', async () => {
    const line = (await w.pool.query('SELECT id FROM po_line WHERE po_id=$1', [poId])).rows[0].id;
    const a = await w.as('sunrise', (c) => vp.acceptPO(c, { poId, dates: [{ lineId: line, date: '2026-12-08' }], note: 'Will dye this week' }));
    expect(a).toMatchObject({ status: 'acknowledged', dates: [{ line: 1, from: null, to: '2026-12-08' }] });
    await rejects(w.as('sunrise', (c) => vp.acceptPO(c, { poId })), 'already accepted');
    await rejects(w.as('sunrise', (c) => vp.postOrderUpdate(c, { poId })), 'Write an update');
    const u = await w.as('sunrise', (c) => vp.postOrderUpdate(c, { poId, dates: [{ lineId: line, date: '2026-12-12' }], note: 'Dye house delay' }));
    expect(u.kind).toBe('dates');
    expect((await w.as('sunrise', (c) => vp.postOrderUpdate(c, { poId, dispatched: true, note: 'Sent by road, LR 7731' }))).kind).toBe('dispatched');
    const o = (await vp.vendorOrders(w.pool, uid('sunrise'))).find((x) => x.id === poId)!;
    expect(o.lines[0].promised_date).toBe('2026-12-12'); expect(o.updates.map((x: { kind: string }) => x.kind)).toEqual(['dispatched', 'dates', 'accepted']);
    expect((await w.pool.query('SELECT status FROM purchase_order WHERE id=$1', [poId])).rows[0].status).toBe('acknowledged');
    const ib = (await vp.inbox(w.pool, uid('buy')))!;
    expect(ib.vendors.find((v) => v.id === sunrise)!.updates).toBe(3);
    await w.as('buy', (c) => vp.markUpdatesSeen(c));
    expect((await vp.inbox(w.pool, uid('buy')))!.vendors.find((v) => v.id === sunrise)!.updates).toBe(0);
  });
  it('shows its materials and prices, and asks for a price change that the company approves', async () => {
    const m = await vp.vendorMaterials(w.pool, uid('sunrise'));
    const fab = m.find((x) => x.item_id === w.items.fabric)!;
    expect(fab).toMatchObject({ kind: 'purchase', current_rate: '250.0000', pending: null });
    await rejects(w.as('sunrise', (c) => vp.requestPrice(c, { itemId: w.items.fabric, rate: '262', effectiveFrom: '2026-12-01', reason: '' })), 'Say why');
    const r = await w.as('sunrise', (c) => vp.requestPrice(c, { itemId: w.items.fabric, rate: '262', effectiveFrom: '2026-12-01', reason: 'Yarn price up 5%', quote: { fileName: 'q.png', mime: 'image/png', dataBase64: PNG } }));
    expect(r).toMatchObject({ status: 'proposed', rate: '262.0000' });
    await rejects(w.as('sunrise', (c) => vp.requestPrice(c, { itemId: w.items.fabric, rate: '263', effectiveFrom: '2026-12-01', reason: 'again' })), 'already waiting');
    expect((await vp.vendorMaterials(w.pool, uid('sunrise'))).find((x) => x.item_id === w.items.fabric)!.pending).toMatchObject({ rate: '262.0000' });
    await rejects(w.as('sunrise', (c) => masters.approveRate(c, { rateId: r.id })), 'Not permitted');
    expect((await w.as('com', (c) => masters.approveRate(c, { rateId: r.id }))).status).toBe('approved');
    expect((await w.pool.query('SELECT count(*)::int n FROM rate_document WHERE rate_id=$1', [r.id])).rows[0].n).toBe(1);
  });
  it('tells the company about a lab dip parcel; the company receives and answers it', async () => {
    const pc = await w.as('shakti', (c) => vp.sendParcel(c, { purpose: 'lab_dip', courier: 'DTDC', trackingNo: 'D1234567', sentOn: '2026-11-05', description: 'Lab dips for navy, 3 shades', colour: 'Navy', photo: { mime: 'image/png', dataBase64: PNG } }));
    expect(pc.number).toMatch(/^PCL-/);
    expect((await vp.listParcels(w.pool, uid('sunrise')))).toEqual([]);                          // not another vendor's
    await rejects(w.as('shakti', (c) => vp.decideParcel(c, { parcelId: pc.id, decision: 'approved' })), 'vendor.inbox');
    await w.as('qcm', (c) => vp.receiveParcel(c, { parcelId: pc.id }));
    await rejects(w.as('qcm', (c) => vp.decideParcel(c, { parcelId: pc.id, decision: 'resubmit' })), 'why');
    await w.as('qcm', (c) => vp.decideParcel(c, { parcelId: pc.id, decision: 'resubmit', comment: 'Shade B is closest; make it 5% deeper' }));
    const mine = (await vp.listParcels(w.pool, uid('shakti')))[0];
    expect(mine).toMatchObject({ status: 'resubmit', response: 'Shade B is closest; make it 5% deeper', has_photo: true });
    expect((await vp.thread(w.pool, uid('shakti'))).some((m) => m.side === 'company' && m.body.includes('please send another sample'))).toBe(true);
    expect((await vp.parcelPhoto(w.pool, uid('qcm'), pc.id)).data).toBe(PNG);
    await rejects(vp.parcelPhoto(w.pool, uid('sunrise'), pc.id), 'not found');
  });
  it('a new material sample has a name, type, picture and price; the company can also record one handed over', async () => {
    await rejects(w.as('sunrise', (c) => vp.sendParcel(c, { purpose: 'material_sample', courier: 'DTDC', sentOn: '2026-11-04', description: 'new jersey' })), 'name');
    await w.as('sunrise', (c) => vp.sendParcel(c, { purpose: 'material_sample', courier: 'DTDC', sentOn: '2026-11-04', description: 'MOQ 300 kg', sampleName: 'Modal jersey', sampleType: 'Knit fabric', price: '385', priceUnit: 'kg', photo: { mime: 'image/png', dataBase64: PNG } }));
    const r = await w.as('buy', (c) => vp.recordSample(c, { partnerId: sunrise, sampleName: 'Picot elastic', price: '3.1', priceUnit: 'M', remarks: 'at the visit' }));
    expect(r.status).toBe('received');
    await rejects(w.as('sunrise', (c) => vp.recordSample(c, { partnerId: sunrise, sampleName: 'x' })), 'vendor.inbox');
    const mine = (await vp.listParcels(w.pool, uid('sunrise'))).filter((p) => p.sample_name);
    expect(mine.map((p) => [p.sample_name, p.price, p.price_unit])).toEqual([['Picot elastic', 3.1, 'M'], ['Modal jersey', 385, 'KG']]);
  });
  it('chats with the company; the assistant answers simple questions from the vendor\'s own data', async () => {
    const a = await w.as('sunrise', (c) => vp.postMessage(c, { body: 'pending orders?' }));
    expect(a.answered).toBe(true);
    await w.as('sunrise', (c) => vp.postMessage(c, { body: `status of po ${poNo.replace(/^.*-0*/, '')}` }));
    await w.as('sunrise', (c) => vp.postMessage(c, { body: 'price of jersey' }));
    const b = await w.as('sunrise', (c) => vp.postMessage(c, { body: 'Can we talk about next season colours?', image: { mime: 'image/png', dataBase64: PNG } }));
    expect(b.answered).toBe(false);
    const t = await vp.thread(w.pool, uid('sunrise'));
    const bots = t.filter((m) => m.side === 'bot').map((m) => m.body);
    expect(bots[0]).toContain('Open orders'); expect(bots[1]).toContain(`${poNo} is accepted`); expect(bots[2]).toContain('₹250');                                                           // the new ₹262 starts on 1 December expect(bots[3]).toContain('passed this to our team');
    expect((await vp.inbox(w.pool, uid('buy')))!.vendors.find((v) => v.id === sunrise)!.unread).toBeGreaterThan(0);
    await w.as('buy', (c) => vp.postMessage(c, { partnerId: sunrise, body: 'Yes, call me at 3' }));
    await vp.thread(w.pool, uid('buy'), sunrise);
    expect((await vp.inbox(w.pool, uid('buy')))!.vendors.find((v) => v.id === sunrise)!.unread).toBe(0);
    await rejects(w.as('sunrise', (c) => vp.postMessage(c, { body: '' })), 'Write a message');
    await rejects(w.as('shakti', (c) => vp.postMessage(c, { partnerId: sunrise, body: 'sneaky' })).then(async () => {
      if ((await vp.thread(w.pool, uid('sunrise'))).some((m) => m.body === 'sneaky')) throw new Error('posted into another vendor'); throw new Error('ok');
    }), 'ok');                                                                                     // a vendor can only post in its own conversation
  });
});
