import type { World } from './demo.js';
import * as masters from '../domain/masters.js';
import * as bom from '../domain/bom.js';
import * as md from '../domain/master-data.js';
import { setOwnerApproval } from '../core/governance.js';

/** Browser demo only: stitching rates per article (one new rate waiting for approval), and an article price change waiting for the owner. */
export async function seedJobRates(w: World) {
  const q = async (sql: string, a: unknown[] = []) => (await w.pool.query(sql, a)).rows;
  const mehta = (await q(`SELECT id FROM partner WHERE name='Mehta Stitching Works'`))[0]?.id as string | undefined;
  if (!mehta) return;
  await q('UPDATE partner SET is_subcontractor=true WHERE id=$1', [mehta]);
  const style = async (code: string) => (await q('SELECT id FROM product_style WHERE code=$1', [code]))[0]?.id as string | undefined;
  const rate = async (proc: string, code: string, r: string, from: string, approve = true) => {
    const styleId = await style(code); if (!styleId) return;
    const x = await w.as('buy', (c) => masters.proposeRate(c, { kind: 'job', process: proc, partnerId: mehta, styleId, rate: r, effectiveFrom: from, quoteRef: 'MSW/2026/14' }));
    if (approve) await w.as('com', (c) => masters.approveRate(c, { rateId: x.id }));
  };
  // last season's rates first, so the current ones replace them and Details can show the last rate
  await rate('Stitching', 'KL-101', '13.75', '2025-10-01'); await rate('Stitching', 'BRF-01', '4.00', '2025-10-01');
  for (const [code, stitch] of [['KL-101', '14.50'], ['KP-201', '18.00'], ['BRF-01', '4.25'], ['KL-102', '4.00'], ['MS-301', '7.50']] as const) {
    await rate('Stitching', code, stitch, '2026-04-01');
  }
  await rate('Stitching', 'KL-101', '15.75', '2026-12-01', false);   // a new stitching rate waiting for approval
  // a second stitching job worker for some articles
  const ganesh = (await q(`INSERT INTO partner(code, name, is_vendor, is_subcontractor, status, supplies, created_by) VALUES ('V-020','Shree Ganesh Stitching Unit',false,true,'active','{stitch}',$1)
    ON CONFLICT (code) DO UPDATE SET name=EXCLUDED.name RETURNING id`, [w.actors.md.id]))[0].id as string;
  for (const [code, r1, r2] of [['KL-101', '14.00', '14.80'], ['BRF-01', '3.90', '4.10'], ['KP-201', '17.50', '17.50']] as const) {
    const styleId = await style(code); if (!styleId) continue;
    for (const [r, from] of [[r1, '2025-10-01'], [r2, '2026-05-01']] as const) {
      const x = await w.as('buy', (c) => masters.proposeRate(c, { kind: 'job', process: 'Stitching', partnerId: ganesh, styleId, rate: r, effectiveFrom: from, quoteRef: 'SGS/26' }));
      await w.as('com', (c) => masters.approveRate(c, { rateId: x.id }));
    }
  }
  // a new vendor sent for approval: finance verifies the bank, then commercial approves
  const nv = await w.as('buy', (c) => md.createParty(c, { name: 'Vardhman Threads', role: 'vendor', supplies: ['raw'], gstin: '03AABCV1234F1Z5', pan: 'AABCV1234F', city: 'Ludhiana', state: 'Punjab', phone: '9814012345', paymentDays: 45,
    bankAccount: '50100223344556', contact: { name: 'Harpreet Singh', phone: '9814012346', role: 'Sales' } } as never)) as { id: string; version: number };
  await w.as('buy', (c) => masters.submitPartner(c, { partnerId: nv.id, expectedVersion: nv.version }));
  // approved BOMs for two more articles, so picot elastic (skin), the label and thread are used in more than one article
  const item = async (code: string) => (await q('SELECT id FROM item WHERE code=$1', [code]))[0]?.id as string | undefined;
  const skin = await item('TRM-002'), lbl = await item('LBL-001'), thr = await item('THR-001');
  if (skin && lbl && thr) for (const [code, picot] of [['KL-102', '0.9000'], ['KL-210', '1.2000']] as const) {
    const styleId = await style(code); if (!styleId) continue;
    const b = await w.as('md', (c) => bom.startBom(c, { styleId, blank: true }));
    const saved = await w.as('md', (c) => bom.saveBomLines(c, { bomId: b.id, expectedRev: b.rev, notes: 'Trims', lines: [
      { section: 'TRIM', itemId: skin, qty: picot, wastagePct: '3', note: 'Waist and leg' }, { section: 'TRIM', itemId: thr, qty: '0.0030', wastagePct: '5' },
      { stage: 'STITCHING', section: 'PACKING', itemId: lbl, qty: '1', note: 'Brand label' }] }));
    await w.as('md', (c) => bom.submitBom(c, { bomId: b.id, expectedRev: saved.rev }));
    const rev = (await q('SELECT rev FROM bom WHERE id=$1', [b.id]))[0].rev;
    await w.as('eng', (c) => bom.approveBom(c, { bomId: b.id, expectedRev: rev }));
  }
  // three completed cutting orders of BRF-01, so the Fabric BOM can show a live average per colour and each order's width, GSM and use
  const brf = await style('BRF-01'); const rib = (await q(`SELECT id, stock_unit FROM item WHERE name='Rib knit 220 GSM, black'`))[0];
  if (brf && rib) {
    const skus = await q(`SELECT k.id, k.item_id, k.colour_code, k.size FROM sku k WHERE k.style_id=$1 ORDER BY k.colour_code, k.size`, [brf]);
    const loc = (await q(`SELECT id FROM location ORDER BY code LIMIT 1`))[0].id;
    const orders = [['WO-DEMO-C1', 60, '2026-08-05', 150, 220, 0.235], ['WO-DEMO-C2', 90, '2026-09-12', 148, 225, 0.228], ['WO-DEMO-C3', 75, '2026-10-20', 152, 218, 0.231]] as const;
    for (const [n, [num, per, day, width, gsm, avg]] of orders.entries()) {
      const wo = (await q(`INSERT INTO work_order(site_id, number, kind, status, style_id, created_by, issued_at, completed_at, created_at) VALUES ($1,$2,'cut','completed',$3,$4,$5::date,$5::date + 1,$5::date) RETURNING id`, [w.siteId, num, brf, w.actors.md.id, day]))[0].id;
      for (const [i, k] of skus.entries()) { const pcs = Math.round(per * (0.8 + ((i + n) % 4) * 0.1)); await q(`INSERT INTO work_order_line(wo_id, line_no, role, item_id, sku_id, planned_qty, actual_qty, unit) VALUES ($1,$2,'sku',$3,$4,$5,$6,'PC')`, [wo, i + 1, k.item_id, k.id, pcs + 2, pcs]); }
      for (const c of [...new Set(skus.map((k) => k.colour_code as string))]) {
        const pcs = (await q(`SELECT sum(actual_qty)::float AS p FROM work_order_line l JOIN sku k ON k.id=l.sku_id WHERE l.wo_id=$1 AND k.colour_code=$2`, [wo, c]))[0].p as number;
        const lot = (await q(`INSERT INTO lot(site_id, item_id, label, attributes) VALUES ($1,$2,$3,$4) RETURNING id`, [w.siteId, rib.id, `${num}-${c}-ROLL`, JSON.stringify({ qc: { width_cm: width, gsm } })]))[0].id;
        await q(`INSERT INTO work_order_issue(wo_id, lot_id, item_id, qty, colour) VALUES ($1,$2,$3,$4,$5)`, [wo, lot, rib.id, Math.round(pcs * avg * (c === 'WHT' ? 1.03 : 1) * 100) / 100, c]);
      }
      void loc;
    }
  }
  // a WSP and MRP change by the master-data steward, waiting for the owner
  const kl = (await q(`SELECT id, version, rate::text, mrp::text FROM product_style WHERE code='KP-520'`))[0];
  if (kl) {
    await setOwnerApproval(w.pool, true);
    await w.as('md', (c) => bom.saveArticle(c, { styleId: kl.id, expectedVersion: kl.version, rate: '475.00', mrp: '855.00' }));
    await setOwnerApproval(w.pool, false);
  }
}
