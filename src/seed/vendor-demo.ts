import type { World } from './demo.js';
import * as vp from '../domain/vendor-portal.js';
import * as po from '../domain/po.js';
import { SWATCH } from './swatches.js';

/** Browser demo only: vendor-app sign-ins for Sunrise Textiles and Shakti Dyeing, and a little of each kind of traffic. */
export async function seedVendorDemo(w: World, password: string) {
  const q = async (sql: string, args: unknown[] = []) => (await w.pool.query(sql, args)).rows;
  const sunrise = w.vendorId; const shakti = (await q(`SELECT id FROM partner WHERE name='Shakti Dyeing and Processing'`))[0].id;
  for (const [u, pid, name] of [['sunrise', sunrise, 'S. Gowda'], ['shakti', shakti, 'R. Senthil']] as const) {
    const user = await w.as('admin', (c) => vp.addVendorUser(c, { partnerId: pid, username: u, displayName: name, password }));
    w.actors[u] = { id: user.id, username: u };
  }
  const day = (n: number) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
  const release = async (lines: { itemId: string; qty: string; rate: string; dueDate: string }[]) => {
    const p = await w.as('buy', (c) => po.createPO(c, { siteId: w.siteId, partnerId: sunrise, lines }));
    const s = await w.as('buy', (c) => po.submitPO(c, { poId: p.id, expectedVersion: p.version }));
    const a = await w.as('com', (c) => po.approvePO(c, { poId: p.id, expectedVersion: s.version }));
    await w.as('com', (c) => po.releasePO(c, { poId: p.id, expectedVersion: a.version }));
    return p;
  };
  const rib = (await q(`SELECT id FROM item WHERE name LIKE 'Rib knit 220%' AND colour_code IS NULL`))[0].id;
  // one order waiting for Sunrise to accept, one accepted with dates and a progress note
  await release([{ itemId: w.items.fabric, qty: '400', rate: '250', dueDate: day(18) }]);
  const b = await release([{ itemId: rib, qty: '300', rate: '165', dueDate: day(12) }]);
  const line = (await q('SELECT id FROM po_line WHERE po_id=$1', [b.id]))[0].id;
  await w.as('sunrise', (c) => vp.acceptPO(c, { poId: b.id, dates: [{ lineId: line, date: day(14) }], note: 'Knitting starts tomorrow' }));
  await w.as('sunrise', (c) => vp.postOrderUpdate(c, { poId: b.id, note: 'Knitted, now at the dye house' }));
  // a price change waiting for approval, a lab dip on its way, and a short conversation
  await w.as('sunrise', (c) => vp.requestPrice(c, { itemId: w.items.fabric, rate: '262', effectiveFrom: day(25), reason: 'Cotton yarn up about 5% since October' }));
  await w.as('shakti', (c) => vp.sendParcel(c, { purpose: 'lab_dip', courier: 'DTDC', trackingNo: 'D40011723', sentOn: day(-1), description: 'Lab dips for navy on cotton lycra jersey, shades A, B and C', colour: 'Navy', itemId: w.items.fabric }));
  await w.as('sunrise', (c) => vp.sendParcel(c, { purpose: 'material_sample', courier: 'Blue Dart', trackingNo: '7894561230', sentOn: day(-3), description: '2 m each in white and black; 180 cm open width; MOQ 300 kg', sampleName: 'Modal jersey 200 GSM', sampleType: 'Knit fabric', price: '385', priceUnit: 'KG', photo: { mime: 'image/png', dataBase64: SWATCH.knit } }));
  await w.as('sunrise', (c) => vp.sendParcel(c, { purpose: 'material_sample', courier: 'DTDC', trackingNo: 'D40011980', sentOn: day(-9), description: 'Stretch lace for bra wings, 2 colours', sampleName: 'Stretch lace 18 cm', sampleType: 'Lace', price: '21.5', priceUnit: 'M', photo: { mime: 'image/png', dataBase64: SWATCH.lace } }));
  const lace = (await q(`SELECT id FROM vendor_parcel WHERE sample_name='Stretch lace 18 cm'`))[0].id;
  await w.as('buy', (c) => vp.decideParcel(c, { parcelId: lace, decision: 'resubmit', comment: 'Pattern is good; we need it in 15 cm and a softer hand-feel' }));
  const anand = (await q(`SELECT id FROM partner WHERE name='Anand Elastics'`))[0].id;
  await w.as('buy', (c) => vp.recordSample(c, { partnerId: anand, sampleName: 'Plush back elastic 10 mm', sampleType: 'Elastic', price: '3.6', priceUnit: 'M', remarks: 'Brought by Mahesh at the visit; skin and black; 15 day lead time', photo: { mime: 'image/png', dataBase64: SWATCH.elastic } }));
  await w.as('sunrise', (c) => vp.postMessage(c, { body: 'pending orders?' }));
  await w.as('sunrise', (c) => vp.postMessage(c, { body: 'We can deliver the rib a day early if you can take it on Saturday.' }));
  await w.as('buy', (c) => vp.postMessage(c, { partnerId: sunrise, body: 'Saturday is fine, the store is open until 1 pm.' }));
  await w.as('shakti', (c) => vp.postMessage(c, { body: 'Lab dips sent yesterday by DTDC. Please confirm the shade by Friday so we can start bulk.' }));
}
