import type { World } from './demo.js';
import * as sm from '../domain/sampling.js';
import * as bom from '../domain/bom.js';
import * as cs from '../domain/costing.js';
import * as masters from '../domain/masters.js';
import { SWATCH } from './swatches.js';

/** Browser demo only: three new product samples at different stages. */
export async function seedSamplingDemo(w: World) {
  const q = async (sql: string, args: unknown[] = []) => (await w.pool.query(sql, args)).rows;
  const cat = async (code: string) => (await q('SELECT id FROM product_category WHERE code=$1', [code]))[0]?.id ?? null;
  const kly = (await q(`SELECT id FROM brand WHERE code='KLY'`))[0]?.id ?? null;
  const comfort = (await q(`SELECT id FROM partner WHERE name='Comfort Garments Pvt Ltd'`))[0]?.id ?? null;
  const bra = await cat('BRA'), brief = await cat('BRIEF');
  const a = await w.as('eng', (c) => sm.createProductSample(c, { name: 'Seamless T-shirt bra, moulded cups', categoryId: bra, brandId: kly, colours: 'Skin, black', sizes: '32B–38C', fabric: 'Modal jersey 200 GSM, plush back elastic 10 mm', costPrice: '185', targetMrp: '699', remarks: 'Second fit: straps 1 cm shorter', photo: { mime: 'image/png', dataBase64: SWATCH.knit } }));
  await w.as('eng', (c) => sm.updateProductSample(c, { id: a.id, expectedVersion: a.version, status: 'review' }));
  const b = await w.as('buy', (c) => sm.createProductSample(c, { name: 'Lace hipster brief, 3-pack', categoryId: brief, brandId: kly, source: comfort ? 'vendor' : 'in_house', partnerId: comfort, colours: 'Black, wine, nude', sizes: 'S–XL', fabric: 'Stretch lace 18 cm, cotton gusset', costPrice: '96', targetMrp: '449', photo: { mime: 'image/png', dataBase64: SWATCH.lace } }));
  await w.as('own', (c) => sm.updateProductSample(c, { id: b.id, expectedVersion: b.version, status: 'approved', decision: 'Go ahead for the spring range; 1,200 packs' }));
  await w.as('eng', (c) => sm.createProductSample(c, { name: 'Cotton boy-short, wide waistband', categoryId: brief, brandId: kly, colours: 'Grey melange', sizes: 'S–XXL', fabric: 'Interlock 240 GSM', remarks: 'First proto being cut' }));
}

/** Browser demo only: an edited BOM of the rib brief waiting in BOM approvals (v1 stays in use). */
export async function seedBomWaiting(w: World) {
  const st = (await w.pool.query(`SELECT id FROM product_style WHERE code='BRF-01'`)).rows[0]; if (!st) return;
  const b = await w.as('md', (c) => bom.startBom(c, { styleId: st.id }));
  const g = await bom.getBom(w.pool, w.actors.md.id, b.id);
  const lines = g.lines.map((l) => ({ stage: l.stage, itemId: l.item_id, qty: l.item_code.startsWith('TRM') ? '0.8500' : String(l.qty_t), wastagePct: String(Number(l.wastage_pct)), sizes: l.sizes, colours: l.colours, cups: l.cups,
    qtyBySize: l.item_code.startsWith('TRM') ? {} : l.qty_by_size, note: l.note ?? undefined, jobWork: l.job_work, jobProcess: l.job_process ?? undefined, jobInputItemId: l.job_input_item_id, jobLossPct: String(Number(l.job_loss_pct)), jobPartnerId: l.job_partner_id }));
  const s = await w.as('md', (c) => bom.saveBomLines(c, { bomId: b.id, expectedRev: b.rev, lines, notes: 'Picot elastic 0.85 m for every size (new leg finish)' }));
  await w.as('md', (c) => bom.submitBom(c, { bomId: b.id, expectedRev: s.rev }));
}

/** Browser demo only: a costing sheet for the rib brief. */
export async function seedCostingDemo(w: World) {
  const st = (await w.pool.query(`SELECT id FROM product_style WHERE code='BRF-01'`)).rows[0]; if (!st) return;
  // second vendors, so costing can pick between prices
  const q = async (sql: string) => (await w.pool.query(sql)).rows[0]?.id as string | undefined;
  const picot = await q(`SELECT id FROM item WHERE code='TRM-002'`), anand = await q(`SELECT id FROM partner WHERE name='Anand Elastics'`), sunrise = w.vendorId, comfort = await q(`SELECT id FROM partner WHERE name='Comfort Garments Pvt Ltd'`);
  for (const [pid, item, rate] of [[sunrise, picot, '3.3500'], [anand, w.items.fabric, '244.0000'], [comfort ?? anand, w.items.fabric, '258.0000']] as const) {
    if (!pid || !item) continue;
    const r = await w.as('buy', (c) => masters.proposeRate(c, { partnerId: pid, itemId: item, rate, effectiveFrom: '2026-10-01', quoteRef: 'Q-' + rate.replace('.', '') }));
    await w.as('com', (c) => masters.approveRate(c, { rateId: r.id }));
  }
  await w.as('own', (c) => cs.saveCosting(c, { styleId: st.id, expectedVersion: 0,
    direct: [{ name: 'Cutting labour', kind: 'amount', value: 2.5 }, { name: 'Stitching labour', kind: 'amount', value: 9 }, { name: 'Finishing and packing labour', kind: 'amount', value: 1.5 }],
    indirect: [{ name: 'Factory overheads', kind: 'pct', value: 12 }, { name: 'Admin and selling', kind: 'pct', value: 5 }],
    distributor: { kind: 'pct', value: 15 }, retailer: { kind: 'pct', value: 30 }, notes: 'Labour at 2024-25 piece rates' }));
}
