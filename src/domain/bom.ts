// Products and bills of materials.
// A style is a design with sizes and colours. Each size and colour that is made is a SKU (a finished-goods stock item).
// A BOM lists what one piece needs; a line can apply to every size and colour, or only some, and can change its quantity by size.
// BOMs are versioned: one is edited at a time, a different person approves it, and approving it replaces the active one.
import type { Ctx } from '../core/command.js';
import { govern, label, fieldsOf, type Meta } from '../core/governance.js';
import type { Db } from '../db/pool.js';
import { assertCan, assertIndependent, can, visibleSites } from '../core/permissions.js';
import { audit } from '../core/audit.js';
import { badRequest, forbidden, invalidState, notFound, staleVersion } from '../core/errors.js';
import { ARTICLE_STATUS, COMMODITIES, PACKINGS, packPcs, fillEans, getColours, nextEan } from './catalog.js';
import { isBase } from './stock-levels.js';

const ANY = { anySite: true } as const;
export const SECTIONS = ['FABRIC', 'TRIM', 'CUP', 'PACKING', 'PROCESS', 'WIP'] as const;
export type Section = (typeof SECTIONS)[number];
export type Colour = { code: string; name: string };
export const STAGES = ['CUTTING', 'STITCHING', 'PACKING'] as const;
export type Stage = (typeof STAGES)[number];
export const STAGE_LABEL: Record<Stage, string> = { CUTTING: 'Fabric BOM', STITCHING: 'Accessories BOM', PACKING: 'Packing BOM' };
/** Where a material is used when the stage is not given: fabric is cut, packing goes in packing, the rest is stitched in. */
export const stageOf = (kind: string): Stage => (kind === 'FABRIC' ? 'CUTTING' : kind === 'PACKING' ? 'PACKING' : 'STITCHING');
const sectionOf = (kind: string): Section => ((SECTIONS as readonly string[]).includes(kind) ? kind as Section : 'TRIM');
/** Input sent to a job worker for one unit of output: output ÷ (1 − loss %). */
export const jobInput = (output: number, lossPct: number) => r4(output / (1 - lossPct / 100));
export type JobWork = { jobWork?: boolean; jobProcess?: string; jobInputItemId?: string | null; jobLossPct?: string; jobPartnerId?: string | null };
export type LineInput = JobWork & { stage?: Stage; section?: Section; itemId: string; qty: string; wastagePct?: string; sizes?: string[] | null; colours?: string[] | null; cups?: string[] | null; qtyBySize?: Record<string, string>; note?: string };

const NUM = /^\d+(\.\d{1,4})?$/;
const num = (v: unknown) => Number(v);
const r4 = (n: number) => Math.round(n * 10000) / 10000;
const r2 = (n: number) => Math.round(n * 100) / 100;
const clean = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, '');
export const skuCode = (style: string, colour: string, size: string, cup = '') => `${style}-${colour}-${cup ? cup + '-' : ''}${clean(size)}`;

// ───────────────────────── styles (finished-goods articles) ─────────────────────────
// A style is the finished-goods article, the same as the CRM app's article master: code, name, brand, category, colours,
// cups, sizes, packing, rate and MRP per piece, HSN and commodity type, and a status of active, close or disable.
export type ArticleInput = {
  brandId?: string | null; categoryId?: string | null; commodity?: string | null; cups?: string[]; packing?: string;
  rate?: string | null; mrp?: string | null; launchedOn?: string | null;
};
const MONEY = /^\d{1,10}(\.\d{1,2})?$/;
function checkSizesColours(sizes: string[], colours: Colour[], cups: string[] = []) {
  if (!Array.isArray(sizes) || !sizes.length || sizes.length > 24) throw badRequest('List 1 to 24 sizes');
  const seen = new Set<string>();
  for (const s of sizes) { if (!s.trim() || s.length > 8) throw badRequest(`Size "${s}" is empty or longer than 8 characters`); if (seen.has(clean(s))) throw badRequest(`Size "${s}" is listed twice`); seen.add(clean(s)); }
  const cs = new Set<string>();
  for (const c of colours) {
    if (!/^[A-Z0-9]{2,5}$/.test(c.code)) throw badRequest(`Colour code "${c.code}": 2 to 5 capital letters or digits, like BLK`);
    if (cs.has(c.code)) throw badRequest(`Colour code ${c.code} is used twice`); cs.add(c.code);
  }
  if (colours.length > 40) throw badRequest('Up to 40 colours');
  const cu = new Set<string>();
  for (const c of cups) { if (!/^[A-Z]{1,3}$/.test(c)) throw badRequest(`Cup "${c}": 1 to 3 capital letters, like B or DD`); if (cu.has(c)) throw badRequest(`Cup ${c} is listed twice`); cu.add(c); }
  if (cups.length > 8) throw badRequest('Up to 8 cups');
}
/** Colour code → name, from the Colours master. */
export async function colourNames(db: Db, codes: string[]) { return new Map((await getColours(db, codes)).map((c) => [c.code, c.name])); }
/** Colours come from the Colours master: the code must be there, and its name is the master's name. */
async function resolveColours(db: Db, colours: (Colour | { code: string; name?: string } | string)[], keep: Colour[] = []) {
  const codes = colours.map((c) => (typeof c === 'string' ? c : c.code).trim().toUpperCase());
  const known = new Map((await getColours(db, codes)).map((c) => [c.code, c]));
  return codes.map((code) => {
    if (!/^[A-Z0-9]{2,5}$/.test(code)) throw badRequest(`Colour code "${code}": 2 to 5 capital letters or digits, like BLK`);
    const m = known.get(code);
    if (!m) throw badRequest(`Colour ${code} is not in the Colours master. Add it there first`);
    if (m.status !== 'active' && !keep.some((k) => k.code === code)) throw badRequest(`Colour ${code} (${m.name}) is switched off in the Colours master`);
    return { code, name: m.name as string };
  });
}
/** Brand, category, packing, prices and dates of an article, with the category's HSN and commodity type as defaults. */
async function articleFields(db: Db, i: ArticleInput & { hsnCode?: string; gstRate?: string }, before?: Record<string, unknown>) {
  const pick = <T>(v: T | undefined, k: string) => (v === undefined ? (before?.[k] as T) : v);
  const brandId = pick(i.brandId, 'brand_id') || null; const categoryId = pick(i.categoryId, 'category_id') || null;
  const brand = brandId ? (await db.query('SELECT id, name, status FROM brand WHERE id=$1', [brandId])).rows[0] : null;
  if (brandId && !brand) throw notFound('Brand');
  if (brand && brand.status !== 'active' && brandId !== before?.brand_id) throw badRequest(`Brand ${brand.name} is switched off`);
  const cat = categoryId ? (await db.query('SELECT * FROM product_category WHERE id=$1', [categoryId])).rows[0] : null;
  if (categoryId && !cat) throw notFound('Category');
  if (cat && cat.status !== 'active' && categoryId !== before?.category_id) throw badRequest(`Category ${cat.name} is switched off`);
  const packing = pick(i.packing, 'packing') ?? 'Single piece';
  if (!PACKINGS.some((p) => p.name === packing)) throw badRequest(`Packing: one of ${PACKINGS.map((p) => p.name).join(', ')}`);
  const commodity = (pick(i.commodity, 'commodity') as string | null) || (cat?.commodity as string | null) || null;
  if (commodity && !(COMMODITIES as readonly string[]).includes(commodity)) throw badRequest(`Commodity type: one of ${COMMODITIES.join(', ')}`);
  const rate = pick(i.rate, 'rate') ?? null, mrp = pick(i.mrp, 'mrp') ?? null;
  for (const [v, l] of [[rate, 'Rate per piece'], [mrp, 'MRP per piece']] as const) if (v != null && v !== '' && !MONEY.test(String(v))) throw badRequest(`${l}: rupees, up to 2 decimals`);
  if (rate && mrp && Number(mrp) < Number(rate)) throw badRequest('MRP per piece is below the rate per piece');
  const launchedOn = pick(i.launchedOn, 'launched_on') || null;
  if (launchedOn && !/^\d{4}-\d{2}-\d{2}$/.test(String(launchedOn))) throw badRequest('Launch date: YYYY-MM-DD');
  const hsn = i.hsnCode?.trim() || (before?.hsn_code as string | null) || (cat?.hsn_code as string | null) || null;
  if (hsn && !/^\d{4}(\d{2}){0,2}$/.test(hsn)) throw badRequest('HSN code: 4, 6 or 8 digits');
  const gst = i.gstRate || (before?.gst_rate as string | null) || (cat?.gst_rate as string | null) || null;
  if (gst && !(num(gst) >= 0 && num(gst) <= 40)) throw badRequest('GST rate: 0 to 40');
  return { brandId, categoryId, category: (cat?.name as string | undefined) ?? null, commodity, packing, pcs: packPcs(packing), rate: rate === '' ? null : rate, mrp: mrp === '' ? null : mrp, launchedOn, hsn, gst };
}

async function createStyleNow(ctx: Ctx, i: ArticleInput & { code: string; name: string; category?: string; description?: string; hsnCode?: string; gstRate?: string; sizes: string[]; colours: (Colour | { code: string; name?: string } | string)[]; status?: 'active' | 'disable' }) {
  await assertCan(ctx.db, ctx.actor.id, 'article.edit', ANY);
  const code = (i.code ?? '').trim().toUpperCase();
  if (!/^[A-Z0-9][A-Z0-9-]{1,15}$/.test(code)) throw badRequest('Article code: 2 to 16 capital letters, digits or dashes, like KL-101');
  if (!i.name?.trim()) throw badRequest('Give the article a name');
  const sizes = i.sizes.map((s) => s.trim()); const cups = (i.cups ?? []).map((c) => c.trim().toUpperCase()).filter(Boolean);
  const raw = i.colours.map((c) => ({ code: (typeof c === 'string' ? c : c.code).trim().toUpperCase(), name: 'x' }));
  checkSizesColours(sizes, raw, cups);
  const colours = await resolveColours(ctx.db, i.colours);
  const a = await articleFields(ctx.db, i);
  if ((await ctx.db.query('SELECT 1 FROM product_style WHERE code=$1 OR lower(name)=lower($2)', [code, i.name.trim()])).rowCount) throw badRequest('An article with this code or name already exists');
  if (i.status && !Object.keys(ARTICLE_STATUS).includes(i.status)) throw badRequest('Status: active or inactive');
  const r = (await ctx.db.query(
    `INSERT INTO product_style(code,name,category,description,hsn_code,gst_rate,sizes,colours,created_by,brand_id,category_id,commodity,cups,packing,pcs_per_pack,rate,mrp,launched_on,status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19) RETURNING *`,
    [code, i.name.trim(), a.category ?? (i.category?.trim() || null), i.description?.trim() || null, a.hsn, a.gst, sizes, JSON.stringify(colours), ctx.actor.id,
     a.brandId, a.categoryId, a.commodity, cups, a.packing, a.pcs, a.rate, a.mrp, a.launchedOn, i.status ?? 'active'])).rows[0];
  await audit(ctx, { action: 'style.create', entityType: 'product_style', entityId: r.id, after: { code, name: r.name, brand: a.brandId, category: a.category, sizes, colours, cups, packing: a.packing, rate: a.rate, mrp: a.mrp } });
  return r;
}

/**
 * Change the article: name, brand, category, prices, packing, status, and the lists of sizes, colours and cups.
 * A size, colour or cup can only be dropped when no SKU and no BOM line uses it. New ones get their SKUs and barcodes made.
 */
async function updateStyleNow(ctx: Ctx, i: ArticleInput & { styleId: string; expectedVersion: number; name?: string; category?: string; description?: string; hsnCode?: string; gstRate?: string; sizes?: string[]; colours?: (Colour | { code: string; name?: string } | string)[]; status?: 'active' | 'disable' }) {
  await assertCan(ctx.db, ctx.actor.id, 'article.edit', ANY);
  const s = (await ctx.db.query('SELECT * FROM product_style WHERE id=$1 FOR UPDATE', [i.styleId])).rows[0];
  if (!s) throw notFound('Article');
  if (s.version !== i.expectedVersion) throw staleVersion(i.expectedVersion, s.version);
  const sizes = i.sizes ? i.sizes.map((x) => x.trim()) : s.sizes as string[];
  const cups = i.cups ? i.cups.map((c) => c.trim().toUpperCase()).filter(Boolean) : s.cups as string[];
  const raw = i.colours ? i.colours.map((c) => ({ code: (typeof c === 'string' ? c : c.code).trim().toUpperCase(), name: 'x' })) : s.colours as Colour[];
  checkSizesColours(sizes, raw, cups);
  const colours = i.colours ? await resolveColours(ctx.db, i.colours, s.colours as Colour[]) : s.colours as Colour[];
  if (i.status && !Object.keys(ARTICLE_STATUS).includes(i.status)) throw badRequest('Status: active or inactive');
  if (i.name?.trim() && i.name.trim().toLowerCase() !== String(s.name).toLowerCase() && (await ctx.db.query('SELECT 1 FROM product_style WHERE lower(name)=lower($1) AND id<>$2', [i.name.trim(), s.id])).rowCount) throw badRequest('Another article already has this name');
  for (const gone of (s.sizes as string[]).filter((x) => !sizes.includes(x))) {
    if ((await ctx.db.query('SELECT 1 FROM sku WHERE style_id=$1 AND size=$2', [s.id, gone])).rowCount) throw invalidState(`Size ${gone} already has SKUs and cannot be removed`);
    if ((await ctx.db.query('SELECT 1 FROM bom_line l JOIN bom b ON b.id=l.bom_id WHERE b.style_id=$1 AND ($2 = ANY(l.sizes) OR l.qty_by_size ? $2)', [s.id, gone])).rowCount) throw invalidState(`Size ${gone} is used in a BOM and cannot be removed`);
  }
  for (const gone of (s.colours as Colour[]).filter((x) => !colours.some((c) => c.code === x.code))) {
    if ((await ctx.db.query('SELECT 1 FROM sku WHERE style_id=$1 AND colour_code=$2', [s.id, gone.code])).rowCount) throw invalidState(`Colour ${gone.code} already has SKUs and cannot be removed`);
    if ((await ctx.db.query('SELECT 1 FROM bom_line l JOIN bom b ON b.id=l.bom_id WHERE b.style_id=$1 AND $2 = ANY(l.colours)', [s.id, gone.code])).rowCount) throw invalidState(`Colour ${gone.code} is used in a BOM and cannot be removed`);
  }
  for (const gone of (s.cups as string[]).filter((x) => !cups.includes(x))) {
    if ((await ctx.db.query('SELECT 1 FROM sku WHERE style_id=$1 AND cup=$2', [s.id, gone])).rowCount) throw invalidState(`Cup ${gone} already has SKUs and cannot be removed`);
    if ((await ctx.db.query('SELECT 1 FROM bom_line l JOIN bom b ON b.id=l.bom_id WHERE b.style_id=$1 AND $2 = ANY(l.cups)', [s.id, gone])).rowCount) throw invalidState(`Cup ${gone} is used in a BOM and cannot be removed`);
  }
  if (cups.length && !(s.cups as string[]).length && (await ctx.db.query('SELECT 1 FROM sku WHERE style_id=$1', [s.id])).rowCount) throw invalidState('This article already has SKUs without a cup. Make a new article for the cup sizes');
  if (!cups.length && (s.cups as string[]).length && (await ctx.db.query(`SELECT 1 FROM sku WHERE style_id=$1 AND cup<>''`, [s.id])).rowCount) throw invalidState('SKUs with cups exist, so the cups cannot all be removed');
  const a = await articleFields(ctx.db, i, s);
  const status = i.status ?? s.status;
  const r = (await ctx.db.query(
    `UPDATE product_style SET name=$2, category=$3, description=$4, sizes=$5, colours=$6, brand_id=$7, category_id=$8, commodity=$9, cups=$10, packing=$11, pcs_per_pack=$12,
            rate=$13, mrp=$14, launched_on=$15, hsn_code=$16, gst_rate=$17, status=$18, version=version+1 WHERE id=$1 RETURNING *`,
    [s.id, i.name?.trim() || s.name, a.category ?? (i.category === undefined ? s.category : i.category || null), i.description ?? s.description, sizes, JSON.stringify(colours), a.brandId, a.categoryId, a.commodity, cups, a.packing, a.pcs,
     a.rate, a.mrp, a.launchedOn, a.hsn, a.gst, status])).rows[0];
  if (a.hsn !== s.hsn_code || a.gst !== s.gst_rate) await ctx.db.query('UPDATE item SET hsn_code=$2, gst_rate=$3 WHERE id IN (SELECT item_id FROM sku WHERE style_id=$1)', [s.id, a.hsn, a.gst]);
  await audit(ctx, { action: 'style.update', entityType: 'product_style', entityId: s.id,
    before: { name: s.name, status: s.status, sizes: s.sizes, colours: s.colours, cups: s.cups, packing: s.packing, rate: s.rate, mrp: s.mrp, brand: s.brand_id, category: s.category_id },
    after: { name: r.name, status, sizes, colours, cups, packing: a.packing, rate: a.rate, mrp: a.mrp, brand: a.brandId, category: a.categoryId } });
  return r;
}

/** Make the SKUs: one per chosen colour · cup · size. Existing ones are left alone. Each new SKU gets its piece (and box) barcode. */
export async function createSkus(ctx: Ctx, i: { styleId: string; combos?: { size: string; colour: string; cup?: string }[] }) {
  await assertCan(ctx.db, ctx.actor.id, 'article.edit', ANY);
  const s = (await ctx.db.query('SELECT * FROM product_style WHERE id=$1 FOR UPDATE', [i.styleId])).rows[0];
  if (!s) throw notFound('Article');
  if (s.status === 'disable') throw invalidState(`${s.code} is disabled. Make it active first`);
  // A combo article has one SKU per size and cup, of the colour MIX; its colours are what goes inside.
  const combo = !!s.combo_of;
  const colours: Colour[] = combo ? [{ code: 'MIX', name: 'Combo' }] : s.colours as Colour[]; const cups = (s.cups as string[]).length ? s.cups as string[] : [''];
  if (!colours.length) throw badRequest('Add at least one colour to the article first');
  const combos = i.combos ?? colours.flatMap((c) => cups.flatMap((cup) => (s.sizes as string[]).map((size) => ({ size, colour: c.code, cup }))));
  if (combo) {
    const parent = (await ctx.db.query('SELECT code FROM product_style WHERE id=$1', [s.combo_of])).rows[0];
    const lines = (await ctx.db.query('SELECT colour_code FROM combo_line WHERE style_id=$1', [s.id])).rows.map((r) => r.colour_code as string);
    for (const c of combos) for (const col of lines) {
      if (!(await ctx.db.query('SELECT 1 FROM sku WHERE style_id=$1 AND colour_code=$2 AND cup=$3 AND size=$4', [s.combo_of, col, (c.cup ?? '').toUpperCase(), c.size])).rowCount)
        throw invalidState(`${parent.code} has no SKU for ${col}${c.cup ? ' cup ' + c.cup.toUpperCase() : ''} size ${c.size} yet. Make the parent's SKUs first`);
    }
  }
  if (!combos.length) throw badRequest('Pick at least one size and colour');
  if (combos.length > 400) throw badRequest('Up to 400 SKUs at a time');
  const active = (await ctx.db.query(`SELECT approved_by FROM bom WHERE style_id=$1 AND status='active'`, [s.id])).rows[0];
  const type = (await ctx.db.query(`SELECT id FROM material_type WHERE kind='FG' AND status='active' ORDER BY code LIMIT 1`)).rows[0];
  const made: { id: string; code: string }[] = [];
  for (const c of combos) {
    const cup = (c.cup ?? '').toUpperCase();
    if (!(s.sizes as string[]).includes(c.size)) throw badRequest(`Size ${c.size} is not in this article`);
    const col = colours.find((x) => x.code === c.colour); if (!col) throw badRequest(`Colour ${c.colour} is not in this article`);
    if (!cups.includes(cup)) throw badRequest((s.cups as string[]).length ? `Cup ${cup || '(none)'} is not in this article` : 'This article has no cups');
    if ((await ctx.db.query('SELECT 1 FROM sku WHERE style_id=$1 AND size=$2 AND colour_code=$3 AND cup=$4', [s.id, c.size, c.colour, cup])).rowCount) continue;
    const code = combo ? `${s.code}-${cup ? cup + '-' : ''}${clean(c.size)}` : skuCode(s.code, col.code, c.size, cup);
    if (code.length > 40) throw badRequest(`SKU code ${code} is too long`);
    if ((await ctx.db.query('SELECT 1 FROM item WHERE code=$1', [code])).rowCount) throw badRequest(`The code ${code} is already used by another item`);
    const it = (await ctx.db.query(
      `INSERT INTO item(code,name,kind,stock_unit,tracking,status,attributes,created_by,approved_by,material_type_id,hsn_code,gst_rate,description)
       VALUES ($1,$2,'FG','PC','LOT',$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
      [code, `${s.name} · ${combo ? '' : col.name + ' · '}${cup ? cup + ' · ' : ''}${c.size}`, active || combo ? 'active' : 'draft', JSON.stringify({ style: s.code, size: c.size, colour: col.name, colourCode: col.code, ...(cup ? { cup } : {}), ...(combo ? { combo: true } : {}) }), ctx.actor.id, active?.approved_by ?? null, type?.id ?? null, s.hsn_code, s.gst_rate, s.description])).rows[0];
    const k = (await ctx.db.query(`INSERT INTO sku(style_id,item_id,code,size,colour_code,cup,created_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`, [s.id, it.id, code, c.size, c.colour, cup, ctx.actor.id])).rows[0];
    made.push({ id: k.id, code });
  }
  const eans = made.length ? await fillEans(ctx, s.id) : { made: 0 };
  await audit(ctx, { action: 'style.skus', entityType: 'product_style', entityId: s.id, after: { created: made.map((m) => m.code), barcodes: eans.made } });
  return { created: made.length, skipped: combos.length - made.length, codes: made.map((m) => m.code), barcodes: eans.made };
}

// ───────────────────────── reading ─────────────────────────
export async function listStyles(db: Db, userId: string) {
  await assertCan(db, userId, 'bom.view', ANY);
  return (await db.query(
    `SELECT s.id, s.code, s.name, s.category, s.status, s.version, s.sizes, s.colours, s.cups, s.packing, s.pcs_per_pack, s.rate::text, s.mrp::text, s.hsn_code, s.commodity, s.launched_on::text, s.gst_rate::text, (SELECT display_name FROM app_user u WHERE u.id=s.created_by) AS added_by,
            (SELECT count(*) FROM bom b WHERE b.style_id=s.id)::int AS n_boms, (SELECT count(DISTINCT l.pack_id) FROM sku_pack_line l JOIN sku k ON k.id=l.sku_id WHERE k.style_id=s.id)::int AS n_packs,
            s.brand_id, s.category_id, b.name AS brand, c.name AS category_name, s.combo_of, (SELECT p.code FROM product_style p WHERE p.id=s.combo_of) AS combo_of_code,
            (SELECT json_agg(json_build_object('colour', cl.colour_code, 'qty', cl.qty) ORDER BY cl.colour_code) FROM combo_line cl WHERE cl.style_id=s.id) AS combo_lines,
            (SELECT count(*) FROM product_style x WHERE x.combo_of=s.id)::int AS n_combos, cardinality(s.sizes) AS n_sizes, jsonb_array_length(s.colours) AS n_colours, cardinality(s.cups) AS n_cups,
            (SELECT count(*) FROM sku_ean e JOIN sku k ON k.id=e.sku_id WHERE k.style_id=s.id AND e.kind='piece')::int AS n_piece_bc,
            (SELECT count(*) FROM sku_ean e JOIN sku k ON k.id=e.sku_id WHERE k.style_id=s.id AND e.kind='box')::int AS n_box_bc,
            (SELECT count(*) FROM sku k WHERE k.style_id=s.id)::int AS n_skus,
            s.stop_stage, (SELECT count(DISTINCT k.colour_code) FROM sku k WHERE k.style_id=s.id AND k.closed_at IS NOT NULL)::int AS n_closed,
            (SELECT count(DISTINCT k.colour_code) FROM sku k WHERE k.style_id=s.id AND k.stop_stage IS NOT NULL)::int AS n_stopped,
            (SELECT b.version FROM bom b WHERE b.style_id=s.id AND b.status='active') AS active_version,
            (SELECT b.status FROM bom b WHERE b.style_id=s.id AND b.status IN ('draft','submitted')) AS open_status
       FROM product_style s LEFT JOIN brand b ON b.id=s.brand_id LEFT JOIN product_category c ON c.id=s.category_id ORDER BY s.code`)).rows;
}

export async function getStyle(db: Db, userId: string, id: string) {
  await assertCan(db, userId, 'bom.view', ANY);
  const style = (await db.query('SELECT s.*, u.display_name AS creator FROM product_style s LEFT JOIN app_user u ON u.id=s.created_by WHERE s.id=$1', [id])).rows[0];
  if (!style) throw notFound('Style');
  const skus = (await db.query(`SELECT k.id, k.code, k.size, k.colour_code, k.cup, i.id AS item_id, i.status, (SELECT code FROM sku_ean e WHERE e.sku_id=k.id AND e.kind='piece') AS ean_piece, (SELECT code FROM sku_ean e WHERE e.sku_id=k.id AND e.kind='box') AS ean_box FROM sku k JOIN item i ON i.id=k.item_id WHERE k.style_id=$1 ORDER BY k.colour_code, k.cup, array_position($2::text[], k.size)`, [id, style.sizes])).rows;
  const boms = (await db.query(
    `SELECT b.id, b.version, b.status, b.created_at, b.approved_at, b.effective_from, b.return_reason, b.created_by, b.submitted_by, cu.display_name AS creator, au.display_name AS approver,
            (SELECT count(*) FROM bom_line l WHERE l.bom_id=b.id)::int AS n_lines
       FROM bom b LEFT JOIN app_user cu ON cu.id=b.created_by LEFT JOIN app_user au ON au.id=b.approved_by WHERE b.style_id=$1 ORDER BY b.version DESC`, [id])).rows;
  return { style, skus, boms };
}

export async function getBom(db: Db, userId: string, id: string) {
  await assertCan(db, userId, 'bom.view', ANY);
  const bom = (await db.query(
    `SELECT b.*, cu.display_name AS creator, au.display_name AS approver, su.display_name AS submitter FROM bom b LEFT JOIN app_user cu ON cu.id=b.created_by LEFT JOIN app_user au ON au.id=b.approved_by LEFT JOIN app_user su ON su.id=b.submitted_by WHERE b.id=$1`, [id])).rows[0];
  if (!bom) throw notFound('BOM');
  const lines = (await db.query(
    `SELECT l.*, qty::text AS qty_t, i.code AS item_code, i.name AS item_name, i.kind AS item_kind, ji.code AS input_code, ji.name AS input_name, ji.stock_unit AS input_unit, jp.name AS job_partner
       FROM bom_line l JOIN item i ON i.id=l.item_id LEFT JOIN item ji ON ji.id=l.job_input_item_id LEFT JOIN partner jp ON jp.id=l.job_partner_id WHERE l.bom_id=$1 ORDER BY array_position(ARRAY['CUTTING','STITCHING','PACKING'], l.stage), l.line_no`, [id])).rows;
  const history = (await db.query(`SELECT a.at, a.action, a.reason, u.display_name AS who FROM audit_log a LEFT JOIN app_user u ON u.id=a.actor_id WHERE a.entity_type='bom' AND a.entity_id=$1 ORDER BY a.id DESC LIMIT 15`, [id])).rows;
  return { bom, lines, history };
}

type BomLineRow = { id: string; line_no: number; section: string; stage?: string; job_work?: boolean; job_process?: string | null; job_input_item_id?: string | null; job_loss_pct?: string; job_partner_id?: string | null; item_id: string; qty: string; unit: string; wastage_pct: string; sizes: string[] | null; colours: string[] | null; cups?: string[] | null; qty_by_size: Record<string, string>; note: string | null };
/** Does a BOM line apply to this size, colour and cup? A line with no list applies to all of them. */
export const applies = (l: Pick<BomLineRow, 'sizes' | 'colours' | 'cups'>, size: string, colour: string, cup = '') => (!l.sizes?.length || l.sizes.includes(size)) && (!l.colours?.length || l.colours.includes(colour)) && (!l.cups?.length || l.cups.includes(cup));
export const lineQty = (l: Pick<BomLineRow, 'qty' | 'qty_by_size' | 'wastage_pct'>, size: string) => {
  const base = l.qty_by_size && l.qty_by_size[size] != null ? num(l.qty_by_size[size]) : num(l.qty);
  return { net: r4(base), gross: r4(base * (1 + num(l.wastage_pct) / 100)) };
};

/** The cheapest approved price that is in force today for each material. */
async function bestRates(db: Db, itemIds: string[]) {
  if (!itemIds.length) return new Map<string, number>();
  // the cheapest purchase rate in force; a colour without its own uses its base material's
  const r = await db.query(`SELECT DISTINCT ON (x.id) x.id AS item_id, r.rate::text AS rate FROM item x JOIN rate r ON r.item_id IN (x.id, x.parent_id)
      WHERE x.id = ANY($1::uuid[]) AND r.kind='purchase' AND r.status IN ('approved','superseded') AND r.effective_from <= CURRENT_DATE AND (r.effective_to IS NULL OR r.effective_to >= CURRENT_DATE)
      ORDER BY x.id, (r.item_id = x.id) DESC, r.rate`, [itemIds]);
  return new Map<string, number>(r.rows.map((x) => [x.item_id as string, num(x.rate)]));
}

/** What one piece of one SKU needs, with the cost of the materials that have an approved price. */
export async function skuBom(db: Db, userId: string, i: { bomId: string; skuId: string }) {
  await assertCan(db, userId, 'bom.view', ANY);
  const b = (await db.query('SELECT * FROM bom WHERE id=$1', [i.bomId])).rows[0]; if (!b) throw notFound('BOM');
  const k = (await db.query('SELECT * FROM sku WHERE id=$1 AND style_id=$2', [i.skuId, b.style_id])).rows[0]; if (!k) throw notFound('SKU');
  const lines = (await db.query(`SELECT l.*, i.code AS item_code, i.name AS item_name, ji.code AS input_code FROM bom_line l JOIN item i ON i.id=l.item_id LEFT JOIN item ji ON ji.id=l.job_input_item_id WHERE l.bom_id=$1 ORDER BY array_position(ARRAY['CUTTING','STITCHING','PACKING'], l.stage), l.line_no`, [i.bomId])).rows as (BomLineRow & { item_code: string; item_name: string; input_code: string | null })[];
  const rates = await bestRates(db, lines.flatMap((l) => [l.item_id, ...(l.job_input_item_id ? [l.job_input_item_id] : [])]));
  const out = lines.filter((l) => applies(l, k.size, k.colour_code, k.cup)).map((l) => {
    const q = lineQty(l, k.size); const rate = rates.get(l.item_id) ?? null;
    const job = l.job_work && l.job_input_item_id ? { process: l.job_process ?? null, input_code: l.input_code, input_qty: jobInput(q.gross, num(l.job_loss_pct)), loss_pct: num(l.job_loss_pct) } : null;
    // a job-worked line is costed on the input bought (its job-work charge is not added here)
    const costRate = job ? rates.get(l.job_input_item_id!) ?? null : rate;
    return { line_no: l.line_no, stage: l.stage ?? stageOf(l.section), section: l.section, item_id: l.item_id, item_code: l.item_code, item_name: l.item_name, unit: l.unit, net: q.net, wastage_pct: num(l.wastage_pct), gross: q.gross, rate: costRate, cost: costRate == null ? null : r2((job ? job.input_qty : q.gross) * costRate), size_specific: l.qty_by_size?.[k.size] != null, note: l.note, job };
  });
  return { sku: k, lines: out, cost: r2(out.reduce((a, l) => a + (l.cost ?? 0), 0)), unpriced: out.filter((l) => l.cost == null).length };
}

/** Every SKU at a glance: how many materials and what they cost per piece. Also flags SKUs the BOM does not cover. */
export async function bomOverview(db: Db, userId: string, bomId: string) {
  await assertCan(db, userId, 'bom.view', ANY);
  const b = (await db.query('SELECT * FROM bom WHERE id=$1', [bomId])).rows[0]; if (!b) throw notFound('BOM');
  const skus = (await db.query('SELECT * FROM sku WHERE style_id=$1 ORDER BY colour_code, code', [b.style_id])).rows;
  const lines = (await db.query('SELECT * FROM bom_line WHERE bom_id=$1', [bomId])).rows as BomLineRow[];
  const rates = await bestRates(db, lines.flatMap((l) => [l.item_id, ...(l.job_input_item_id ? [l.job_input_item_id] : [])]));
  const buyOf = (l: BomLineRow) => (l.job_work && l.job_input_item_id ? l.job_input_item_id : l.item_id);
  return skus.map((k) => {
    const mine = lines.filter((l) => applies(l, k.size, k.colour_code, k.cup));
    const cost = mine.reduce((a, l) => { const g = lineQty(l, k.size).gross; const q = l.job_work ? jobInput(g, num(l.job_loss_pct)) : g; return a + (rates.has(buyOf(l)) ? q * rates.get(buyOf(l))! : 0); }, 0);
    return { id: k.id, code: k.code, size: k.size, colour: k.colour_code, lines: mine.length, cost: r2(cost), unpriced: mine.filter((l) => !rates.has(buyOf(l))).length };
  });
}

/** Total materials for a production plan (pieces per SKU) against what is in stock and already on order. */
export async function requirements(db: Db, userId: string, i: { bomId: string; plan: { skuId: string; qty: number }[] }) {
  await assertCan(db, userId, 'bom.view', ANY);
  const b = (await db.query('SELECT * FROM bom WHERE id=$1', [i.bomId])).rows[0]; if (!b) throw notFound('BOM');
  const plan = i.plan.filter((p) => p.qty > 0);
  if (!plan.length) throw badRequest('Enter how many pieces of at least one SKU');
  if (plan.some((p) => !Number.isFinite(p.qty) || p.qty > 10_000_000)) throw badRequest('Pieces: a positive number');
  const skus = (await db.query('SELECT * FROM sku WHERE style_id=$1', [b.style_id])).rows;
  const lines = (await db.query(`SELECT l.*, i.code AS item_code, i.name AS item_name, ji.code AS input_code, ji.name AS input_name, ji.stock_unit AS input_unit FROM bom_line l JOIN item i ON i.id=l.item_id LEFT JOIN item ji ON ji.id=l.job_input_item_id WHERE l.bom_id=$1`, [i.bomId])).rows as (BomLineRow & { item_code: string; item_name: string; input_code: string | null; input_name: string | null; input_unit: string | null })[];
  const need = new Map<string, { item_id: string; code: string; name: string; unit: string; section: string; stage: string; required: number; skus: Set<string>; job: { process: string | null; input_code: string; loss_pct: number } | null; for_job: string[] }>();
  let pieces = 0;
  for (const p of plan) {
    const k = skus.find((x) => x.id === p.skuId); if (!k) throw notFound('SKU');
    pieces += p.qty;
    for (const l of lines.filter((x) => applies(x, k.size, k.colour_code, k.cup))) {
      const g = lineQty(l, k.size).gross * p.qty; const stage = l.stage ?? stageOf(l.section);
      const e = need.get(l.item_id) ?? { item_id: l.item_id, code: l.item_code, name: l.item_name, unit: l.unit, section: l.section, stage, required: 0, skus: new Set<string>(), job: null, for_job: [] };
      e.required += g; e.skus.add(k.code); need.set(l.item_id, e);
      if (l.job_work && l.job_input_item_id) {
        e.job = { process: l.job_process ?? null, input_code: l.input_code!, loss_pct: num(l.job_loss_pct) };
        const x = need.get(l.job_input_item_id) ?? { item_id: l.job_input_item_id, code: l.input_code!, name: l.input_name!, unit: l.input_unit!, section: l.section, stage, required: 0, skus: new Set<string>(), job: null, for_job: [] };
        x.required += jobInput(g, num(l.job_loss_pct)); x.skus.add(k.code); if (!x.for_job.includes(l.item_code)) x.for_job.push(l.item_code); need.set(l.job_input_item_id, x);
      }
    }
  }
  const ids = [...need.keys()];
  const sites = await visibleSites(db, userId, 'inventory.view');
  const stock = new Map<string, number>((await db.query(
    `SELECT lot.item_id, sum(sl.qty)::text AS q FROM stock_ledger sl JOIN lot ON lot.id=sl.lot_id WHERE sl.status='ACCEPTED' AND lot.item_id = ANY($1::uuid[]) AND ($2::uuid[] IS NULL OR lot.site_id = ANY($2::uuid[])) GROUP BY 1`, [ids, sites])).rows.map((r) => [r.item_id as string, num(r.q)]));
  const onOrder = new Map<string, number>((await db.query(
    `SELECT pl.item_id, sum(pl.qty - pl.received_qty)::text AS q FROM po_line pl JOIN purchase_order p ON p.id=pl.po_id WHERE p.status IN ('approved','released','acknowledged','partial_receipt') AND pl.item_id = ANY($1::uuid[]) AND ($2::uuid[] IS NULL OR p.site_id = ANY($2::uuid[])) GROUP BY 1`, [ids, sites])).rows.map((r) => [r.item_id as string, num(r.q)]));
  const rates = await bestRates(db, ids);
  const rows = [...need.values()].map((e) => {
    const required = r4(e.required), have = r4(stock.get(e.item_id) ?? 0), ordered = r4(onOrder.get(e.item_id) ?? 0);
    const short = Math.max(0, r4(required - have - ordered)); const rate = rates.get(e.item_id) ?? null;
    // an item that comes back from job work is not bought: its shortage is sent out as input instead (counted on the input's row)
    const buy = e.job ? 0 : short;
    return { item_id: e.item_id, code: e.code, name: e.name, unit: e.unit, section: e.section, stage: e.stage, required, in_stock: have, on_order: ordered, short, rate, buy_cost: rate == null || !buy ? (buy ? null : 0) : r2(buy * rate), used_by: e.skus.size, job: e.job, for_job: e.for_job };
  }).sort((a, b) => STAGES.indexOf(a.stage as Stage) - STAGES.indexOf(b.stage as Stage) || Number(!!b.job) - Number(!!a.job) || a.code.localeCompare(b.code));
  return { pieces, rows, short_items: rows.filter((r) => r.short > 0 && !r.job).length, buy_cost: r2(rows.reduce((a, r) => a + (r.buy_cost ?? 0), 0)) };
}

// ───────────────────────── BOM versions ─────────────────────────
async function loadBom(db: Db, id: string, rev?: number) {
  const b = (await db.query('SELECT * FROM bom WHERE id=$1 FOR UPDATE', [id])).rows[0];
  if (!b) throw notFound('BOM');
  if (rev !== undefined && b.rev !== rev) throw staleVersion(rev, b.rev);
  return b;
}

/** Start a new version (a copy of the active one, or of another version). Only one version is edited at a time. */
/** blank: a new BOM from nothing; otherwise an edit, i.e. a copy of the version in use (or the one named). Either way it only applies once approved. */
export async function startBom(ctx: Ctx, i: { styleId: string; copyFromBomId?: string; blank?: boolean }) {
  await assertCan(ctx.db, ctx.actor.id, 'bom.create', ANY);
  const s = (await ctx.db.query('SELECT * FROM product_style WHERE id=$1 FOR UPDATE', [i.styleId])).rows[0];
  if (!s) throw notFound('Style');
  if (s.combo_of) throw invalidState(`${s.code} is a combo: it is packed from its parent's colour SKUs, so it has no BOM of its own`);
  const open = (await ctx.db.query(`SELECT version FROM bom WHERE style_id=$1 AND status IN ('draft','submitted')`, [s.id])).rows[0];
  if (open) throw invalidState(`Version ${open.version} is already being worked on. Finish or discard it first`);
  const from = i.blank ? null : i.copyFromBomId ? (await ctx.db.query('SELECT * FROM bom WHERE id=$1 AND style_id=$2', [i.copyFromBomId, s.id])).rows[0]
    : (await ctx.db.query(`SELECT * FROM bom WHERE style_id=$1 ORDER BY (status='active') DESC, version DESC LIMIT 1`, [s.id])).rows[0];
  if (i.copyFromBomId && !from) throw notFound('BOM to copy');
  const version = ((await ctx.db.query('SELECT max(version) AS v FROM bom WHERE style_id=$1', [s.id])).rows[0].v ?? 0) + 1;
  const b = (await ctx.db.query(`INSERT INTO bom(style_id, version, created_by, notes) VALUES ($1,$2,$3,$4) RETURNING *`, [s.id, version, ctx.actor.id, from ? `Edit of version ${from.version}` : 'New BOM'])).rows[0];
  if (from) await ctx.db.query(`INSERT INTO bom_line(bom_id,line_no,section,item_id,qty,unit,wastage_pct,sizes,colours,cups,qty_by_size,note,stage,job_work,job_process,job_input_item_id,job_loss_pct,job_partner_id) SELECT $1,line_no,section,item_id,qty,unit,wastage_pct,sizes,colours,cups,qty_by_size,note,stage,job_work,job_process,job_input_item_id,job_loss_pct,job_partner_id FROM bom_line WHERE bom_id=$2`, [b.id, from.id]);
  await audit(ctx, { action: 'bom.start', entityType: 'bom', entityId: b.id, after: { style: s.code, version, copiedFrom: from?.version ?? null } });
  return b;
}

/** Replace the lines of a draft. Checks every size, colour and material, and refuses the same material twice for the same size and colour. */
export async function saveBomLines(ctx: Ctx, i: { bomId: string; expectedRev: number; lines: LineInput[]; notes?: string }) {
  await assertCan(ctx.db, ctx.actor.id, 'bom.create', ANY);
  const b = await loadBom(ctx.db, i.bomId, i.expectedRev);
  if (b.status !== 'draft') throw invalidState(`This version is ${b.status}. Start a new version to change the materials`);
  if (b.created_by !== ctx.actor.id) throw forbidden('Only the person who started this version can change it');
  const s = (await ctx.db.query('SELECT * FROM product_style WHERE id=$1', [b.style_id])).rows[0];
  const sizes = s.sizes as string[]; const colourCodes = (s.colours as Colour[]).map((c) => c.code); const cupList = s.cups as string[];
  if (i.lines.length > 100) throw badRequest('A BOM can hold up to 100 lines');
  const own = new Set((await ctx.db.query('SELECT item_id FROM sku WHERE style_id=$1', [s.id])).rows.map((r) => r.item_id as string));
  const rows: { l: LineInput; unit: string; stage: Stage; section: Section; sizes: string[] | null; colours: string[] | null; cups: string[] | null; qbs: Record<string, string>; job: { input: string; process: string | null; loss: string; partner: string | null } | null }[] = [];
  for (const [n, l] of i.lines.entries()) {
    const at = `Line ${n + 1}`;
    if (l.section && !SECTIONS.includes(l.section)) throw badRequest(`${at}: pick a section`);
    if (l.stage && !(STAGES as readonly string[]).includes(l.stage)) throw badRequest(`${at}: stage is cutting, stitching or packing`);
    const it = (await ctx.db.query('SELECT id, code, kind, status, stock_unit FROM item WHERE id=$1', [l.itemId])).rows[0];
    if (!it) throw notFound(`${at}: material`);
    if (it.status !== 'active') throw invalidState(`${at}: ${it.code} is ${it.status}; only approved materials can go in a BOM`);
    if (it.kind === 'FG' || own.has(it.id)) throw badRequest(`${at}: ${it.code} is a finished garment, not a material`);
    if (await isBase(ctx.db, it.id)) throw badRequest(`${at}: ${it.code} comes in colours. Pick the colour (a line can be limited to the garment colours that use it)`);
    if (!NUM.test(String(l.qty ?? '').trim()) || num(l.qty) <= 0) throw badRequest(`${at}: quantity per piece must be a positive number`);
    if (l.wastagePct && (!NUM.test(l.wastagePct) || num(l.wastagePct) > 100)) throw badRequest(`${at}: wastage is 0 to 100 %`);
    const sz = l.sizes?.length ? l.sizes : null, co = l.colours?.length ? l.colours : null;
    if (sz && sz.some((x) => !sizes.includes(x))) throw badRequest(`${at}: a size is not in this style`);
    if (co && co.some((x) => !colourCodes.includes(x))) throw badRequest(`${at}: a colour is not in this style`);
    const cu = l.cups?.length ? l.cups : null;
    if (cu && cu.some((x) => !cupList.includes(x))) throw badRequest(`${at}: a cup is not in this article`);
    const qbs: Record<string, string> = {};
    for (const [k, v] of Object.entries(l.qtyBySize ?? {})) {
      if (v === '' || v == null) continue;
      if (!sizes.includes(k) || (sz && !sz.includes(k))) throw badRequest(`${at}: quantity given for size ${k}, which this line does not cover`);
      if (!NUM.test(String(v)) || num(v) <= 0) throw badRequest(`${at}: quantity for size ${k} must be a positive number`);
      qbs[k] = String(v);
    }
    let job: (typeof rows)[number]['job'] = null;
    if (l.jobWork) {
      if (!l.jobInputItemId) throw badRequest(`${at}: ${it.code} needs sub-contracting, so say which item is sent to the job worker`);
      if (l.jobInputItemId === it.id) throw badRequest(`${at}: the item sent for job work must differ from the one that comes back`);
      const inp = (await ctx.db.query('SELECT code, status, kind FROM item WHERE id=$1', [l.jobInputItemId])).rows[0];
      if (!inp) throw notFound(`${at}: input item`);
      if (inp.status !== 'active') throw invalidState(`${at}: ${inp.code} is ${inp.status}; only approved materials can be sent for job work`);
      const loss = String(l.jobLossPct ?? '0').trim() || '0';
      if (!NUM.test(loss) || num(loss) >= 90) throw badRequest(`${at}: shrinkage / wastage in job work is 0 to 89 %`);
      if (l.jobPartnerId && !(await ctx.db.query('SELECT 1 FROM partner WHERE id=$1 AND is_subcontractor', [l.jobPartnerId])).rowCount) throw badRequest(`${at}: pick a sub-contracting vendor`);
      job = { input: l.jobInputItemId, process: l.jobProcess?.trim().slice(0, 60) || null, loss, partner: l.jobPartnerId || null };
    }
    rows.push({ l, unit: it.stock_unit, stage: l.stage ?? stageOf(it.kind), section: l.section ?? sectionOf(it.kind), sizes: sz, colours: co, cups: cu, qbs, job });
  }
  // the same material may not be counted twice for one size and colour
  for (const size of sizes) for (const col of colourCodes.length ? colourCodes : ['']) for (const cup of cupList.length ? cupList : ['']) {
    const seen = new Map<string, number>();
    rows.forEach((r, n) => { if (!applies({ sizes: r.sizes, colours: r.colours, cups: r.cups }, size, col, cup)) return; if (seen.has(r.l.itemId)) throw badRequest(`Lines ${seen.get(r.l.itemId)! + 1} and ${n + 1} use the same material for size ${size}${col ? ' in ' + col : ''}${cup ? ', cup ' + cup : ''}. Split them by size, colour or cup, or merge them`); seen.set(r.l.itemId, n); });
  }
  await ctx.db.query('DELETE FROM bom_line WHERE bom_id=$1', [b.id]);
  for (const [n, r] of rows.entries())
    await ctx.db.query(`INSERT INTO bom_line(bom_id,line_no,section,item_id,qty,unit,wastage_pct,sizes,colours,cups,qty_by_size,note,stage,job_work,job_process,job_input_item_id,job_loss_pct,job_partner_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
      [b.id, n + 1, r.section, r.l.itemId, String(r.l.qty).trim(), r.unit, r.l.wastagePct || '0', r.sizes, r.colours, r.cups, JSON.stringify(r.qbs), r.l.note?.trim().slice(0, 200) || null,
       r.stage, !!r.job, r.job?.process ?? null, r.job?.input ?? null, r.job?.loss ?? '0', r.job?.partner ?? null]);
  const u = (await ctx.db.query('UPDATE bom SET rev=rev+1, notes=COALESCE($2, notes), return_reason=NULL WHERE id=$1 RETURNING *', [b.id, i.notes ?? null])).rows[0];
  await audit(ctx, { action: 'bom.save', entityType: 'bom', entityId: b.id, after: { lines: rows.length } });
  return u;
}

/** Problems that stop a BOM going for approval. */
export async function checkBom(db: Db, bomId: string) {
  const b = (await db.query('SELECT * FROM bom WHERE id=$1', [bomId])).rows[0]; if (!b) throw notFound('BOM');
  const skus = (await db.query('SELECT * FROM sku WHERE style_id=$1 ORDER BY code', [b.style_id])).rows;
  const lines = (await db.query('SELECT * FROM bom_line WHERE bom_id=$1', [bomId])).rows as BomLineRow[];
  const problems: string[] = [];
  if (!skus.length) problems.push('The style has no SKUs yet. Create the sizes and colours first');
  if (!lines.length) problems.push('The BOM has no materials');
  const bare = skus.filter((k) => !lines.some((l) => applies(l, k.size, k.colour_code, k.cup)));
  if (lines.length && bare.length) problems.push(`${bare.length} SKU${bare.length === 1 ? '' : 's'} would get no materials: ${bare.slice(0, 4).map((k) => k.code).join(', ')}${bare.length > 4 ? '…' : ''}`);
  const noFabric = skus.filter((k) => lines.length && !lines.some((l) => l.section === 'FABRIC' && applies(l, k.size, k.colour_code, k.cup)));
  const warnings = noFabric.length ? [`${noFabric.length} SKU${noFabric.length === 1 ? ' has' : 's have'} no fabric line (${noFabric.slice(0, 3).map((k) => k.code).join(', ')}${noFabric.length > 3 ? '…' : ''}). Fine for accessories, check it is intended`] : [];
  return { problems, warnings };
}

export async function submitBom(ctx: Ctx, i: { bomId: string; expectedRev: number }) {
  await assertCan(ctx.db, ctx.actor.id, 'bom.create', ANY);
  const b = await loadBom(ctx.db, i.bomId, i.expectedRev);
  if (b.status !== 'draft') throw invalidState(`This version is ${b.status}`);
  if (b.created_by !== ctx.actor.id) throw forbidden('Only the person who started this version can send it');
  const c = await checkBom(ctx.db, b.id);
  if (c.problems.length) throw badRequest(c.problems[0]);
  const u = (await ctx.db.query(`UPDATE bom SET status='submitted', submitted_by=$2, rev=rev+1 WHERE id=$1 RETURNING *`, [b.id, ctx.actor.id])).rows[0];
  await audit(ctx, { action: 'bom.submit', entityType: 'bom', entityId: b.id });
  return u;
}

/** The person who made or sent a version takes it back from approval to change it. */
export async function withdrawBom(ctx: Ctx, i: { bomId: string; expectedRev: number }) {
  await assertCan(ctx.db, ctx.actor.id, 'bom.create', ANY);
  const b = await loadBom(ctx.db, i.bomId, i.expectedRev);
  if (b.status !== 'submitted') throw invalidState('Only a version waiting for approval can be taken back');
  if (b.created_by !== ctx.actor.id && b.submitted_by !== ctx.actor.id) throw forbidden('Only the person who made or sent this version can take it back');
  const u = (await ctx.db.query(`UPDATE bom SET status='draft', rev=rev+1 WHERE id=$1 RETURNING *`, [b.id])).rows[0];
  await audit(ctx, { action: 'bom.withdraw', entityType: 'bom', entityId: b.id });
  return u;
}

export async function returnBom(ctx: Ctx, i: { bomId: string; expectedRev: number; reason: string }) {
  await assertCan(ctx.db, ctx.actor.id, 'bom.approve', ANY);
  if (!i.reason?.trim()) throw badRequest('Say what needs changing');
  const b = await loadBom(ctx.db, i.bomId, i.expectedRev);
  if (b.status !== 'submitted') throw invalidState('Only a version waiting for approval can be sent back');
  const u = (await ctx.db.query(`UPDATE bom SET status='draft', return_reason=$2, rev=rev+1 WHERE id=$1 RETURNING *`, [b.id, i.reason.trim()])).rows[0];
  await audit(ctx, { action: 'bom.return', entityType: 'bom', entityId: b.id, reason: i.reason.trim() });
  return u;
}

/** A different person approves. The new version becomes the active one and the SKUs become usable items. */
async function approveBomNow(ctx: Ctx, i: { bomId: string; expectedRev: number }) {
  await assertCan(ctx.db, ctx.actor.id, 'bom.approve', ANY);
  const b = await loadBom(ctx.db, i.bomId, i.expectedRev);
  if (b.status !== 'submitted') throw invalidState(`This version is ${b.status}, not waiting for approval`);
  assertIndependent(ctx.actor.id, b.created_by, 'BOM');
  assertIndependent(ctx.actor.id, b.submitted_by, 'BOM');
  const c = await checkBom(ctx.db, b.id);
  if (c.problems.length) throw badRequest(c.problems[0]);
  await ctx.db.query(`UPDATE bom SET status='superseded' WHERE style_id=$1 AND status='active'`, [b.style_id]);
  const u = (await ctx.db.query(`UPDATE bom SET status='active', approved_by=$2, approved_at=now(), effective_from=CURRENT_DATE, rev=rev+1 WHERE id=$1 RETURNING *`, [b.id, ctx.actor.id])).rows[0];
  const act = await ctx.db.query(`UPDATE item SET status='active', approved_by=$2, version=version+1 WHERE status='draft' AND id IN (SELECT item_id FROM sku WHERE style_id=$1) RETURNING id`, [b.style_id, ctx.actor.id]);
  await audit(ctx, { action: 'bom.approve', entityType: 'bom', entityId: b.id, after: { version: b.version, skusActivated: act.rowCount } });
  return u;
}

export async function discardBom(ctx: Ctx, i: { bomId: string; expectedRev: number }) {
  await assertCan(ctx.db, ctx.actor.id, 'bom.create', ANY);
  const b = await loadBom(ctx.db, i.bomId, i.expectedRev);
  if (b.status !== 'draft') throw invalidState('Only a draft can be discarded');
  if (b.created_by !== ctx.actor.id) throw forbidden('Only the person who started this version can discard it');
  await ctx.db.query('DELETE FROM bom_line WHERE bom_id=$1', [b.id]);
  await ctx.db.query('DELETE FROM bom WHERE id=$1', [b.id]);
  await audit(ctx, { action: 'bom.discard', entityType: 'bom', entityId: b.id, before: { version: b.version } });
}

// ───────────────────────── packs (the final box) ─────────────────────────
export type PackInput = { code: string; name: string; notes?: string; skus: { skuId: string; qty: number }[]; materials?: { itemId: string; qty: string }[] };

/** Make a pack: one sellable box item holding several SKUs, with its packing materials. */
export async function createPack(ctx: Ctx, i: PackInput) {
  await assertCan(ctx.db, ctx.actor.id, 'bom.create', ANY);
  const code = (i.code ?? '').trim().toUpperCase();
  if (!/^[A-Z0-9][A-Z0-9-]{1,31}$/.test(code)) throw badRequest('Pack code: 2 to 32 capital letters, digits or dashes, like BRF-01-3PK');
  if (!i.name?.trim()) throw badRequest('Give the pack a name');
  if (!i.skus?.length) throw badRequest('Add at least one SKU to the pack');
  if (i.skus.length > 60) throw badRequest('Up to 60 SKUs in one pack');
  const seen = new Set<string>();
  for (const [n, l] of i.skus.entries()) {
    if (!Number.isInteger(l.qty) || l.qty < 1 || l.qty > 1000) throw badRequest(`SKU line ${n + 1}: quantity must be a whole number from 1 to 1000`);
    if (seen.has(l.skuId)) throw badRequest(`SKU line ${n + 1}: the same SKU is listed twice. Raise its quantity instead`); seen.add(l.skuId);
    if (!(await ctx.db.query('SELECT 1 FROM sku WHERE id=$1', [l.skuId])).rowCount) throw notFound(`SKU on line ${n + 1}`);
  }
  const mats = i.materials ?? []; const ms = new Set<string>();
  for (const [n, m] of mats.entries()) {
    if (!NUM.test(m.qty) || num(m.qty) <= 0) throw badRequest(`Material ${n + 1}: enter a quantity above zero`);
    if (ms.has(m.itemId)) throw badRequest(`Material ${n + 1} is listed twice`); ms.add(m.itemId);
    const it = (await ctx.db.query('SELECT kind, status FROM item WHERE id=$1', [m.itemId])).rows[0];
    if (!it) throw notFound(`Material ${n + 1}`);
    if (it.kind !== 'PACKING') throw badRequest(`Material ${n + 1}: only packing materials go into a pack`);
    if (it.status !== 'active') throw badRequest(`Material ${n + 1} is not approved yet`);
  }
  if ((await ctx.db.query('SELECT 1 FROM sku_pack WHERE code=$1', [code])).rowCount || (await ctx.db.query('SELECT 1 FROM item WHERE code=$1', [code])).rowCount) throw badRequest(`The code ${code} is already used`);
  const first = (await ctx.db.query('SELECT s.style_id, st.hsn_code, st.gst_rate FROM sku s JOIN product_style st ON st.id=s.style_id WHERE s.id=$1', [i.skus[0].skuId])).rows[0];
  const type = (await ctx.db.query(`SELECT id FROM material_type WHERE kind='FG' AND status='active' ORDER BY code LIMIT 1`)).rows[0];
  const pieces = i.skus.reduce((a, l) => a + l.qty, 0);
  const item = (await ctx.db.query(
    `INSERT INTO item(code,name,kind,stock_unit,tracking,status,attributes,created_by,approved_by,material_type_id,hsn_code,gst_rate)
     VALUES ($1,$2,'FG','PC','LOT','active',$3,$4,$4,$5,$6,$7) RETURNING id`,
    [code, i.name.trim(), JSON.stringify({ pack: true, pieces }), ctx.actor.id, type?.id ?? null, first.hsn_code, first.gst_rate])).rows[0];
  // the pack gets its own barcode straight away
  const p = (await ctx.db.query(`INSERT INTO sku_pack(code,name,item_id,notes,created_by,ean) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`, [code, i.name.trim(), item.id, i.notes?.trim() || null, ctx.actor.id, await nextEan(ctx.db)])).rows[0];
  for (const l of i.skus) await ctx.db.query(`INSERT INTO sku_pack_line(pack_id,kind,sku_id,qty) VALUES ($1,'SKU',$2,$3)`, [p.id, l.skuId, l.qty]);
  for (const m of mats) await ctx.db.query(`INSERT INTO sku_pack_line(pack_id,kind,item_id,qty) VALUES ($1,'MATERIAL',$2,$3)`, [p.id, m.itemId, m.qty]);
  await audit(ctx, { action: 'pack.create', entityType: 'sku_pack', entityId: p.id, after: { code, pieces, skus: i.skus.length, materials: mats.length, ean: p.ean } });
  return { ...p, pieces };
}

export async function listPacks(db: Db, userId: string) {
  await assertCan(db, userId, 'bom.view', ANY);
  return (await db.query(
    `SELECT p.id, p.code, p.name, p.notes, p.status, p.ean,
            COALESCE((SELECT sum(qty) FROM sku_pack_line WHERE pack_id=p.id AND kind='SKU'),0)::int AS pieces,
            (SELECT count(*) FROM sku_pack_line WHERE pack_id=p.id AND kind='SKU')::int AS sku_lines,
            COALESCE((SELECT json_agg(json_build_object('kind',l.kind,'code',COALESCE(s.code,i.code),'name',COALESCE(si.name,i.name),'qty',l.qty) ORDER BY l.kind DESC, COALESCE(s.code,i.code))
                      FROM sku_pack_line l LEFT JOIN sku s ON s.id=l.sku_id LEFT JOIN item si ON si.id=s.item_id LEFT JOIN item i ON i.id=l.item_id WHERE l.pack_id=p.id),'[]') AS lines
       FROM sku_pack p ORDER BY p.code`)).rows;
}

export async function setPackStatus(ctx: Ctx, i: { packId: string; status: 'active' | 'inactive' }) {
  await assertCan(ctx.db, ctx.actor.id, 'bom.create', ANY);
  const r = (await ctx.db.query('UPDATE sku_pack SET status=$2 WHERE id=$1 RETURNING id, code', [i.packId, i.status])).rows[0];
  if (!r) throw notFound('Pack');
  await ctx.db.query('UPDATE item SET status=$2 WHERE id=(SELECT item_id FROM sku_pack WHERE id=$1)', [i.packId, i.status === 'active' ? 'active' : 'inactive']);
  await audit(ctx, { action: 'pack.status', entityType: 'sku_pack', entityId: r.id, after: { status: i.status } });
  return r;
}

// ── owner approval: these master commands wait for the owner (see core/governance.ts) ──
export const createStyle = govern('article.create.style', createStyleNow, async (ctx: Ctx, i: ArticleInput & { code: string; name: string; category?: string; description?: string; hsnCode?: string; gstRate?: string; sizes: string[]; colours: (Colour | { code: string; name?: string } | string)[] }): Promise<Meta> => ({ entityType: 'product_style', summary: `New article ${i.code?.toUpperCase()} · ${i.name}` }));
export const updateStyle = govern('article.update.style', updateStyleNow, async (ctx: Ctx, i: ArticleInput & { styleId: string; expectedVersion: number; name?: string; category?: string; description?: string; hsnCode?: string; gstRate?: string; sizes?: string[]; colours?: (Colour | { code: string; name?: string } | string)[]; status?: 'active' | 'disable' }): Promise<Meta> => ({ entityType: 'product_style', entityId: i.styleId, summary: `Change article ${await label(ctx.db, 'product_style', i.styleId)}: ${fieldsOf(i)}` }));
export const approveBom = govern('bom.approve', approveBomNow, async (ctx: Ctx, i: { bomId: string; expectedRev: number }): Promise<Meta> => await (async () => { const b = (await ctx.db.query('SELECT b.version, s.code, s.name FROM bom b JOIN product_style s ON s.id=b.style_id WHERE b.id=$1', [i.bomId])).rows[0]; return { entityType: 'bom', entityId: i.bomId, summary: b ? `Approve BOM version ${b.version} of ${b.code} · ${b.name}` : 'Approve a BOM' }; })());

/** New article with every colour · cup · size as a SKU (and its barcodes), as one change for the owner to approve. */
async function createArticleNow(ctx: Ctx, i: Parameters<typeof createStyleNow>[1]) {
  const s = await createStyle(ctx, i); if (s.status !== 'disable') await createSkus(ctx, { styleId: s.id }); return s;
}
/** Change an article and make the SKUs for any new colour, cup or size, as one change. */
async function saveArticleNow(ctx: Ctx, i: Parameters<typeof updateStyleNow>[1]) {
  const s = await updateStyle(ctx, i); if (s.status !== 'disable') await createSkus(ctx, { styleId: s.id }); return s;
}
export const createArticle = govern('article.create', createArticleNow, async (_ctx: Ctx, i: Parameters<typeof createStyleNow>[1]): Promise<Meta> => ({ entityType: 'product_style', summary: `New article ${i.code?.toUpperCase()} · ${i.name} (${i.colours.length} colour${i.colours.length === 1 ? '' : 's'}, ${i.sizes.length} size${i.sizes.length === 1 ? '' : 's'})` }));
export const saveArticle = govern('article.update', saveArticleNow, async (ctx: Ctx, i: Parameters<typeof updateStyleNow>[1]): Promise<Meta> => ({ entityType: 'product_style', entityId: i.styleId, summary: `Change article ${await label(ctx.db, 'product_style', i.styleId)}: ${fieldsOf(i)}` }));

/** BOM approvals: every version waiting for approval, with what it holds by stage and its cost per piece; and the latest decisions. */
export async function bomApprovals(db: Db, userId: string) {
  await assertCan(db, userId, 'bom.view', ANY);
  const waiting = (await db.query(`SELECT b.id, b.version, b.rev, b.notes, b.created_by, b.submitted_by, s.id AS style_id, s.code, s.name, cu.display_name AS creator, su.display_name AS submitter,
      (SELECT a.at FROM audit_log a WHERE a.entity_type='bom' AND a.entity_id=b.id AND a.action='bom.submit' ORDER BY a.id DESC LIMIT 1) AS sent_at,
      (SELECT x.version FROM bom x WHERE x.style_id=b.style_id AND x.status='active') AS active_version,
      (SELECT json_agg(json_build_object('stage', l.stage, 'code', i.code, 'name', i.name, 'qty', l.qty::text, 'unit', l.unit, 'waste', l.wastage_pct::text, 'job', l.job_work, 'process', l.job_process, 'input', ji.code, 'loss', l.job_loss_pct::text)
              ORDER BY array_position(ARRAY['CUTTING','STITCHING','PACKING'], l.stage), l.line_no) FROM bom_line l JOIN item i ON i.id=l.item_id LEFT JOIN item ji ON ji.id=l.job_input_item_id WHERE l.bom_id=b.id) AS lines
    FROM bom b JOIN product_style s ON s.id=b.style_id LEFT JOIN app_user cu ON cu.id=b.created_by LEFT JOIN app_user su ON su.id=b.submitted_by
    WHERE b.status='submitted' ORDER BY sent_at NULLS LAST`)).rows;
  const decided = (await db.query(`SELECT a.at, a.action, a.reason, u.display_name AS who, s.code, s.name, b.version FROM audit_log a JOIN bom b ON b.id=a.entity_id JOIN product_style s ON s.id=b.style_id LEFT JOIN app_user u ON u.id=a.actor_id
    WHERE a.entity_type='bom' AND a.action IN ('bom.approve','bom.return','bom.submit') ORDER BY a.id DESC LIMIT 15`)).rows;
  const costs = new Map<string, number | null>();
  for (const b of waiting) { const o = await bomOverview(db, userId, b.id); costs.set(b.id, o.length ? r2(o.reduce((a, k) => a + k.cost, 0) / o.length) : null); }
  return { waiting: waiting.map((b) => ({ ...b, avg_cost: costs.get(b.id) ?? null })), decided, approve: await can(db, userId, 'bom.approve', ANY) };
}
