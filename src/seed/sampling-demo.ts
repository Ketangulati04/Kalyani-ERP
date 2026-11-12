import type { World } from './demo.js';
import * as sm from '../domain/sampling.js';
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
