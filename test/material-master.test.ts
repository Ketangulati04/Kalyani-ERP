import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freshWorld } from './helpers.js';
import type { World } from '../src/seed/demo.js';
import { seedMastersDemo } from '../src/seed/masters-demo.js';
import * as md from '../src/domain/master-data.js';
import * as lv from '../src/domain/stock-levels.js';
import * as masters from '../src/domain/masters.js';
import * as gov from '../src/core/governance.js';

let w: World; let knit: string;
beforeAll(async () => { w = await freshWorld('matmaster'); await seedMastersDemo(w); knit = (await w.pool.query(`SELECT id FROM material_type WHERE code='KNIT'`)).rows[0].id; }, 240000);
afterAll(async () => { await w.pool.end(); });

describe('material master', () => {
  it('a material carries its own units, vendor name, GSM, width, warehouse, pack and colours', async () => {
    await expect(w.as('md', (c) => md.createMaterialFull(c, { typeId: knit, name: 'Test jersey', purchaseUnit: 'KG', bomUnit: 'M' }))).rejects.toThrow('GSM and width');
    const m = await w.as('md', (c) => md.createMaterialFull(c, { typeId: knit, name: 'Test jersey', purchaseUnit: 'KG', bomUnit: 'M', gsm: '200', width: '180', vendorName: 'SJ-200', purchasePack: '25', hsnCode: '6006', gstRate: '5' }));
    expect(m).toMatchObject({ stock_unit: 'M', purchase_unit: 'KG', purchase_factor_src: 'auto', vendor_name: 'SJ-200', status: 'draft' });
    expect(Number(m.purchase_factor)).toBeCloseTo(2.7778, 3);                                 // 1000 ÷ (200 × 1.8)
    await w.as('md', (c) => lv.addColours(c, { itemId: m.id, colours: ['BLK', 'WHT'] }));
    expect((await w.pool.query('SELECT count(*)::int n FROM item WHERE parent_id=$1', [m.id])).rows[0].n).toBe(2);
    const u = (await md.itemUnits(w.pool, [m.id])).get(m.id)!;
    expect(u).toMatchObject({ purchaseUnit: 'KG', stockUnit: 'M' });
  });
  it('editing or making an approved material inactive waits for the owner', async () => {
    const it0 = (await w.pool.query(`SELECT * FROM item WHERE code='FAB-001'`)).rows[0];
    await gov.setOwnerApproval(w.pool, true);
    const r = await w.as('md', (c) => md.updateMaterial(c, { itemId: it0.id, expectedVersion: it0.version, vendorName: 'CLJ-180' }));
    expect(gov.isPending(r)).toBe(true);
    expect((await w.pool.query('SELECT vendor_name FROM item WHERE id=$1', [it0.id])).rows[0].vendor_name).toBeNull();
    await w.as('own', (c) => gov.approveChange(c, { changeId: (r as unknown as gov.Pending).changeId }));
    expect((await w.pool.query('SELECT vendor_name FROM item WHERE id=$1', [it0.id])).rows[0].vendor_name).toBe('CLJ-180');
    void masters;
  });
});
