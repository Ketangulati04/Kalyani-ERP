import type { World } from './demo.js';
import * as masters from '../domain/masters.js';
import * as bom from '../domain/bom.js';
import { setOwnerApproval } from '../core/governance.js';

/** Browser demo only: stitching and cutting rates per article (one new rate waiting for approval), and an article price change waiting for the owner. */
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
  for (const [code, stitch, cut] of [['KL-101', '14.50', '2.20'], ['KP-201', '18.00', '2.60'], ['BRF-01', '4.25', '0.80'], ['KL-102', '4.00', '0.75'], ['MS-301', '7.50', '1.40']] as const) {
    await rate('Stitching', code, stitch, '2026-04-01'); await rate('Cutting', code, cut, '2026-04-01');
  }
  await rate('Stitching', 'KL-101', '15.75', '2026-12-01', false);   // a new stitching rate waiting for approval
  // a WSP and MRP change by the master-data steward, waiting for the owner
  const kl = (await q(`SELECT id, version, rate::text, mrp::text FROM product_style WHERE code='KP-520'`))[0];
  if (kl) {
    await setOwnerApproval(w.pool, true);
    await w.as('md', (c) => bom.saveArticle(c, { styleId: kl.id, expectedVersion: kl.version, rate: '475.00', mrp: '855.00' }));
    await setOwnerApproval(w.pool, false);
  }
}
