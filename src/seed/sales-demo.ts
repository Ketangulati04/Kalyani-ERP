import type { World } from './demo.js';

/**
 * Browser demo only: six months of dispatches to two customers and a few open customer orders, so Finished goods MSL can show
 * an average monthly sale and pending orders. Written straight to the tables: the sales screens are not part of this demo.
 */
export async function seedFgSales(w: World) {
  const q = async (sql: string, args: unknown[] = []) => (await w.pool.query(sql, args)).rows;
  const own = w.actors.own.id;
  const cust = async (code: string, name: string) => (await q(`INSERT INTO partner(code, name, is_customer, status, created_by) VALUES ($1,$2,true,'active',$3) ON CONFLICT (code) DO UPDATE SET name=EXCLUDED.name RETURNING id`, [code, name, own]))[0].id as string;
  const customers = [await cust('C-001', 'Shree Retail Mart'), await cust('C-002', 'Fashion Hub Distributors')];
  const skus = await q(`SELECT i.id, i.code, i.stock_unit AS unit, s.code AS style FROM sku k JOIN item i ON i.id=k.item_id JOIN product_style s ON s.id=k.style_id
    WHERE s.status='active' AND s.combo_of IS NULL ORDER BY s.code, k.colour_code, k.cup, k.size`);
  const styles = [...new Set(skus.map((k) => k.style as string))].slice(0, 6);
  const sold = skus.filter((k) => styles.includes(k.style));
  const lots = new Map<string, string>();
  const lotOf = async (k: Record<string, any>) => { // eslint-disable-line @typescript-eslint/no-explicit-any
    if (!lots.has(k.id)) lots.set(k.id, (await q(`INSERT INTO lot(site_id, item_id, label) VALUES ($1,$2,$3) RETURNING id`, [w.siteId, k.id, `FG-${k.code}`]))[0].id);
    return lots.get(k.id)!;
  };
  let n = 0;
  const order = async (status: string, monthsAgo: number, c: string, lines: { k: Record<string, any>; qty: number; done: number }[]) => { // eslint-disable-line @typescript-eslint/no-explicit-any
    n += 1;
    const at = `now() - interval '${monthsAgo} months'`;
    const so = (await q(`INSERT INTO sales_order(site_id, number, customer_id, status, created_by, created_at) VALUES ($1,$2,$3,$4,$5,${at}) RETURNING id`, [w.siteId, `SO-DEMO-${String(n).padStart(3, '0')}`, c, status, own]))[0].id;
    const ids: string[] = [];
    for (const [i, l] of lines.entries()) ids.push((await q(`INSERT INTO so_line(so_id, line_no, item_id, qty, unit, rate, amount, dispatched_qty) VALUES ($1,$2,$3,$4,$5,0,0,$6) RETURNING id`, [so, i + 1, l.k.id, l.qty, l.k.unit, l.done]))[0].id);
    if (lines.some((l) => l.done)) {
      const dp = (await q(`INSERT INTO dispatch(site_id, number, so_id, dispatched_by, dispatched_at) VALUES ($1,$2,$3,$4,${at} + interval '3 days') RETURNING id`, [w.siteId, `DSP-DEMO-${String(n).padStart(3, '0')}`, so, own]))[0].id;
      for (const [i, l] of lines.entries()) if (l.done) await q(`INSERT INTO dispatch_line(dispatch_id, so_line_id, lot_id, location_id, qty) VALUES ($1,$2,$3,$4,$5)`, [dp, ids[i], await lotOf(l.k), w.loc.store, l.done]);
    }
  };
  // dispatched: one order a month for the last six months (a bit over 5 months back so all fall inside the window)
  // 14 months back, so both seasons (Apr–Sep and Oct–Mar) have a full year; briefs and vests sell more in summer, bras a little more in winter.
  // Orders are sometimes shipped short, so orders and sales differ.
  const now = new Date();
  for (let m = 1; m <= 14; m++) {
    const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - m, 15)).getUTCMonth() + 1;
    const summer = month >= 4 && month <= 9;
    const lines = sold.map((k, i) => { const bra = /^K[LP]-[12]0/.test(k.style as string); const f = summer ? (bra ? 0.9 : 1.3) : (bra ? 1.15 : 0.75);
      const qty = Math.round((6 + ((i * 7 + m * 5) % 30)) * f); return { k, qty, done: (i + m) % 5 === 0 ? Math.round(qty * 0.8) : qty }; });
    await order('dispatched', m - 0.5, customers[m % 2], lines);
  }
  // open orders: confirmed and not yet sent, and one half sent
  await order('confirmed', 0, customers[0], sold.filter((_, i) => i % 3 === 0).map((k, i) => ({ k, qty: 24 + (i % 4) * 12, done: 0 })));
  await order('part_dispatched', 0, customers[1], sold.filter((_, i) => i % 4 === 1).map((k) => ({ k, qty: 40, done: 20 })));
  // an earlier MSL revision on some SKUs, so Last MSL and Revised on show
  await q(`UPDATE item SET msl_prev = GREATEST(round(min_stock * 0.75), 1), msl_revised_on = DATE '2026-07-15'
    WHERE min_stock IS NOT NULL AND id IN (SELECT item_id FROM sku) AND (abs(hashtext(code)) % 2) = 0`);
}
