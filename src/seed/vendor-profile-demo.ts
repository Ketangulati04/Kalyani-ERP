import type { World } from './demo.js';
import * as md from '../domain/master-data.js';
import * as masters from '../domain/masters.js';

/** Browser demo only: what each vendor supplies, owners and contact persons, early-payment and shipping terms, two more vendors, and price moves. */
export async function seedVendorProfiles(w: World) {
  const q = async (sql: string, args: unknown[] = []) => (await w.pool.query(sql, args)).rows;
  const byName = async (n: string) => (await q('SELECT id, version FROM partner WHERE name=$1', [n]))[0];
  const terms: [string, string[], number | null, number | null, 'included' | 'extra'][] = [
    ['Sunrise Textiles', ['raw', 'sub'], 2, 10, 'included'], ['Anand Elastics', ['raw'], 1.5, 7, 'extra'], ['Galaxy Foam and Cups', ['raw'], null, null, 'extra'],
    ['Shree Packaging', ['raw'], 1, 7, 'included'], ['Shakti Dyeing and Processing', ['sub'], null, null, 'extra']];
  for (const [n, supplies, d, days, ship] of terms) {
    const p = await byName(n); if (!p) continue;
    await w.as('buy', (c) => md.updateParty(c, { partnerId: p.id, expectedVersion: p.version, supplies, earlyPayDiscount: d, earlyPayDays: days, shippingTerms: ship }));
  }
  const owners: [string, string, string, string][] = [['Sunrise Textiles', 'Ramesh Gowda', 'ramesh@sunrisetextiles.example', '9845000001'], ['Galaxy Foam and Cups', 'Nitin Shah', 'nitin@galaxyfoam.example', '9820000002'],
    ['Shakti Dyeing and Processing', 'K. Shanmugam', 'owner@shaktidyeing.example', '9842000003'], ['Shree Packaging', 'Hasmukh Patel', 'hasmukh@shreepack.example', '9879000004']];
  for (const [n, name, email, phone] of owners) { const p = await byName(n); await w.as('buy', (c) => md.addContact(c, { partnerId: p.id, name, role: 'Owner', email, phone })); }
  const a = await byName('Anand Elastics');
  await w.as('buy', (c) => md.addContact(c, { partnerId: a.id, name: 'Priya Desai', role: 'Accounts', email: 'accounts@anandelastics.example', phone: '9824055520' }));

  // a stitching job worker and a finished-goods supplier
  for (const [name, gstin, city, state, supplies, owner, person] of [
    ['Mehta Stitching Works', '24AAACM5566E1Z9', 'Surat', 'Gujarat', ['stitch'], ['Jignesh Mehta', '9825011223'], ['Farida Shaikh', '9825011224']],
    ['Comfort Garments Pvt Ltd', '29AAACC3344H1Z6', 'Bengaluru', 'Karnataka', ['fg'], ['Anil Kumar', '9845066778'], ['Deepa Rao', '9845066779']],
  ] as const) {
    const p = await w.as('buy', (c) => md.createParty(c, { name, role: 'vendor', supplies: [...supplies], gstin, pan: gstin.slice(2, 12), city, state, phone: owner[1], paymentDays: 30, shippingTerms: 'extra',
      bankAccount: String(600100000000 + gstin.charCodeAt(6) * 7919), contact: { name: person[0], phone: person[1], role: 'Production' }, billing: { line1: `${city} works`, city, state, pincode: state === 'Gujarat' ? '395003' : '560058' }, shippingSameAsBilling: true }));
    await w.as('buy', (c) => md.addContact(c, { partnerId: p.id, name: owner[0], role: 'Owner', phone: owner[1] }));
    await w.as('buy', (c) => masters.submitPartner(c, { partnerId: p.id, expectedVersion: 1 }));
    await w.as('fc', (c) => masters.verifyPartnerBank(c, { partnerId: p.id, expectedVersion: 2 }));
    await w.as('com', (c) => masters.approvePartner(c, { partnerId: p.id, expectedVersion: 3 }));
  }

  // price moves: elastic up, cups down
  const cup = (await q(`SELECT id FROM item WHERE name='Moulded cup B'`))[0]?.id; const g = await byName('Galaxy Foam and Cups');
  for (const [pid, item, r, from] of [[a.id, w.items.trim, '4.4500', '2026-09-01'], [g.id, cup, '9.1000', '2026-08-15']] as const) {
    if (!item) continue;
    const x = await w.as('buy', (c) => masters.proposeRate(c, { partnerId: pid, itemId: item, rate: r, effectiveFrom: from }));
    await w.as('com', (c) => masters.approveRate(c, { rateId: x.id }));
  }
}
