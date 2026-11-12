// Master data: material types, materials (items), vendors and clients (partners) — profile, contacts, addresses, status, bulk add.
import type { Ctx } from '../core/command.js';
import { govern, label, fieldsOf, type Meta } from '../core/governance.js';
import type { Db } from '../db/pool.js';
import { assertCan, can } from '../core/permissions.js';
import { audit } from '../core/audit.js';
import { badRequest, invalidState, notFound, staleVersion } from '../core/errors.js';

const ANY = { anySite: true } as const;
export const KINDS = ['FABRIC', 'TRIM', 'CUP', 'PACKING', 'PROCESS', 'WIP', 'FG'] as const;
export const GSTIN_RE = /^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
export const PAN_RE = /^[A-Z]{5}\d{4}[A-Z]$/;
export type AttrDef = { key: string; label: string; type: 'number' | 'text'; unit?: string; required?: boolean };

/** Parse "Width|number|cm|required" lines into an attribute schema (one per line). */
export function parseAttrs(text: string): AttrDef[] {
  const out: AttrDef[] = [];
  for (const line of text.split('\n').map((l) => l.trim()).filter(Boolean)) {
    const [label, type = 'text', unit = '', req = ''] = line.split('|').map((x) => x.trim());
    const key = label.split(/[^A-Za-z0-9]+/).filter(Boolean).map((w, n) => (n ? w[0].toUpperCase() + w.slice(1).toLowerCase() : w.toLowerCase())).join('');
    if (!key) throw badRequest(`Bad attribute line "${line}"`);
    if (type !== 'number' && type !== 'text') throw badRequest(`Attribute "${label}": type must be number or text`);
    if (out.some((a) => a.key === key)) throw badRequest(`Attribute "${label}" is listed twice`);
    out.push({ key, label, type, ...(unit ? { unit } : {}), ...(/^req/i.test(req) || /^req/i.test(unit) ? { required: true } : {}) });
    if (/^req/i.test(unit)) delete (out[out.length - 1] as AttrDef).unit;
  }
  return out;
}
export const attrsToText = (a: AttrDef[]) => a.map((x) => [x.label, x.type, x.unit ?? '', x.required ? 'required' : ''].join('|').replace(/\|+$/, '')).join('\n');

/** Check an item's attributes against its type's schema; returns the cleaned object. */
export function checkAttrs(schema: AttrDef[], given: Record<string, unknown> = {}): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const a of schema) {
    const v = given[a.key];
    if (v === undefined || v === null || v === '') { if (a.required) throw badRequest(`${a.label} is required for this material type`); continue; }
    if (a.type === 'number') { const n = Number(v); if (!Number.isFinite(n) || n < 0) throw badRequest(`${a.label} must be a number`); out[a.key] = n; }
    else out[a.key] = String(v).trim();
  }
  for (const k of Object.keys(given)) if (!(k in out) && !schema.some((a) => a.key === k)) out[k] = given[k]; // keep legacy keys (e.g. widthCm)
  return out;
}

// ───────────────────────── Material types ─────────────────────────
/**
 * Units of a type. defaultUnit is the BOM unit, the main unit for stock. purchaseFactor = BOM units in one purchase unit;
 * altFactor = alternate units in one BOM unit; purchasePack = purchase units in one pack (buy whole packs).
 */
export type TypeUnits = { purchaseUnit?: string | null; purchaseFactor?: string | number | null; altUnit?: string | null; altFactor?: string | number | null; purchasePack?: string | number | null };
const POS = /^\d{1,9}(\.\d{1,6})?$/;
async function checkUnits(db: Db, bomUnit: string, u: TypeUnits) {
  const unitOk = async (c: string, what: string) => { if (!(await db.query('SELECT 1 FROM unit WHERE code=$1', [c])).rowCount) throw badRequest(`${what}: unknown unit ${c}`); };
  const num = (v: unknown, what: string) => { const s = String(v ?? '').trim(); if (!POS.test(s) || Number(s) <= 0) throw badRequest(`${what}: a number above zero, up to 6 decimals`); return s; };
  let purchaseUnit = u.purchaseUnit || null, purchaseFactor = null as string | null, altUnit = u.altUnit || null, altFactor = null as string | null, purchasePack = null as string | null;
  if (purchaseUnit) { await unitOk(purchaseUnit, 'Purchase unit'); purchaseFactor = purchaseUnit === bomUnit ? '1' : num(u.purchaseFactor, `How many ${bomUnit} in one ${purchaseUnit}`); }
  if (altUnit) {
    await unitOk(altUnit, 'Alternate unit'); if (altUnit === bomUnit) throw badRequest('The alternate unit must differ from the BOM unit');
    // fabric in KG shown in metres (or the other way): left blank, each roll's own width and GSM from quality check decide it
    altFactor = byRoll(bomUnit, altUnit) && (u.altFactor == null || String(u.altFactor).trim() === '') ? null : num(u.altFactor, `How many ${altUnit} in one ${bomUnit}`);
  }
  if (u.purchasePack != null && String(u.purchasePack).trim() !== '') purchasePack = num(u.purchasePack, 'Purchase pack');
  return { purchaseUnit, purchaseFactor, altUnit, altFactor, purchasePack };
}

async function createMaterialTypeNow(ctx: Ctx, i: TypeUnits & { code: string; name: string; kind: string; defaultUnit: string; tracking?: string; prefix?: string; attrs?: AttrDef[] }) {
  await assertCan(ctx.db, ctx.actor.id, 'mtype.manage', ANY);
  const code = i.code.trim().toUpperCase();
  if (!/^[A-Z0-9-]{2,12}$/.test(code)) throw badRequest('Type code: 2–12 letters, digits or dashes');
  if (!i.name.trim()) throw badRequest('Name is required');
  if (!KINDS.includes(i.kind as never)) throw badRequest(`Unknown kind ${i.kind}`);
  if (!(await ctx.db.query('SELECT 1 FROM unit WHERE code=$1', [i.defaultUnit])).rowCount) throw badRequest(`Unknown unit ${i.defaultUnit}`);
  if ((await ctx.db.query('SELECT 1 FROM material_type WHERE code=$1 OR lower(name)=lower($2)', [code, i.name.trim()])).rowCount) throw badRequest('A material type with this code or name already exists');
  const prefix = (i.prefix || code.slice(0, 3)).toUpperCase();
  const u = await checkUnits(ctx.db, i.defaultUnit, i);
  const r = await ctx.db.query(
    `INSERT INTO material_type(code,name,kind,default_unit,tracking,attr_schema,code_prefix,created_by,purchase_unit,purchase_factor,alt_unit,alt_factor,purchase_pack) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
    [code, i.name.trim(), i.kind, i.defaultUnit, i.tracking ?? 'LOT', JSON.stringify(i.attrs ?? []), prefix, ctx.actor.id, u.purchaseUnit, u.purchaseFactor, u.altUnit, u.altFactor, u.purchasePack]);
  await audit(ctx, { action: 'mtype.create', entityType: 'material_type', entityId: r.rows[0].id, after: r.rows[0] });
  return r.rows[0];
}

/** Change a type. Its BOM (stock) unit can only change while no material uses the type; purchase and alternate units and the pack can change any time. */
async function updateMaterialTypeNow(ctx: Ctx, i: TypeUnits & { id: string; name?: string; attrs?: AttrDef[]; status?: 'active' | 'inactive'; tracking?: string; defaultUnit?: string }) {
  await assertCan(ctx.db, ctx.actor.id, 'mtype.manage', ANY);
  const t = (await ctx.db.query('SELECT * FROM material_type WHERE id=$1 FOR UPDATE', [i.id])).rows[0];
  if (!t) throw notFound('Material type');
  const bom = i.defaultUnit || t.default_unit;
  if (bom !== t.default_unit) {
    if (!(await ctx.db.query('SELECT 1 FROM unit WHERE code=$1', [bom])).rowCount) throw badRequest(`Unknown unit ${bom}`);
    if ((await ctx.db.query('SELECT 1 FROM item WHERE material_type_id=$1', [t.id])).rowCount) throw invalidState(`Materials of this type already count stock in ${t.default_unit}, so the BOM unit cannot change`);
  }
  const unitsGiven = ['purchaseUnit', 'purchaseFactor', 'altUnit', 'altFactor', 'purchasePack'].some((k) => (i as Record<string, unknown>)[k] !== undefined);
  const u = unitsGiven ? await checkUnits(ctx.db, bom, {
    purchaseUnit: i.purchaseUnit === undefined ? t.purchase_unit : i.purchaseUnit, purchaseFactor: i.purchaseFactor === undefined ? t.purchase_factor : i.purchaseFactor,
    altUnit: i.altUnit === undefined ? t.alt_unit : i.altUnit, altFactor: i.altFactor === undefined ? t.alt_factor : i.altFactor, purchasePack: i.purchasePack === undefined ? t.purchase_pack : i.purchasePack,
  }) : { purchaseUnit: t.purchase_unit, purchaseFactor: t.purchase_factor, altUnit: t.alt_unit, altFactor: t.alt_factor, purchasePack: t.purchase_pack };
  const r = await ctx.db.query(
    `UPDATE material_type SET name=$2, attr_schema=$3, status=$4, tracking=$5, default_unit=$6, purchase_unit=$7, purchase_factor=$8, alt_unit=$9, alt_factor=$10, purchase_pack=$11 WHERE id=$1 RETURNING *`,
    [i.id, i.name?.trim() || t.name, JSON.stringify(i.attrs ?? t.attr_schema), i.status ?? t.status, i.tracking ?? t.tracking, bom, u.purchaseUnit, u.purchaseFactor, u.altUnit, u.altFactor, u.purchasePack]);
  await audit(ctx, { action: 'mtype.update', entityType: 'material_type', entityId: i.id, before: t, after: r.rows[0] });
  return r.rows[0];
}

export async function listMaterialTypes(db: Db, userId: string) {
  if (!(await can(db, userId, 'item.view', ANY))) return [];
  return (await db.query(
    `SELECT t.*, (SELECT count(*) FROM item i WHERE i.material_type_id=t.id)::int AS items,
            (SELECT count(*) FROM item i WHERE i.material_type_id=t.id AND i.status='active')::int AS active_items
       FROM material_type t ORDER BY t.kind, t.name`)).rows;
}
/** Buying units of items, from their type: the purchase unit and how many stock units it holds, the pack, and the step (stock units in one pack). */
export async function itemUnits(db: Db, itemIds: string[]) {
  const rows = (await db.query(
    `SELECT i.id, i.code, i.stock_unit, COALESCE(i.purchase_unit, t.purchase_unit) AS purchase_unit, COALESCE(i.purchase_factor, t.purchase_factor)::float AS purchase_factor, t.alt_unit,
            COALESCE(i.alt_factor, t.alt_factor)::float AS alt_factor, COALESCE(i.purchase_pack, t.purchase_pack)::float AS purchase_pack
       FROM item i LEFT JOIN material_type t ON t.id=i.material_type_id WHERE i.id = ANY($1::uuid[])`, [itemIds])).rows;
  return new Map(rows.map((r) => {
    const pu = r.purchase_unit ?? r.stock_unit, pf = r.purchase_unit ? r.purchase_factor : 1;
    return [r.id as string, { code: r.code as string, stockUnit: r.stock_unit as string, purchaseUnit: pu as string, purchaseFactor: pf as number, altUnit: r.alt_unit as string | null, altFactor: r.alt_factor as number | null, pack: r.purchase_pack as number | null, step: r.purchase_pack ? r.purchase_pack * pf : null }];
  }));
}
export type ItemUnits = NonNullable<Awaited<ReturnType<typeof itemUnits>> extends Map<string, infer V> ? V : never>;
/** Round a quantity (stock units) up to whole packs. */
export const toPacks = (qty: number, step: number | null) => (step ? Math.ceil(qty / step - 1e-9) * step : qty);
export async function listUnits(db: Db) { return (await db.query('SELECT * FROM unit ORDER BY code')).rows; }

async function nextCode(db: Db, table: 'item' | 'partner', prefix: string): Promise<string> {
  const r = (await db.query(`SELECT code FROM ${table} WHERE code LIKE $1`, [prefix + '-%'])).rows.map((x) => parseInt(String(x.code).slice(prefix.length + 1), 10)).filter(Number.isFinite);
  return `${prefix}-${String((r.length ? Math.max(...r) : 0) + 1).padStart(3, '0')}`;
}

// ───────────────────────── Materials ─────────────────────────
/** A material's own conversions; null or '' = as its type. purchaseFactor left blank is worked out from width and GSM where it can be. */
export type MaterialUnits = { purchaseFactor?: string | number | null; altFactor?: string | number | null; purchasePack?: string | number | null };
export type NewMaterial = MaterialUnits & { typeId: string; name: string; code?: string; unit?: string; description?: string; hsnCode?: string; gstRate?: string; reorderLevel?: string; attributes?: Record<string, unknown>; parentId?: string | null };

/** KG and M: the alternate quantity can come from each roll's measured width and GSM. */
export const byRoll = (bomUnit: string, altUnit: string | null) => (bomUnit === 'KG' && altUnit === 'M') || (bomUnit === 'M' && altUnit === 'KG');
/** Linear metres in a roll = weight in kg × 1000 ÷ (GSM × width in metres). */
export function rollMetres(kg: number, gsm: number, widthCm: number) { return gsm > 0 && widthCm > 0 ? +((kg * 1000) / (gsm * (widthCm / 100))).toFixed(2) : null; }

/**
 * Fabric bought by weight and used by length (or the other way): metres in one kilo = 1000 ÷ (GSM × width in metres).
 * Needs the material's width (cm) and GSM. Returns BOM units in one purchase unit, or null when it cannot be worked out.
 */
export function fabricFactor(bomUnit: string, purchaseUnit: string | null, attrs: Record<string, unknown> = {}) {
  const get = (k: string) => { const e = Object.entries(attrs).find(([key]) => key.toLowerCase() === k); const v = Number(e?.[1]); return Number.isFinite(v) && v > 0 ? v : null; };
  const w = get('width'), g = get('gsm'); if (!w || !g) return null;
  const kgPerM = (g * (w / 100)) / 1000;
  if (purchaseUnit === 'KG' && bomUnit === 'M') return +(1 / kgPerM).toFixed(4);
  if (purchaseUnit === 'M' && bomUnit === 'KG') return +kgPerM.toFixed(6);
  return null;
}
/** Check a material's own conversions against its type, and work the purchase factor out when it is left blank. */
function materialUnits(t: Record<string, any>, attrs: Record<string, unknown>, i: MaterialUnits, before?: Record<string, any>) {
  const blank = (v: unknown) => v == null || String(v).trim() === '';
  const num = (v: unknown, what: string) => { const s = String(v).trim(); if (!/^\d{1,9}(\.\d{1,6})?$/.test(s) || Number(s) <= 0) throw badRequest(`${what}: a number above zero, up to 6 decimals`); return s; };
  const pu = t.purchase_unit && t.purchase_unit !== t.default_unit ? t.purchase_unit as string : null;
  let purchaseFactor: string | null = before?.purchase_factor ?? null, src: string | null = before?.purchase_factor_src ?? null;
  if (i.purchaseFactor !== undefined || !before || src !== 'typed') {
    if (!blank(i.purchaseFactor)) {
      if (!pu) throw badRequest(`${t.name} is bought in ${t.default_unit}, so there is nothing to convert`);
      purchaseFactor = num(i.purchaseFactor, `How many ${t.default_unit} in one ${pu}`); src = 'typed';
    } else if (i.purchaseFactor !== undefined || src !== 'typed') {
      const auto = pu ? fabricFactor(t.default_unit, pu, attrs) : null;
      purchaseFactor = auto == null ? null : String(auto); src = auto == null ? null : 'auto';
    }
  }
  let altFactor: string | null = before?.alt_factor ?? null;
  if (i.altFactor !== undefined) {
    if (blank(i.altFactor)) altFactor = null;
    else { if (!t.alt_unit) throw badRequest(`${t.name} has no alternate unit`); altFactor = num(i.altFactor, `How many ${t.alt_unit} in one ${t.default_unit}`); }
  }
  let purchasePack: string | null = before?.purchase_pack ?? null;
  if (i.purchasePack !== undefined) purchasePack = blank(i.purchasePack) ? null : num(i.purchasePack, 'Purchase pack');
  return { purchaseFactor, src, altFactor, purchasePack };
}

/** The material master in one go: type, name, purchase and BOM units (and how many BOM units in one purchase unit), the vendor's
 *  technical name, HSN and GST, GSM and width, default warehouse and purchase pack. Colours are added after, as colour materials of this one. */
export type MaterialInput = { typeId: string; name: string; bomUnit: string; purchaseUnit?: string | null; purchaseFactor?: string | number | null; vendorName?: string; hsnCode?: string; gstRate?: string;
  gsm?: string | number | null; width?: string | number | null; locationId?: string | null; purchasePack?: string | number | null; description?: string };
export async function createMaterialFull(ctx: Ctx, i: MaterialInput) {
  await assertCan(ctx.db, ctx.actor.id, 'item.create', ANY);
  const t = (await ctx.db.query('SELECT * FROM material_type WHERE id=$1', [i.typeId])).rows[0];
  if (!t) throw notFound('Material type'); if (t.status !== 'active') throw invalidState(`Material type ${t.name} is switched off`);
  const name = (i.name ?? '').trim(); if (!name) throw badRequest('Give the material a name');
  if ((await ctx.db.query('SELECT 1 FROM item WHERE lower(name)=lower($1) AND material_type_id=$2', [name, t.id])).rowCount) throw badRequest(`A ${t.name} called "${name}" already exists`);
  const unitOk = async (u: string | null | undefined, what: string) => { if (!u) throw badRequest(`Pick the ${what}`); if (!(await ctx.db.query('SELECT 1 FROM unit WHERE code=$1', [u])).rowCount) throw badRequest(`${what}: unknown unit ${u}`); return u; };
  const bom = await unitOk(i.bomUnit, 'BOM unit'); const pu = i.purchaseUnit ? await unitOk(i.purchaseUnit, 'purchase unit') : bom;
  if (i.hsnCode && !/^\d{4,8}$/.test(i.hsnCode)) throw badRequest('HSN code is 4–8 digits');
  if (i.gstRate !== undefined && i.gstRate !== '' && !(Number(i.gstRate) >= 0 && Number(i.gstRate) <= 40)) throw badRequest('GST rate must be between 0 and 40');
  const pos = (v: unknown, what: string) => { if (v == null || String(v).trim() === '') return null; const n = Number(v); if (!(n > 0 && n < 1e9)) throw badRequest(`${what}: a number above zero`); return n; };
  const gsm = pos(i.gsm, 'GSM'), width = pos(i.width, 'Width (cm)'), pack = pos(i.purchasePack, 'Purchase in pack of');
  const attrs: Record<string, unknown> = {}; if (gsm != null) attrs.gsm = gsm; if (width != null) attrs.width = width;
  let factor: number | null = null; let src: string | null = null;
  if (pu !== bom) {
    factor = pos(i.purchaseFactor, `${bom} in one ${pu}`);
    if (factor != null) src = 'typed';
    else { const auto = fabricFactor(bom, pu, attrs); if (auto == null) throw badRequest(`Say how many ${bom} are in one ${pu}${(bom === 'M' && pu === 'KG') || (bom === 'KG' && pu === 'M') ? ', or give the GSM and width to work it out' : ''}`); factor = auto; src = 'auto'; }
  }
  if (i.locationId && !(await ctx.db.query(`SELECT 1 FROM location WHERE id=$1 AND level='WAREHOUSE' AND status='active'`, [i.locationId])).rowCount) throw badRequest('Pick an active warehouse');
  const code = await nextCode(ctx.db, 'item', t.code_prefix);
  const r = (await ctx.db.query(
    `INSERT INTO item(code,name,kind,stock_unit,tracking,attributes,material_type_id,description,hsn_code,gst_rate,created_by,purchase_unit,purchase_factor,purchase_factor_src,purchase_pack,vendor_name,default_location_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING *`,
    [code, name, t.kind, bom, t.tracking, JSON.stringify(attrs), t.id, i.description?.trim() || null, i.hsnCode || null, i.gstRate ? i.gstRate : null, ctx.actor.id, pu === bom ? null : pu, factor, src, pack, i.vendorName?.trim() || null, i.locationId || null])).rows[0];
  await audit(ctx, { action: 'item.create', entityType: 'item', entityId: r.id, after: { code, name, bom, purchase: pu, factor, vendorName: i.vendorName ?? null } });
  return r;
}

export async function createMaterial(ctx: Ctx, i: NewMaterial) {
  await assertCan(ctx.db, ctx.actor.id, 'item.create', ANY);
  const t = (await ctx.db.query('SELECT * FROM material_type WHERE id=$1', [i.typeId])).rows[0];
  if (!t) throw notFound('Material type');
  if (t.status !== 'active') throw invalidState(`Material type ${t.name} is switched off`);
  const name = i.name.trim(); if (!name) throw badRequest('Name is required');
  if ((await ctx.db.query('SELECT code FROM item WHERE lower(name)=lower($1) AND material_type_id=$2', [name, t.id])).rowCount) throw badRequest(`A ${t.name} called "${name}" already exists`);
  if (i.hsnCode && !/^\d{4,8}$/.test(i.hsnCode)) throw badRequest('HSN code is 4–8 digits');
  if (i.gstRate !== undefined && i.gstRate !== '' && !(Number(i.gstRate) >= 0 && Number(i.gstRate) <= 40)) throw badRequest('GST rate must be between 0 and 40');
  if (i.reorderLevel && !(Number(i.reorderLevel) >= 0)) throw badRequest('Reorder level must be zero or more');
  const unit = i.unit || t.default_unit;
  if (!(await ctx.db.query('SELECT 1 FROM unit WHERE code=$1', [unit])).rowCount) throw badRequest(`Unknown unit ${unit}`);
  const code = (i.code?.trim().toUpperCase()) || (await nextCode(ctx.db, 'item', t.code_prefix));
  if ((await ctx.db.query('SELECT 1 FROM item WHERE code=$1', [code])).rowCount) throw badRequest(`Code ${code} is already used`);
  const attrs = checkAttrs(t.attr_schema, i.attributes);
  const u = materialUnits(t, attrs, i);
  const r = await ctx.db.query(
    `INSERT INTO item(code,name,kind,stock_unit,tracking,parent_id,attributes,material_type_id,description,hsn_code,gst_rate,reorder_level,created_by,purchase_factor,purchase_factor_src,alt_factor,purchase_pack)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING *`,
    [code, name, t.kind, unit, t.tracking, i.parentId ?? null, JSON.stringify(attrs), t.id, i.description?.trim() || null, i.hsnCode || null, i.gstRate ? i.gstRate : null, i.reorderLevel ? i.reorderLevel : null, ctx.actor.id, u.purchaseFactor, u.src, u.altFactor, u.purchasePack]);
  await audit(ctx, { action: 'item.create', entityType: 'item', entityId: r.rows[0].id, after: r.rows[0] });
  return r.rows[0];
}

export type MaterialEdit = { purchaseUnit?: string | null; vendorName?: string | null; locationId?: string | null; gsm?: string | number | null; width?: string | number | null };
async function updateMaterialNow(ctx: Ctx, i: MaterialUnits & MaterialEdit & { itemId: string; expectedVersion: number; name?: string; description?: string; hsnCode?: string; gstRate?: string; reorderLevel?: string; attributes?: Record<string, unknown>; typeId?: string }) {
  await assertCan(ctx.db, ctx.actor.id, 'item.edit', ANY);
  const it = (await ctx.db.query('SELECT * FROM item WHERE id=$1 FOR UPDATE', [i.itemId])).rows[0];
  if (!it) throw notFound('Material');
  if (it.version !== i.expectedVersion) throw staleVersion(i.expectedVersion, it.version);
  if (it.status === 'submitted') throw invalidState('This material is waiting for approval; it cannot be edited now');
  if (i.hsnCode && !/^\d{4,8}$/.test(i.hsnCode)) throw badRequest('HSN code is 4–8 digits');
  if (i.gstRate && !(Number(i.gstRate) >= 0 && Number(i.gstRate) <= 40)) throw badRequest('GST rate must be between 0 and 40');
  let typeId = it.material_type_id;
  if (i.typeId && i.typeId !== typeId) {
    if (typeId) throw invalidState('The material type cannot be changed once set');
    const nt = (await ctx.db.query('SELECT * FROM material_type WHERE id=$1', [i.typeId])).rows[0];
    if (!nt) throw notFound('Material type');
    if (nt.kind !== it.kind) throw badRequest(`This type is for ${nt.kind} materials, not ${it.kind}`);
    typeId = nt.id;
  }
  const t = typeId ? (await ctx.db.query('SELECT * FROM material_type WHERE id=$1', [typeId])).rows[0] : null;
  const attrs = i.attributes ? checkAttrs(t?.attr_schema ?? [], i.attributes) : it.attributes;
  // GSM and width live in the material's details
  const pos = (v: unknown, what: string) => { if (v == null || String(v).trim() === '') return null; const n = Number(v); if (!(n > 0 && n < 1e9)) throw badRequest(`${what}: a number above zero`); return n; };
  const a2: Record<string, unknown> = { ...(attrs as Record<string, unknown>) };
  if (i.gsm !== undefined) { const g = pos(i.gsm, 'GSM'); if (g == null) delete a2.gsm; else a2.gsm = g; }
  if (i.width !== undefined) { const w = pos(i.width, 'Width (cm)'); if (w == null) delete a2.width; else a2.width = w; }
  let u = t && i.purchaseUnit === undefined ? materialUnits(t, a2, i, it) : { purchaseFactor: it.purchase_factor, src: it.purchase_factor_src, altFactor: it.alt_factor, purchasePack: it.purchase_pack };
  let pu = it.purchase_unit as string | null;
  if (i.purchaseUnit !== undefined) {
    pu = i.purchaseUnit && i.purchaseUnit !== it.stock_unit ? i.purchaseUnit : null;
    if (pu && !(await ctx.db.query('SELECT 1 FROM unit WHERE code=$1', [pu])).rowCount) throw badRequest(`Unknown unit ${pu}`);
    let factor: number | null = null, src: string | null = null;
    if (pu) { factor = pos(i.purchaseFactor, `${it.stock_unit} in one ${pu}`); src = factor != null ? 'typed' : null;
      if (factor == null) { const auto = fabricFactor(it.stock_unit, pu, a2); if (auto == null) throw badRequest(`Say how many ${it.stock_unit} are in one ${pu}`); factor = auto; src = 'auto'; } }
    u = { purchaseFactor: factor == null ? null : String(factor), src, altFactor: it.alt_factor, purchasePack: i.purchasePack === undefined ? it.purchase_pack : (pos(i.purchasePack, 'Purchase in pack of') == null ? null : String(pos(i.purchasePack, 'Purchase in pack of'))) };
  }
  if (i.locationId && !(await ctx.db.query(`SELECT 1 FROM location WHERE id=$1 AND level='WAREHOUSE'`, [i.locationId])).rowCount) throw badRequest('Pick a warehouse');
  const r = await ctx.db.query(
    `UPDATE item SET name=$2, description=$3, hsn_code=$4, gst_rate=$5, reorder_level=$6, attributes=$7, material_type_id=$8, purchase_factor=$9, purchase_factor_src=$10, alt_factor=$11, purchase_pack=$12,
            purchase_unit=$13, vendor_name=$14, default_location_id=$15, version=version+1 WHERE id=$1 RETURNING *`,
    [i.itemId, i.name?.trim() || it.name, i.description ?? it.description, i.hsnCode ?? it.hsn_code, i.gstRate === undefined ? it.gst_rate : (i.gstRate || null), i.reorderLevel === undefined ? it.reorder_level : (i.reorderLevel || null), JSON.stringify(a2), typeId, u.purchaseFactor, u.src, u.altFactor, u.purchasePack,
     pu, i.vendorName === undefined ? it.vendor_name : (i.vendorName?.trim() || null), i.locationId === undefined ? it.default_location_id : (i.locationId || null)]);
  await audit(ctx, { action: 'item.update', entityType: 'item', entityId: i.itemId, before: it, after: r.rows[0] });
  return r.rows[0];
}

/** Switch a material off (or back on). Switching off is refused while stock or open orders still use it. */
async function setMaterialActiveNow(ctx: Ctx, i: { itemId: string; expectedVersion: number; active: boolean; reason?: string }) {
  await assertCan(ctx.db, ctx.actor.id, 'item.deactivate', ANY);
  const it = (await ctx.db.query('SELECT * FROM item WHERE id=$1 FOR UPDATE', [i.itemId])).rows[0];
  if (!it) throw notFound('Material');
  if (it.version !== i.expectedVersion) throw staleVersion(i.expectedVersion, it.version);
  if (i.active) {
    if (it.status !== 'inactive') throw invalidState(`Material is ${it.status}`);
  } else {
    if (it.status !== 'active') throw invalidState(`Only active materials can be switched off (this one is ${it.status})`);
    if (!i.reason?.trim()) throw badRequest('Say why it is being switched off');
    const stock = (await ctx.db.query(`SELECT COALESCE(sum(qty),0)::numeric AS q FROM stock_ledger WHERE item_id=$1 AND status IN ('ACCEPTED','HOLD')`, [i.itemId])).rows[0].q;
    if (Number(stock) > 0) throw invalidState(`Still ${Number(stock)} ${it.stock_unit} in stock — use it up or adjust it out first`);
    const open = (await ctx.db.query(
      `SELECT (SELECT count(*) FROM po_line l JOIN purchase_order p ON p.id=l.po_id WHERE l.item_id=$1 AND p.status NOT IN ('completed','closed','cancelled'))
            + (SELECT count(*) FROM so_line l JOIN sales_order s ON s.id=l.so_id WHERE l.item_id=$1 AND s.status NOT IN ('completed','dispatched','cancelled')) AS n`, [i.itemId])).rows[0].n;
    if (Number(open) > 0) throw invalidState(`${open} open order line(s) still use this material`);
  }
  const r = await ctx.db.query(`UPDATE item SET status=$2, version=version+1 WHERE id=$1 RETURNING *`, [i.itemId, i.active ? 'active' : 'inactive']);
  await audit(ctx, { action: i.active ? 'item.reactivate' : 'item.deactivate', entityType: 'item', entityId: i.itemId, before: { status: it.status }, after: { status: r.rows[0].status }, reason: i.reason ?? null });
  return r.rows[0];
}

export async function listMaterials(db: Db, userId: string, f: { q?: string; typeId?: string; status?: string } = {}) {
  if (!(await can(db, userId, 'item.view', ANY))) return [];
  const q = f.q?.trim() ? `%${f.q.trim().toLowerCase()}%` : null;
  return (await db.query(
    `SELECT i.id, i.code, i.name, i.kind, i.stock_unit, i.status, i.version, i.tracking, i.hsn_code, i.gst_rate::text, i.reorder_level::text, i.attributes, i.material_type_id, i.parent_id, i.colour_code, i.vendor_name, COALESCE(i.purchase_unit, t.purchase_unit, i.stock_unit) AS purchase_unit,
            t.name AS type_name, t.code AS type_code,
            COALESCE((SELECT sum(qty) FROM stock_ledger s WHERE s.item_id=i.id AND s.status='ACCEPTED'),0)::text AS on_hand,
            COALESCE((SELECT sum(qty) FROM stock_ledger s WHERE s.item_id=i.id AND s.status='HOLD'),0)::text AS on_hold
       FROM item i LEFT JOIN material_type t ON t.id=i.material_type_id
      WHERE ($1::text IS NULL OR lower(i.code) LIKE $1 OR lower(i.name) LIKE $1)
        AND ($2::uuid IS NULL OR i.material_type_id=$2) AND ($3::text IS NULL OR i.status=$3)
      ORDER BY i.code`, [q, f.typeId || null, f.status || null])).rows;
}

export async function getMaterial(db: Db, userId: string, id: string) {
  if (!(await can(db, userId, 'item.view', ANY))) throw notFound('Material');
  const it = (await db.query(
    `SELECT i.*, t.name AS type_name, t.attr_schema, c.username AS created_by_name FROM item i
       LEFT JOIN material_type t ON t.id=i.material_type_id LEFT JOIN app_user c ON c.id=i.created_by WHERE i.id=$1`, [id])).rows[0];
  if (!it) throw notFound('Material');
  const stock = (await db.query(
    `SELECT l.label, loc.code AS location, sl.status, sum(sl.qty)::text AS qty FROM stock_ledger sl JOIN lot l ON l.id=sl.lot_id JOIN location loc ON loc.id=sl.location_id
      WHERE sl.item_id=$1 GROUP BY 1,2,3 HAVING sum(sl.qty)<>0 ORDER BY 1`, [id])).rows;
  const rates = (await db.query(
    `SELECT r.id, r.rate::text, r.unit, r.min_qty::text, r.effective_from, r.effective_to, r.status, p.name AS vendor, p.code AS vendor_code
       FROM rate r JOIN partner p ON p.id=r.partner_id WHERE r.item_id=$1 ORDER BY p.name, r.effective_from DESC`, [id])).rows;
  const history = (await db.query(`SELECT a.at, a.action, a.reason, u.display_name AS who FROM audit_log a LEFT JOIN app_user u ON u.id=a.actor_id WHERE a.entity_type='item' AND a.entity_id=$1 ORDER BY a.id DESC LIMIT 12`, [id])).rows;
  const used = (await db.query(`SELECT (SELECT count(*) FROM po_line WHERE item_id=$1)::int AS po, (SELECT count(*) FROM so_line WHERE item_id=$1)::int AS so`, [id])).rows[0];
  return { item: it, stock, rates, history, used };
}

// ───────────────────────── Vendors & clients ─────────────────────────
export const INDIAN_STATES = ['Andaman and Nicobar Islands', 'Andhra Pradesh', 'Arunachal Pradesh', 'Assam', 'Bihar', 'Chandigarh', 'Chhattisgarh', 'Dadra and Nagar Haveli and Daman and Diu', 'Delhi', 'Goa', 'Gujarat', 'Haryana', 'Himachal Pradesh', 'Jammu and Kashmir', 'Jharkhand', 'Karnataka', 'Kerala', 'Ladakh', 'Lakshadweep', 'Madhya Pradesh', 'Maharashtra', 'Manipur', 'Meghalaya', 'Mizoram', 'Nagaland', 'Odisha', 'Puducherry', 'Punjab', 'Rajasthan', 'Sikkim', 'Tamil Nadu', 'Telangana', 'Tripura', 'Uttar Pradesh', 'Uttarakhand', 'West Bengal'];
export type AddressInput = { kind?: string; label?: string; line1: string; line2?: string; city?: string; state?: string; pincode?: string; contactName?: string; phone?: string; gstin?: string; makeDefault?: boolean };
const checkState = (st?: string) => { if (st && !INDIAN_STATES.includes(st)) throw badRequest(`State "${st}" is not in the list`); };
function checkAddress(a: AddressInput, strict: boolean) {
  if (!a.line1?.trim()) throw badRequest('Address is required');
  if (strict && (!a.city?.trim() || !a.state || !a.pincode)) throw badRequest('Billing and shipping addresses need city, state and pincode');
  checkState(a.state);
  if (a.pincode && !/^\d{6}$/.test(a.pincode)) throw badRequest('Pincode is 6 digits');
  if (a.phone && !/^[+\d][\d\s-]{6,16}$/.test(a.phone)) throw badRequest('Phone number looks wrong');
  if (a.gstin && !GSTIN_RE.test(a.gstin.toUpperCase())) throw badRequest('GSTIN for this address looks wrong');
}
async function insertAddress(ctx: Ctx, partnerId: string, kind: string, a: AddressInput) {
  const first = !(await ctx.db.query('SELECT 1 FROM partner_address WHERE partner_id=$1 AND kind=$2', [partnerId, kind])).rowCount;
  const def = first || !!a.makeDefault;
  if (def) await ctx.db.query('UPDATE partner_address SET is_default=false WHERE partner_id=$1 AND kind=$2', [partnerId, kind]);
  const r = await ctx.db.query(`INSERT INTO partner_address(partner_id,kind,label,line1,line2,city,state,pincode,contact_name,phone,gstin,is_default) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
    [partnerId, kind, a.label?.trim() || null, a.line1.trim(), a.line2?.trim() || null, a.city?.trim() || null, a.state || null, a.pincode || null, a.contactName?.trim() || null, a.phone || null, a.gstin?.toUpperCase() || null, def]);
  return r.rows[0];
}

/** A vendor sells to us (purchase), does job work for us (sub-contracting), or both. */
export type VendorType = 'purchase' | 'subcontract' | 'both';
export const VENDOR_TYPES: Record<VendorType, string> = { purchase: 'Purchase vendor', subcontract: 'Sub-contracting vendor', both: 'Purchase and sub-contracting' };
export const typeOf = (p: { is_vendor: boolean; is_subcontractor: boolean }): VendorType => (p.is_vendor && p.is_subcontractor ? 'both' : p.is_subcontractor ? 'subcontract' : 'purchase');
const flagsOf = (t: VendorType) => ({ purchase: t === 'purchase' || t === 'both', subcontract: t === 'subcontract' || t === 'both' });
/** Words in a CSV or a request: purchase, sub-contracting, job work, both… */
export function readVendorType(v: string | undefined): VendorType | undefined {
  const t = (v ?? '').trim().toLowerCase().replace(/[\s_-]+/g, '');
  if (!t) return undefined;
  if (['purchase', 'purchasevendor', 'vendor', 'supplier'].includes(t)) return 'purchase';
  if (['subcontract', 'subcontracting', 'subcontractor', 'subcontractingvendor', 'jobwork', 'jobworker'].includes(t)) return 'subcontract';
  if (['both', 'purchaseandsubcontracting', 'purchase+subcontracting'].includes(t)) return 'both';
  throw badRequest(`Vendor type: purchase, sub-contracting or both (got "${v}")`);
}
/** What a vendor supplies. Raw material and finished goods make it a purchase vendor; sub-contracting and stitching make it a job-work vendor. */
export const SUPPLIES: Record<string, string> = { raw: 'Raw material', fg: 'Finished goods', sub: 'Sub-contracting', stitch: 'Stitching' };
const suppliesOf = (t: VendorType) => (t === 'both' ? ['raw', 'sub'] : t === 'subcontract' ? ['sub'] : ['raw']);
function checkSupplies(x: string[]) {
  const s = [...new Set(x)]; if (!s.length) throw badRequest('Say what the vendor supplies: raw material, finished goods, sub-contracting or stitching');
  const bad = s.find((k) => !SUPPLIES[k]); if (bad) throw badRequest(`Unknown supply ${bad}`);
  const purchase = s.includes('raw') || s.includes('fg'), subcontract = s.includes('sub') || s.includes('stitch');
  return { supplies: s, vt: (purchase && subcontract ? 'both' : subcontract ? 'subcontract' : 'purchase') as VendorType };
}
export type PartnerProfile = { name?: string; gstin?: string; pan?: string; state?: string; city?: string; phone?: string; email?: string; paymentDays?: number | null; notes?: string; bankAccount?: string;
  supplies?: string[]; earlyPayDiscount?: string | number | null; earlyPayDays?: number | null; shippingTerms?: 'included' | 'extra' | null };

function checkProfile(p: PartnerProfile) {
  if (p.gstin && !GSTIN_RE.test(p.gstin.toUpperCase())) throw badRequest('GSTIN looks wrong — it has 15 characters, like 29ABCDE1234F1Z5');
  if (p.pan && !PAN_RE.test(p.pan.toUpperCase())) throw badRequest('PAN looks wrong — 5 letters, 4 digits, 1 letter');
  if (p.gstin && p.pan && p.gstin.slice(2, 12).toUpperCase() !== p.pan.toUpperCase()) throw badRequest('PAN does not match the GSTIN');
  if (p.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(p.email)) throw badRequest('Email address looks wrong');
  if (p.phone && !/^[+\d][\d\s-]{6,16}$/.test(p.phone)) throw badRequest('Phone number looks wrong');
  checkState(p.state);
  if (p.paymentDays != null && !(Number.isInteger(p.paymentDays) && p.paymentDays >= 0 && p.paymentDays <= 365)) throw badRequest('Payment days: 0 to 365');
  if (p.earlyPayDiscount != null && String(p.earlyPayDiscount).trim() !== '' && !(Number(p.earlyPayDiscount) >= 0 && Number(p.earlyPayDiscount) <= 25)) throw badRequest('Early payment discount: 0 to 25 %');
  if (p.earlyPayDays != null && !(Number.isInteger(p.earlyPayDays) && p.earlyPayDays >= 0 && p.earlyPayDays <= 365)) throw badRequest('Early payment within: 0 to 365 days');
  if (p.shippingTerms != null && !['included', 'extra'].includes(p.shippingTerms)) throw badRequest('Shipping: included in the price, or extra');
}

export async function createParty(ctx: Ctx, i: PartnerProfile & { name: string; role: 'vendor' | 'subcontractor'; vendorType?: VendorType; code?: string; contact?: { name: string; phone?: string; email?: string; role?: string }; billing?: AddressInput; shipping?: AddressInput; shippingSameAsBilling?: boolean }) {
  await assertCan(ctx.db, ctx.actor.id, 'partner.create', ANY);
  if (!i.name?.trim()) throw badRequest('Name is required');
  checkProfile(i);
  if (i.billing) checkAddress(i.billing, true);
  const ship = i.shippingSameAsBilling ? i.billing : i.shipping;
  if (ship) checkAddress(ship, true);
  const dup = await ctx.db.query(`SELECT code FROM partner WHERE lower(name)=lower($1) OR ($2::text IS NOT NULL AND gstin=$2) OR ($3::text IS NOT NULL AND pan=$3 AND lower(name)=lower($1))`, [i.name.trim(), i.gstin?.toUpperCase() ?? null, i.pan?.toUpperCase() ?? null]);
  if (dup.rowCount) throw badRequest(`Possible duplicate — already on file as ${dup.rows[0].code}`);
  // Customers (distributors and retailers) live in the CRM app; the ERP keeps vendors and job-work subcontractors.
  if (!['vendor', 'subcontractor'].includes(i.role)) throw badRequest('Role: vendor or subcontractor. Customers are kept in the CRM app');
  const sup = i.supplies?.length ? checkSupplies(i.supplies) : null;
  const vt = sup?.vt ?? i.vendorType ?? (i.role === 'subcontractor' ? 'subcontract' : 'purchase');
  if (!(vt in VENDOR_TYPES)) throw badRequest('Vendor type: purchase, subcontract or both');
  const flags = flagsOf(vt);
  const code = i.code?.trim().toUpperCase() || (await nextCode(ctx.db, 'partner', 'V'));
  const r = await ctx.db.query(
    `INSERT INTO partner(code,name,is_vendor,is_customer,is_subcontractor,gstin,pan,state,city,phone,email,payment_days,notes,bank_account,created_by,supplies,early_pay_discount,early_pay_days,shipping_terms)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19) RETURNING *`,
    [code, i.name.trim(), flags.purchase, false, flags.subcontract, i.gstin?.toUpperCase() || null, i.pan?.toUpperCase() || null, i.state || null, i.city || null, i.phone || null, i.email || null, i.paymentDays ?? null, i.notes || null, i.bankAccount || null, ctx.actor.id,
     sup?.supplies ?? suppliesOf(vt), i.earlyPayDiscount === '' ? null : i.earlyPayDiscount ?? null, i.earlyPayDays ?? null, i.shippingTerms ?? null]);
  const p = r.rows[0];
  if (i.contact?.name.trim()) await ctx.db.query(`INSERT INTO partner_contact(partner_id,name,role,phone,email,is_primary) VALUES ($1,$2,$3,$4,$5,true)`, [p.id, i.contact.name.trim(), i.contact.role || null, i.contact.phone || null, i.contact.email || null]);
  if (i.billing) await insertAddress(ctx, p.id, 'billing', i.billing);
  if (ship) await insertAddress(ctx, p.id, 'shipping', ship);
  await audit(ctx, { action: 'partner.create', entityType: 'partner', entityId: p.id, after: { code: p.code, name: p.name, type: vt } });
  return p;
}

/** Change the profile. Changing bank or GSTIN on an approved party sends it back for verification. */
async function updatePartyNow(ctx: Ctx, i: PartnerProfile & { partnerId: string; expectedVersion: number; vendorType?: VendorType }) {
  await assertCan(ctx.db, ctx.actor.id, 'partner.edit', ANY);
  const p = (await ctx.db.query('SELECT * FROM partner WHERE id=$1 FOR UPDATE', [i.partnerId])).rows[0];
  if (!p) throw notFound('Party');
  if (p.version !== i.expectedVersion) throw staleVersion(i.expectedVersion, p.version);
  checkProfile(i);
  const gstin = i.gstin === undefined ? p.gstin : (i.gstin.toUpperCase() || null);
  const pan = i.pan === undefined ? p.pan : (i.pan.toUpperCase() || null);
  const bank = i.bankAccount === undefined || i.bankAccount === '' ? p.bank_account : i.bankAccount;
  if (gstin && pan && gstin.slice(2, 12) !== pan) throw badRequest('PAN does not match the GSTIN');
  if (gstin && gstin !== p.gstin && (await ctx.db.query('SELECT 1 FROM partner WHERE gstin=$1 AND id<>$2', [gstin, p.id])).rowCount) throw badRequest('Another party already has this GSTIN');
  if (i.vendorType && !(i.vendorType in VENDOR_TYPES)) throw badRequest('Vendor type: purchase, subcontract or both');
  const sup = i.supplies ? checkSupplies(i.supplies) : null;
  const newType = sup?.vt ?? i.vendorType;
  const supplies = sup?.supplies ?? (i.vendorType && i.vendorType !== typeOf(p) ? suppliesOf(i.vendorType) : p.supplies);
  const flags = newType ? flagsOf(newType) : { purchase: p.is_vendor as boolean, subcontract: p.is_subcontractor as boolean };
  if (p.is_vendor && !flags.purchase && (await ctx.db.query(`SELECT 1 FROM purchase_order WHERE partner_id=$1 AND status IN ('draft','approval_pending','approved','released','acknowledged','partial_receipt')`, [p.id])).rowCount)
    throw invalidState('This vendor has open purchase orders, so it must stay a purchase vendor until they are finished');
  if (p.is_subcontractor && !flags.subcontract && (await ctx.db.query(`SELECT 1 FROM work_order WHERE processor_id=$1 AND status IN ('draft','issued')`, [p.id])).rowCount)
    throw invalidState('This vendor has open job work, so it must stay a sub-contracting vendor until it is finished');
  const sensitive = gstin !== p.gstin || bank !== p.bank_account;
  const reverify = sensitive && ['active', 'suspended'].includes(p.status);
  const r = await ctx.db.query(
    `UPDATE partner SET name=$2, gstin=$3, pan=$4, state=$5, city=$6, phone=$7, email=$8, payment_days=$9, notes=$10, bank_account=$11,
            bank_verified_by = CASE WHEN $12 THEN NULL ELSE bank_verified_by END, status = CASE WHEN $12 THEN 'verification' ELSE status END, is_vendor=$13, is_subcontractor=$14,
            supplies=$15, early_pay_discount=$16, early_pay_days=$17, shipping_terms=$18, version=version+1
      WHERE id=$1 RETURNING *`,
    [i.partnerId, i.name?.trim() || p.name, gstin, pan, i.state ?? p.state, i.city ?? p.city, i.phone ?? p.phone, i.email ?? p.email, i.paymentDays === undefined ? p.payment_days : i.paymentDays, i.notes ?? p.notes, bank, reverify, flags.purchase, flags.subcontract,
     supplies, i.earlyPayDiscount === undefined ? p.early_pay_discount : (i.earlyPayDiscount === '' ? null : i.earlyPayDiscount), i.earlyPayDays === undefined ? p.early_pay_days : i.earlyPayDays, i.shippingTerms === undefined ? p.shipping_terms : i.shippingTerms]);
  const mask = (x: Record<string, unknown>) => ({ ...x, bank_account: x.bank_account ? '••••' + String(x.bank_account).slice(-4) : null });
  await audit(ctx, { action: 'partner.update', entityType: 'partner', entityId: p.id, before: mask(p), after: mask(r.rows[0]), reason: reverify ? 'Bank/GSTIN changed — sent back for verification' : null });
  return { ...r.rows[0], sentBack: reverify };
}

async function addContactNow(ctx: Ctx, i: { partnerId: string; name: string; role?: string; phone?: string; email?: string; primary?: boolean }) {
  await assertCan(ctx.db, ctx.actor.id, 'partner.edit', ANY);
  if (!(await ctx.db.query('SELECT 1 FROM partner WHERE id=$1', [i.partnerId])).rowCount) throw notFound('Party');
  if (!i.name.trim()) throw badRequest('Contact name is required');
  checkProfile({ phone: i.phone, email: i.email });
  const first = !(await ctx.db.query('SELECT 1 FROM partner_contact WHERE partner_id=$1', [i.partnerId])).rowCount;
  if (i.primary) await ctx.db.query('UPDATE partner_contact SET is_primary=false WHERE partner_id=$1', [i.partnerId]);
  const r = await ctx.db.query(`INSERT INTO partner_contact(partner_id,name,role,phone,email,is_primary) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`, [i.partnerId, i.name.trim(), i.role || null, i.phone || null, i.email || null, !!i.primary || first]);
  await audit(ctx, { action: 'partner.contact.add', entityType: 'partner', entityId: i.partnerId, after: r.rows[0] });
  return r.rows[0];
}
async function removeContactNow(ctx: Ctx, i: { contactId: string }) {
  await assertCan(ctx.db, ctx.actor.id, 'partner.edit', ANY);
  const c = (await ctx.db.query('DELETE FROM partner_contact WHERE id=$1 RETURNING *', [i.contactId])).rows[0];
  if (!c) throw notFound('Contact');
  if (c.is_primary) await ctx.db.query(`UPDATE partner_contact SET is_primary=true WHERE id=(SELECT id FROM partner_contact WHERE partner_id=$1 ORDER BY created_at LIMIT 1)`, [c.partner_id]);
  await audit(ctx, { action: 'partner.contact.remove', entityType: 'partner', entityId: c.partner_id, before: c });
}
async function addAddressNow(ctx: Ctx, i: AddressInput & { partnerId: string; kind: string }) {
  await assertCan(ctx.db, ctx.actor.id, 'partner.edit', ANY);
  if (!(await ctx.db.query('SELECT 1 FROM partner WHERE id=$1', [i.partnerId])).rowCount) throw notFound('Party');
  if (!['registered', 'billing', 'shipping', 'works'].includes(i.kind)) throw badRequest('Address kind: registered, billing, shipping or works');
  checkAddress(i, i.kind === 'billing' || i.kind === 'shipping');
  const row = await insertAddress(ctx, i.partnerId, i.kind, i);
  await audit(ctx, { action: 'partner.address.add', entityType: 'partner', entityId: i.partnerId, after: row });
  return row;
}
async function updateAddressNow(ctx: Ctx, i: AddressInput & { addressId: string }) {
  await assertCan(ctx.db, ctx.actor.id, 'partner.edit', ANY);
  const old = (await ctx.db.query('SELECT * FROM partner_address WHERE id=$1 FOR UPDATE', [i.addressId])).rows[0];
  if (!old) throw notFound('Address');
  checkAddress(i, old.kind === 'billing' || old.kind === 'shipping');
  const r = await ctx.db.query(`UPDATE partner_address SET label=$2,line1=$3,line2=$4,city=$5,state=$6,pincode=$7,contact_name=$8,phone=$9,gstin=$10 WHERE id=$1 RETURNING *`,
    [i.addressId, i.label?.trim() || null, i.line1.trim(), i.line2?.trim() || null, i.city?.trim() || null, i.state || null, i.pincode || null, i.contactName?.trim() || null, i.phone || null, i.gstin?.toUpperCase() || null]);
  await audit(ctx, { action: 'partner.address.update', entityType: 'partner', entityId: old.partner_id, before: old, after: r.rows[0] });
  return r.rows[0];
}
async function setDefaultAddressNow(ctx: Ctx, i: { addressId: string }) {
  await assertCan(ctx.db, ctx.actor.id, 'partner.edit', ANY);
  const a = (await ctx.db.query('SELECT * FROM partner_address WHERE id=$1 FOR UPDATE', [i.addressId])).rows[0];
  if (!a) throw notFound('Address');
  await ctx.db.query('UPDATE partner_address SET is_default=false WHERE partner_id=$1 AND kind=$2', [a.partner_id, a.kind]);
  await ctx.db.query('UPDATE partner_address SET is_default=true WHERE id=$1', [i.addressId]);
  await audit(ctx, { action: 'partner.address.default', entityType: 'partner', entityId: a.partner_id, after: { id: a.id, kind: a.kind } });
}
async function removeAddressNow(ctx: Ctx, i: { addressId: string }) {
  await assertCan(ctx.db, ctx.actor.id, 'partner.edit', ANY);
  const a = (await ctx.db.query('DELETE FROM partner_address WHERE id=$1 RETURNING *', [i.addressId])).rows[0];
  if (!a) throw notFound('Address');
  if (a.is_default) await ctx.db.query(`UPDATE partner_address SET is_default=true WHERE id=(SELECT id FROM partner_address WHERE partner_id=$1 AND kind=$2 ORDER BY created_at LIMIT 1)`, [a.partner_id, a.kind]);
  await audit(ctx, { action: 'partner.address.remove', entityType: 'partner', entityId: a.partner_id, before: a });
}

async function suspendPartyNow(ctx: Ctx, i: { partnerId: string; expectedVersion: number; reason: string }) {
  await assertCan(ctx.db, ctx.actor.id, 'partner.suspend', ANY);
  const p = (await ctx.db.query('SELECT * FROM partner WHERE id=$1 FOR UPDATE', [i.partnerId])).rows[0];
  if (!p) throw notFound('Party');
  if (p.version !== i.expectedVersion) throw staleVersion(i.expectedVersion, p.version);
  if (p.status !== 'active') throw invalidState(`Only active parties can be suspended (this one is ${p.status})`);
  if (!i.reason?.trim()) throw badRequest('Say why');
  const r = await ctx.db.query(`UPDATE partner SET status='suspended', version=version+1 WHERE id=$1 RETURNING *`, [i.partnerId]);
  await audit(ctx, { action: 'partner.suspend', entityType: 'partner', entityId: p.id, before: { status: p.status }, after: { status: 'suspended' }, reason: i.reason });
  return r.rows[0];
}
async function reactivatePartyNow(ctx: Ctx, i: { partnerId: string; expectedVersion: number }) {
  await assertCan(ctx.db, ctx.actor.id, 'partner.suspend', ANY);
  const p = (await ctx.db.query('SELECT * FROM partner WHERE id=$1 FOR UPDATE', [i.partnerId])).rows[0];
  if (!p) throw notFound('Party');
  if (p.version !== i.expectedVersion) throw staleVersion(i.expectedVersion, p.version);
  if (p.status !== 'suspended') throw invalidState(`Party is ${p.status}, not suspended`);
  const r = await ctx.db.query(`UPDATE partner SET status='active', version=version+1 WHERE id=$1 RETURNING *`, [i.partnerId]);
  await audit(ctx, { action: 'partner.reactivate', entityType: 'partner', entityId: p.id, before: { status: 'suspended' }, after: { status: 'active' } });
  return r.rows[0];
}

export async function listParties(db: Db, userId: string, f: { role: 'vendor'; type?: 'purchase' | 'subcontract'; supply?: string; q?: string; status?: string }) {
  if (!(await can(db, userId, 'partner.view', ANY))) return null;
  const q = f.q?.trim() ? `%${f.q.trim().toLowerCase()}%` : null;
  return (await db.query(
    `SELECT p.id, p.code, p.name, p.status, p.version, p.gstin, p.city, p.state, p.phone, p.email, p.payment_days, p.is_vendor, p.is_subcontractor,
            CASE WHEN p.is_vendor AND p.is_subcontractor THEN 'both' WHEN p.is_subcontractor THEN 'subcontract' ELSE 'purchase' END AS vendor_type,
            (SELECT count(*) FROM work_order w WHERE w.processor_id=p.id)::int AS job_orders,
            (SELECT name FROM partner_contact c WHERE c.partner_id=p.id ORDER BY (lower(COALESCE(role,''))='owner'), is_primary DESC, created_at LIMIT 1) AS contact,
            COALESCE((SELECT phone FROM partner_contact c WHERE c.partner_id=p.id AND phone IS NOT NULL ORDER BY (lower(COALESCE(role,''))='owner'), is_primary DESC, created_at LIMIT 1), p.phone) AS contact_phone,
            p.supplies, EXISTS (SELECT 1 FROM vendor_user v WHERE v.partner_id=p.id) AS has_app,
            (SELECT count(*) FROM purchase_order o WHERE o.partner_id=p.id)::int AS pos,
            COALESCE((SELECT sum(total) FROM purchase_order o WHERE o.partner_id=p.id AND o.status NOT IN ('draft','cancelled')),0)::text AS po_value
       FROM partner p
      WHERE (p.is_vendor OR p.is_subcontractor)
        AND ($3::text IS NULL OR ($3 = 'purchase' AND p.is_vendor) OR ($3 = 'subcontract' AND p.is_subcontractor))
        AND ($1::text IS NULL OR lower(p.name) LIKE $1 OR lower(p.code) LIKE $1 OR lower(COALESCE(p.gstin,'')) LIKE $1 OR lower(COALESCE(p.city,'')) LIKE $1)
        AND ($2::text IS NULL OR p.status=$2) AND ($4::text IS NULL OR $4 = ANY(p.supplies)) ORDER BY p.name`, [q, f.status || null, f.type ?? null, f.supply || null])).rows;
}

export async function getParty(db: Db, userId: string, id: string) {
  const p = await (await import('./masters.js')).getPartner(db, userId, id).catch(() => null);
  if (!p) return null;
  const contacts = (await db.query('SELECT * FROM partner_contact WHERE partner_id=$1 ORDER BY is_primary DESC, created_at', [id])).rows;
  const addresses = (await db.query('SELECT * FROM partner_address WHERE partner_id=$1 ORDER BY kind, is_default DESC, created_at', [id])).rows;
  const rates = (await db.query(
    `SELECT r.id, r.rate::text, r.unit, r.min_qty::text, r.effective_from, r.effective_to, r.status, r.proposed_by, i.code AS item_code, i.name AS item_name
       FROM rate r JOIN item i ON i.id=r.item_id WHERE r.partner_id=$1 ORDER BY i.code, r.effective_from DESC`, [id])).rows;
  const pos = (await db.query(`SELECT id, number, status, total::text, created_at FROM purchase_order WHERE partner_id=$1 ORDER BY created_at DESC LIMIT 8`, [id])).rows;
  const history = (await db.query(`SELECT * FROM (
      SELECT a.at, a.action, a.reason, u.display_name AS who, NULL::text AS ref FROM audit_log a LEFT JOIN app_user u ON u.id=a.actor_id WHERE a.entity_type='partner' AND a.entity_id=$1
      UNION ALL SELECT o.created_at, 'po.' || o.status, NULL, u.display_name, o.number || ' · ₹' || o.total::text FROM purchase_order o LEFT JOIN app_user u ON u.id=o.created_by WHERE o.partner_id=$1
      UNION ALL SELECT r.proposed_at, 'rate.' || r.status, r.note, u.display_name, i.code || ' ₹' || r.rate::text || ' from ' || r.effective_from::text FROM rate r JOIN item i ON i.id=r.item_id LEFT JOIN app_user u ON u.id=r.proposed_by WHERE r.partner_id=$1
    ) h WHERE at IS NOT NULL ORDER BY at DESC LIMIT 60`, [id])).rows;
  // what we buy from this vendor: the price in force, when it started, and how it moved from the one before
  const materials = (await db.query(`WITH ok AS (SELECT r.*, row_number() OVER (PARTITION BY r.item_id, r.kind, COALESCE(r.process,'') ORDER BY r.effective_from DESC, r.id DESC) AS n
        FROM rate r WHERE r.partner_id=$1 AND r.status IN ('approved','superseded') AND r.effective_from <= CURRENT_DATE)
      SELECT i.id AS item_id, i.code, i.name, i.stock_unit AS uom, c.kind, c.process, c.rate::float AS rate, c.unit, c.effective_from AS price_date, p.rate::float AS prev_rate, p.effective_from AS prev_date,
             (SELECT max(o.created_at)::date::text FROM po_line l JOIN purchase_order o ON o.id=l.po_id WHERE l.item_id=i.id AND o.partner_id=$1 AND o.status NOT IN ('draft','cancelled')) AS last_ordered,
             (SELECT r2.rate::float FROM rate r2 WHERE r2.partner_id=$1 AND r2.item_id=i.id AND r2.status='proposed' ORDER BY r2.proposed_at DESC LIMIT 1) AS asked
        FROM ok c JOIN item i ON i.id=c.item_id LEFT JOIN ok p ON p.item_id=c.item_id AND p.kind=c.kind AND COALESCE(p.process,'')=COALESCE(c.process,'') AND p.n=2
       WHERE c.n=1 ORDER BY c.kind, i.code`, [id])).rows;
  const creator = (await db.query('SELECT display_name FROM app_user WHERE id=$1', [p.created_by])).rows[0]?.display_name ?? '';
  const samples = (await db.query(`SELECT c.id, c.number, c.sample_name, c.sample_type, c.price::float AS price, c.price_unit, c.description, c.response, c.status, c.courier, c.sent_on::text, (c.photo_data IS NOT NULL) AS has_photo, du.display_name AS decided_by_name
      FROM vendor_parcel c LEFT JOIN app_user du ON du.id=c.decided_by WHERE c.partner_id=$1 AND c.purpose='material_sample' ORDER BY c.created_at DESC`, [id])).rows;
  return { p, contacts, addresses, rates, pos, history, creator, materials, samples, hasApp: !!(await db.query('SELECT 1 FROM vendor_user WHERE partner_id=$1', [id])).rowCount };
}

// ───────────────────────── Bulk add (CSV paste) ─────────────────────────
export function parseCsv(text: string): { head: string[]; rows: string[][] } {
  const rows: string[][] = []; let cur: string[] = []; let f = ''; let q = false;
  const s = text.replace(/\r/g, '');
  for (let k = 0; k < s.length; k++) {
    const ch = s[k];
    if (q) { if (ch === '"') { if (s[k + 1] === '"') { f += '"'; k++; } else q = false; } else f += ch; }
    else if (ch === '"') q = true;
    else if (ch === ',') { cur.push(f.trim()); f = ''; }
    else if (ch === '\n') { cur.push(f.trim()); rows.push(cur); cur = []; f = ''; }
    else f += ch;
  }
  cur.push(f.trim()); rows.push(cur);
  const all = rows.filter((r) => r.some((x) => x));
  if (!all.length) throw badRequest('Nothing to import — paste a header line and at least one row');
  return { head: all[0].map((h) => h.toLowerCase().replace(/\s+/g, '_')), rows: all.slice(1) };
}
export const MATERIAL_CSV = 'type,name,description,hsn,gst,reorder_level,unit';
/** Bulk files may also carry a leading "code" column: a row with a code that already exists changes that item instead of adding one. */
export const PARTY_CSV = 'name,type,gstin,pan,city,state,phone,email,payment_days,contact_name,contact_phone';

export type ImportResult = { created: number; updated?: number; errors: { row: number; message: string }[]; dryRun: boolean };

/** Every row is checked; nothing is saved unless all rows are good (so a bad paste never half-loads). */
export async function importMaterials(ctx: Ctx, csv: string, dryRun = false, scope: 'materials' | 'fg' = 'materials'): Promise<ImportResult> {
  await assertCan(ctx.db, ctx.actor.id, 'item.create', ANY);
  const { head, rows } = parseCsv(csv);
  if (!head.includes('name')) throw badRequest(`Header must include "name". Expected: ${MATERIAL_CSV} (plus attr_<name> columns)`);
  if (!head.includes('type') && scope === 'materials') throw badRequest(`Header must include "type". Expected: ${MATERIAL_CSV} (plus attr_<name> columns)`);
  const types = (await ctx.db.query('SELECT * FROM material_type')).rows;
  const errors: ImportResult['errors'] = []; const seen = new Set<string>(); let created = 0, updated = 0;
  await ctx.db.query('SAVEPOINT imp_all');
  for (let n = 0; n < rows.length; n++) {
    const g = (k: string) => rows[n][head.indexOf(k)] ?? '';
    try {
      const attributes: Record<string, unknown> = {};
      head.forEach((h, c) => { if (h.startsWith('attr_') && rows[n][c]) attributes[h.slice(5).replace(/_(.)/g, (_, x) => x.toUpperCase())] = rows[n][c]; });
      await ctx.db.query('SAVEPOINT imp');
      const code = g('code').toUpperCase();
      const have = code ? (await ctx.db.query('SELECT id, version, kind FROM item WHERE code=$1', [code])).rows[0] : null;
      if (have) {
        if (scope === 'fg' && (await ctx.db.query('SELECT 1 FROM sku WHERE item_id=$1 UNION SELECT 1 FROM sku_pack WHERE item_id=$1', [have.id])).rowCount) throw badRequest(`${code} is a style SKU or pack. Change it on the Products screen`);
        if ((have.kind === 'FG') !== (scope === 'fg')) throw badRequest(`${code} belongs to the ${have.kind === 'FG' ? 'Finished goods' : 'Materials'} list`);
        if (seen.has(code)) throw badRequest('Listed twice in this file'); seen.add(code);
        await updateMaterial(ctx, { itemId: have.id, expectedVersion: have.version, name: g('name') || undefined, description: g('description') || undefined, hsnCode: g('hsn') || undefined, gstRate: g('gst') || undefined, reorderLevel: g('reorder_level') || undefined, attributes: Object.keys(attributes).length ? attributes : undefined });
        updated++;
      } else {
        const t = g('type') ? types.find((x) => x.code.toLowerCase() === g('type').toLowerCase() || x.name.toLowerCase() === g('type').toLowerCase()) : types.find((x) => x.kind === 'FG' && x.status === 'active');
        if (!t) throw badRequest(g('type') ? `Unknown material type "${g('type')}"` : 'No finished-goods type is set up');
        if ((t.kind === 'FG') !== (scope === 'fg')) throw badRequest(scope === 'fg' ? `"${t.name}" is not a finished-goods type` : `"${t.name}" is a finished-goods type. Use the Finished goods list`);
        const key = t.id + g('name').toLowerCase(); if (seen.has(key)) throw badRequest('Listed twice in this file'); seen.add(key);
        await createMaterial(ctx, { typeId: t.id, name: g('name'), code: code || undefined, description: g('description'), hsnCode: g('hsn'), gstRate: g('gst'), reorderLevel: g('reorder_level'), unit: g('unit') || undefined, attributes });
        created++;
      }
      await ctx.db.query(dryRun ? 'ROLLBACK TO SAVEPOINT imp' : 'RELEASE SAVEPOINT imp');
    } catch (e) { await ctx.db.query('ROLLBACK TO SAVEPOINT imp').catch(() => {}); errors.push({ row: n + 2, message: (e as Error).message }); }
  }
  if (errors.length || dryRun) await ctx.db.query('ROLLBACK TO SAVEPOINT imp_all');
  return { created: errors.length ? 0 : created, updated: errors.length ? 0 : updated, errors, dryRun };
}

export async function importParties(ctx: Ctx, csv: string, dryRun = false, scope: 'vendor' = 'vendor'): Promise<ImportResult> {
  await assertCan(ctx.db, ctx.actor.id, 'partner.create', ANY);
  const { head, rows } = parseCsv(csv);
  if (!head.includes('name')) throw badRequest(`Header must include "name". Expected: ${PARTY_CSV}`);
  const errors: ImportResult['errors'] = []; let created = 0, updated = 0; const seen = new Set<string>();
  await ctx.db.query('SAVEPOINT imp_all');
  for (let n = 0; n < rows.length; n++) {
    const g = (k: string) => rows[n][head.indexOf(k)] ?? '';
    try {
      const role = (g('role') || scope || '').toLowerCase();
      if (role !== 'vendor') throw badRequest(`This list takes vendors only (got "${role}"). Customers are kept in the CRM app`);
      const vendorType = readVendorType(g('type'));
      const profile = { gstin: g('gstin'), pan: g('pan'), city: g('city'), state: g('state'), phone: g('phone'), email: g('email'), paymentDays: g('payment_days') ? Number(g('payment_days')) : undefined };
      await ctx.db.query('SAVEPOINT imp');
      const code = g('code').toUpperCase();
      const have = code ? (await ctx.db.query('SELECT id, version, is_vendor, is_subcontractor, is_customer FROM partner WHERE code=$1', [code])).rows[0] : null;
      if (have) {
        if (seen.has(code)) throw badRequest('Listed twice in this file'); seen.add(code);
        if (!have.is_vendor && !have.is_subcontractor) throw badRequest(`${code} is not in this list`);
        await updateParty(ctx, { partnerId: have.id, expectedVersion: have.version, name: g('name') || undefined, ...profile, vendorType });
        updated++;
      } else {
        await createParty(ctx, { name: g('name'), role: 'vendor', vendorType, code: code || undefined, ...profile, contact: g('contact_name') ? { name: g('contact_name'), phone: g('contact_phone') } : undefined });
        created++;
      }
      await ctx.db.query(dryRun ? 'ROLLBACK TO SAVEPOINT imp' : 'RELEASE SAVEPOINT imp');
    } catch (e) { await ctx.db.query('ROLLBACK TO SAVEPOINT imp').catch(() => {}); errors.push({ row: n + 2, message: (e as Error).message }); }
  }
  if (errors.length || dryRun) await ctx.db.query('ROLLBACK TO SAVEPOINT imp_all');
  return { created: errors.length ? 0 : created, updated: errors.length ? 0 : updated, errors, dryRun };
}

// ── owner approval: these master commands wait for the owner (see core/governance.ts) ──
export const createMaterialType = govern('mtype.create', createMaterialTypeNow, async (ctx: Ctx, i: TypeUnits & { code: string; name: string; kind: string; defaultUnit: string; tracking?: string; prefix?: string; attrs?: AttrDef[] }): Promise<Meta> => ({ entityType: 'material_type', summary: `New material type ${i.code?.toUpperCase()} · ${i.name}` }));
export const updateMaterialType = govern('mtype.update', updateMaterialTypeNow, async (ctx: Ctx, i: TypeUnits & { id: string; name?: string; attrs?: AttrDef[]; status?: 'active' | 'inactive'; tracking?: string; defaultUnit?: string }): Promise<Meta> => ({ entityType: 'material_type', entityId: i.id, summary: `Change material type ${await label(ctx.db, 'material_type', i.id)}: ${fieldsOf(i)}` }));
export const updateMaterial = govern('item.update', updateMaterialNow, async (ctx: Ctx, i: MaterialUnits & MaterialEdit & { itemId: string; expectedVersion: number; name?: string; description?: string; hsnCode?: string; gstRate?: string; reorderLevel?: string; attributes?: Record<string, unknown>; typeId?: string }): Promise<Meta> => ({ entityType: 'item', entityId: i.itemId, summary: `Change material ${await label(ctx.db, 'item', i.itemId)}: ${fieldsOf(i)}`, when: (await ctx.db.query('SELECT status FROM item WHERE id=$1', [i.itemId])).rows[0]?.status !== 'draft' }));
export const setMaterialActive = govern('item.active', setMaterialActiveNow, async (ctx: Ctx, i: { itemId: string; expectedVersion: number; active: boolean; reason?: string }): Promise<Meta> => ({ entityType: 'item', entityId: i.itemId, summary: `${i.active ? 'Switch back on' : 'Switch off'} material ${await label(ctx.db, 'item', i.itemId)}${i.reason ? ': ' + i.reason : ''}` }));
export const updateParty = govern('party.update', updatePartyNow, async (ctx: Ctx, i: PartnerProfile & { partnerId: string; expectedVersion: number; vendorType?: VendorType }): Promise<Meta> => ({ entityType: 'partner', entityId: i.partnerId, summary: `Change vendor ${await label(ctx.db, 'partner', i.partnerId)}: ${fieldsOf(i)}`, when: (await ctx.db.query('SELECT status FROM partner WHERE id=$1', [i.partnerId])).rows[0]?.status !== 'draft' }));
export const addContact = govern('party.contact.add', addContactNow, async (ctx: Ctx, i: { partnerId: string; name: string; role?: string; phone?: string; email?: string; primary?: boolean }): Promise<Meta> => ({ entityType: 'partner', entityId: i.partnerId, summary: `Add contact ${i.name} to ${await label(ctx.db, 'partner', i.partnerId)}`, when: (await ctx.db.query('SELECT status FROM partner WHERE id=$1', [i.partnerId])).rows[0]?.status !== 'draft' }));
export const removeContact = govern('party.contact.remove', removeContactNow, async (ctx: Ctx, i: { contactId: string }): Promise<Meta> => await (async () => { const pid = (await ctx.db.query('SELECT partner_id FROM partner_contact WHERE id=$1', [i.contactId])).rows[0]?.partner_id; return { entityType: 'partner', entityId: pid ?? null, summary: `Remove a contact of ${pid ? await label(ctx.db, 'partner', pid) : 'a vendor'}`, when: !pid || (await ctx.db.query('SELECT status FROM partner WHERE id=$1', [pid])).rows[0]?.status !== 'draft' }; })());
export const addAddress = govern('party.address.add', addAddressNow, async (ctx: Ctx, i: AddressInput & { partnerId: string; kind: string }): Promise<Meta> => ({ entityType: 'partner', entityId: i.partnerId, summary: `Add ${i.kind} address to ${await label(ctx.db, 'partner', i.partnerId)}`, when: (await ctx.db.query('SELECT status FROM partner WHERE id=$1', [i.partnerId])).rows[0]?.status !== 'draft' }));
export const updateAddress = govern('party.address.update', updateAddressNow, async (ctx: Ctx, i: AddressInput & { addressId: string }): Promise<Meta> => await (async () => { const pid = (await ctx.db.query('SELECT partner_id FROM partner_address WHERE id=$1', [i.addressId])).rows[0]?.partner_id; return { entityType: 'partner', entityId: pid ?? null, summary: `Change an address of ${pid ? await label(ctx.db, 'partner', pid) : 'a vendor'}`, when: !pid || (await ctx.db.query('SELECT status FROM partner WHERE id=$1', [pid])).rows[0]?.status !== 'draft' }; })());
export const setDefaultAddress = govern('party.address.default', setDefaultAddressNow, async (ctx: Ctx, i: { addressId: string }): Promise<Meta> => await (async () => { const pid = (await ctx.db.query('SELECT partner_id FROM partner_address WHERE id=$1', [i.addressId])).rows[0]?.partner_id; return { entityType: 'partner', entityId: pid ?? null, summary: `Change the default address of ${pid ? await label(ctx.db, 'partner', pid) : 'a vendor'}`, when: !pid || (await ctx.db.query('SELECT status FROM partner WHERE id=$1', [pid])).rows[0]?.status !== 'draft' }; })());
export const removeAddress = govern('party.address.remove', removeAddressNow, async (ctx: Ctx, i: { addressId: string }): Promise<Meta> => await (async () => { const pid = (await ctx.db.query('SELECT partner_id FROM partner_address WHERE id=$1', [i.addressId])).rows[0]?.partner_id; return { entityType: 'partner', entityId: pid ?? null, summary: `Remove an address of ${pid ? await label(ctx.db, 'partner', pid) : 'a vendor'}`, when: !pid || (await ctx.db.query('SELECT status FROM partner WHERE id=$1', [pid])).rows[0]?.status !== 'draft' }; })());
export const suspendParty = govern('party.suspend', suspendPartyNow, async (ctx: Ctx, i: { partnerId: string; expectedVersion: number; reason: string }): Promise<Meta> => ({ entityType: 'partner', entityId: i.partnerId, summary: `Suspend vendor ${await label(ctx.db, 'partner', i.partnerId)}: ${i.reason}` }));
export const reactivateParty = govern('party.reactivate', reactivatePartyNow, async (ctx: Ctx, i: { partnerId: string; expectedVersion: number }): Promise<Meta> => ({ entityType: 'partner', entityId: i.partnerId, summary: `Reactivate vendor ${await label(ctx.db, 'partner', i.partnerId)}` }));
