import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freshWorld } from './helpers.js';
import type { World } from '../src/seed/demo.js';
import * as gov from '../src/core/governance.js';
import * as md from '../src/domain/master-data.js';
import * as masters from '../src/domain/masters.js';
import * as bom from '../src/domain/bom.js';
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
let w: World;
const uid = (u: string) => w.actors[u].id;
const item = async (name: string) => (await w.pool.query('SELECT * FROM item WHERE name=$1', [name])).rows[0];
const pending = async () => (await gov.listChanges(w.pool, uid('own'), { status: 'pending' })).rows;
beforeAll(async () => { w = await freshWorld('governance'); await seedMastersDemo(w); await gov.setOwnerApproval(w.pool, true); });
afterAll(async () => { await w.pool.end(); });

describe('owner approval of masters', () => {
  it('a change by someone else waits for the owner; the master keeps its approved values meanwhile', async () => {
    const lbl = await item('Woven brand label');
    const r = await w.as('md', (c) => md.updateMaterial(c, { itemId: lbl.id, expectedVersion: lbl.version, hsnCode: '5807', reorderLevel: '20000' }));
    expect(gov.isPending(r)).toBe(true);
    expect((await item('Woven brand label')).reorder_level).toBe(lbl.reorder_level);             // nothing changed yet
    const p = (await pending()).find((x) => x.entity_id === lbl.id)!;
    expect(p).toMatchObject({ command: 'item.update', requester: 'Rahul Sharma' }); expect(p.summary).toContain('HSN, reorder level');
    expect((await gov.listChanges(w.pool, uid('md'))).rows.some((x) => x.id === p.id)).toBe(true);   // the requester sees it
    expect((await gov.listChanges(w.pool, uid('buy'))).rows.some((x) => x.id === p.id)).toBe(false); // others do not
    await rejects(w.as('md', (c) => gov.approveChange(c, { changeId: p.id })), 'Only the owner');
    await rejects(w.as('md', (c) => md.updateMaterial(c, { itemId: lbl.id, expectedVersion: lbl.version, hsnCode: '5807', reorderLevel: '20000' })), 'already waiting');
    const a = await w.as('own', (c) => gov.approveChange(c, { changeId: p.id }));
    expect(a.status).toBe('approved');
    expect(Number((await item('Woven brand label')).reorder_level)).toBe(20000);
    const log = (await w.pool.query(`SELECT a.action, u.username FROM audit_log a JOIN app_user u ON u.id=a.actor_id WHERE a.entity_id=$1 ORDER BY a.id DESC LIMIT 2`, [lbl.id])).rows;
    expect(log).toEqual([{ action: 'change.approve', username: 'own' }, { action: 'item.update', username: 'md' }]); // done as the person who asked, approved by the owner
  });
  it('a request that could never be carried out is refused at once; nothing is stored', async () => {
    const lbl = await item('Woven brand label');
    const before = (await pending()).length;
    await rejects(w.as('md', (c) => md.updateMaterial(c, { itemId: lbl.id, expectedVersion: lbl.version, hsnCode: '12' })), 'HSN code');
    await rejects(w.as('sto', (c) => md.updateMaterial(c, { itemId: lbl.id, expectedVersion: lbl.version, hsnCode: '5807' })), 'item.edit');
    expect((await pending()).length).toBe(before);
  });
  it('existing approvals stay, and the owner gives the final one', async () => {
    const knit = (await w.pool.query(`SELECT id FROM material_type WHERE code='KNIT'`)).rows[0].id;
    const m = await w.as('md', (c) => md.createMaterial(c, { typeId: knit, name: 'Interlock 200 GSM', attributes: { width: 160, gsm: 200 } }));  // a draft: no approval needed yet
    const d = await w.as('md', (c) => md.updateMaterial(c, { itemId: m.id, expectedVersion: m.version, hsnCode: '6006' }));
    expect(gov.isPending(d)).toBe(false);                                                         // drafts are edited freely
    const s = await w.as('md', (c) => masters.submitItem(c, { itemId: m.id, expectedVersion: d.version }));
    await rejects(w.as('md', (c) => masters.approveItem(c, { itemId: m.id, expectedVersion: s.version })), 'Not permitted');
    const e = await w.as('eng', (c) => masters.approveItem(c, { itemId: m.id, expectedVersion: s.version }));
    expect(gov.isPending(e)).toBe(true); expect((await item('Interlock 200 GSM')).status).toBe('submitted');
    await w.as('own', (c) => gov.approveChange(c, { changeId: (e as gov.Pending).changeId }));
    expect((await item('Interlock 200 GSM')).status).toBe('active');
  });
  it('the owner\'s own changes apply at once; rejecting and withdrawing close a request', async () => {
    const lbl = await item('Woven brand label');
    const o = await w.as('own', (c) => md.updateMaterial(c, { itemId: lbl.id, expectedVersion: lbl.version, description: 'Owner note' }));
    expect(gov.isPending(o)).toBe(false); expect((await item('Woven brand label')).description).toBe('Owner note');
    const l2 = await item('Woven brand label');
    const r1 = await w.as('md', (c) => md.updateMaterial(c, { itemId: l2.id, expectedVersion: l2.version, description: 'First idea' })) as unknown as gov.Pending;
    await rejects(w.as('own', (c) => gov.rejectChange(c, { changeId: r1.changeId, reason: '' })), 'Say why');
    expect((await w.as('own', (c) => gov.rejectChange(c, { changeId: r1.changeId, reason: 'Keep the note' }))).status).toBe('rejected');
    const r2 = await w.as('md', (c) => md.updateMaterial(c, { itemId: l2.id, expectedVersion: l2.version, description: 'Second idea' })) as unknown as gov.Pending;
    await rejects(w.as('buy', (c) => gov.rejectChange(c, { changeId: r2.changeId, reason: 'x' })), 'Only the owner, or the person who asked');
    expect((await w.as('md', (c) => gov.rejectChange(c, { changeId: r2.changeId, reason: 'Changed my mind' }))).status).toBe('withdrawn');
    expect((await item('Woven brand label')).description).toBe('Owner note');
  });
  it('a new article with its SKUs is one request; approved, everything appears', async () => {
    const r = await w.as('md', (c) => bom.createArticle(c, { code: 'KL-900', name: 'Owner approved vest', colours: ['WHT'], sizes: ['32/M', '34/L'] }));
    expect(gov.isPending(r)).toBe(true);
    expect((await w.pool.query(`SELECT 1 FROM product_style WHERE code='KL-900'`)).rowCount).toBe(0);
    await w.as('own', (c) => gov.approveChange(c, { changeId: (r as unknown as gov.Pending).changeId }));
    expect((await w.pool.query(`SELECT count(*)::int n FROM sku k JOIN product_style s ON s.id=k.style_id WHERE s.code='KL-900'`)).rows[0].n).toBe(2);
  });
  it('an approved rate reprices draft orders that carried the old rate, but not a rate typed by hand', async () => {
    const v2 = (await w.pool.query(`SELECT id FROM partner WHERE name='Anand Elastics'`)).rows[0].id;
    const tape = w.items.trim; // Elastic 12mm: ₹4.20 with Anand Elastics
    await gov.setOwnerApproval(w.pool, false);
    const auto = await w.as('buy', (c) => po.createPO(c, { siteId: w.siteId, partnerId: v2, lines: [{ itemId: tape, qty: '100' }] }));
    const typed = await w.as('buy', (c) => po.createPO(c, { siteId: w.siteId, partnerId: v2, lines: [{ itemId: tape, qty: '100', rate: '4.0000' }] }));
    await gov.setOwnerApproval(w.pool, true);
    const today = new Date().toISOString().slice(0, 10);
    const nr = await w.as('buy', (c) => masters.proposeRate(c, { partnerId: v2, itemId: tape, rate: '4.5000', effectiveFrom: today }));  // a proposal is not a master change
    const req = await w.as('com', (c) => masters.approveRate(c, { rateId: nr.id })) as unknown as gov.Pending;
    expect(req.pending).toBe(true);
    expect((await w.pool.query('SELECT total::text FROM purchase_order WHERE id=$1', [auto.id])).rows[0].total).toBe('420.00');
    await w.as('own', (c) => gov.approveChange(c, { changeId: req.changeId }));
    expect((await w.pool.query('SELECT total::text FROM purchase_order WHERE id=$1', [auto.id])).rows[0].total).toBe('450.00');
    expect((await w.pool.query('SELECT total::text FROM purchase_order WHERE id=$1', [typed.id])).rows[0].total).toBe('400.00');
  });
});
