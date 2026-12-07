// Sampling. Fabric and trim samples: new-material samples from vendors (sent through the vendor app, or recorded by us when handed
// over), kept as vendor parcels of purpose material_sample. New product samples: garments being developed, in house or by a vendor,
// with picture, costing and the decision to go ahead.
import type { Ctx } from '../core/command.js';
import type { Db } from '../db/pool.js';
import { assertCan, can } from '../core/permissions.js';
import { audit } from '../core/audit.js';
import { nextNumber } from '../core/numbering.js';
import { badRequest, invalidState, notFound, staleVersion } from '../core/errors.js';

const ANY = { anySite: true } as const;
const IMG = ['image/jpeg', 'image/png', 'image/webp'];
function image(p?: { mime: string; dataBase64: string } | null) {
  if (!p?.dataBase64) return { mime: null, data: null };
  if (!IMG.includes(p.mime)) throw badRequest('The picture must be a JPG, PNG or WEBP image');
  const b = p.dataBase64.replace(/^data:[^,]*,/, '');
  if ((b.length * 3) / 4 > 3 * 1024 * 1024) throw badRequest('The picture is over 3 MB');
  return { mime: p.mime, data: b };
}
const money = (v: unknown, what: string) => { if (v == null || String(v).trim() === '') return null; const n = Number(v); if (!(n >= 0 && n < 1e9)) throw badRequest(`${what}: a number, 0 or more`); return n; };

// ───────────── fabric and trim samples ─────────────
/** Every new-material sample from every vendor, newest first. */
export async function materialSamples(db: Db, userId: string, f: { partnerId?: string; type?: string; status?: string; q?: string } = {}) {
  if (!(await can(db, userId, 'vendor.inbox', ANY)) && !(await can(db, userId, 'sample.view', ANY))) return null;
  const q = f.q?.trim() ? `%${f.q.trim().toLowerCase()}%` : null;
  return (await db.query(`SELECT c.id, c.number, c.sample_name, c.sample_type, c.price::float AS price, c.price_unit, c.description, c.response, c.status, c.courier, c.tracking_no, c.sent_on::text,
      (c.photo_data IS NOT NULL) AS has_photo, p.id AS partner_id, p.name AS vendor, p.code AS vendor_code, du.display_name AS decided_by_name, c.created_at
    FROM vendor_parcel c JOIN partner p ON p.id=c.partner_id LEFT JOIN app_user du ON du.id=c.decided_by
    WHERE c.purpose='material_sample' AND ($1::uuid IS NULL OR c.partner_id=$1) AND ($2::text IS NULL OR lower(COALESCE(c.sample_type,''))=lower($2))
      AND ($3::text IS NULL OR c.status=$3) AND ($4::text IS NULL OR lower(COALESCE(c.sample_name,'') || ' ' || c.description || ' ' || p.name) LIKE $4)
    ORDER BY c.created_at DESC LIMIT 300`, [f.partnerId || null, f.type || null, f.status || null, q])).rows;
}

// ───────────── new product samples ─────────────
export const PRODUCT_STATUS: Record<string, string> = { development: 'In development', review: 'For review', approved: 'Approved', rejected: 'Rejected', dropped: 'Dropped' };
export type ProductSampleInput = { name: string; categoryId?: string | null; brandId?: string | null; colours?: string; sizes?: string; source?: 'in_house' | 'vendor'; partnerId?: string | null;
  fabric?: string; costPrice?: string | number | null; targetMrp?: string | number | null; remarks?: string; photo?: { mime: string; dataBase64: string } | null };

export async function listProductSamples(db: Db, userId: string, f: { status?: string; q?: string } = {}) {
  if (!(await can(db, userId, 'sample.view', ANY))) return null;
  const q = f.q?.trim() ? `%${f.q.trim().toLowerCase()}%` : null;
  return (await db.query(`SELECT s.id, s.number, s.name, s.colours, s.sizes, s.source, s.fabric, s.cost_price::float AS cost_price, s.target_mrp::float AS target_mrp, s.remarks, s.status, s.decision, s.version,
      (s.photo_data IS NOT NULL) AS has_photo, c.name AS category, b.name AS brand, p.name AS vendor, u.display_name AS created_by_name, du.display_name AS decided_by_name, s.created_at, s.created_at::date::text AS created_on, s.decided_at
    FROM product_sample s LEFT JOIN product_category c ON c.id=s.category_id LEFT JOIN brand b ON b.id=s.brand_id LEFT JOIN partner p ON p.id=s.partner_id
    JOIN app_user u ON u.id=s.created_by LEFT JOIN app_user du ON du.id=s.decided_by
    WHERE ($1::text IS NULL OR s.status=$1) AND ($2::text IS NULL OR lower(s.name || ' ' || s.number || ' ' || COALESCE(s.fabric,'')) LIKE $2) ORDER BY s.created_at DESC LIMIT 300`, [f.status || null, q])).rows;
}

function check(i: Partial<ProductSampleInput>) {
  if (i.name !== undefined && !(i.name ?? '').trim()) throw badRequest('Give the sample a name, e.g. "Seamless T-shirt bra, moulded cups"');
  if (i.source && !['in_house', 'vendor'].includes(i.source)) throw badRequest('Made in house, or by a vendor');
  if (i.source === 'vendor' && !i.partnerId) throw badRequest('Which vendor made it?');
}
export async function createProductSample(ctx: Ctx, i: ProductSampleInput) {
  await assertCan(ctx.db, ctx.actor.id, 'sample.manage', ANY);
  check({ ...i, name: i.name ?? '' });
  const ph = image(i.photo);
  const site = (await ctx.db.query('SELECT id FROM site ORDER BY code LIMIT 1')).rows[0].id;
  const number = await nextNumber(ctx, site, 'SMP');
  const r = (await ctx.db.query(`INSERT INTO product_sample(number, name, category_id, brand_id, colours, sizes, source, partner_id, fabric, cost_price, target_mrp, remarks, photo_mime, photo_data, created_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING id, number, status, version`,
    [number, i.name.trim().slice(0, 120), i.categoryId || null, i.brandId || null, i.colours?.trim() || null, i.sizes?.trim() || null, i.source ?? 'in_house', i.source === 'vendor' ? i.partnerId : null,
     i.fabric?.trim() || null, money(i.costPrice, 'Cost price'), money(i.targetMrp, 'Target MRP'), i.remarks?.trim() || null, ph.mime, ph.data, ctx.actor.id])).rows[0];
  await audit(ctx, { action: 'sample.create', entityType: 'product_sample', entityId: r.id, after: { number, name: i.name } });
  return r;
}

/** Move a sample on: for review, or (by whoever approves) approved, rejected or dropped, with remarks. Also edit its costing and remarks. */
export async function updateProductSample(ctx: Ctx, i: { id: string; expectedVersion: number; status?: string; decision?: string; costPrice?: string | number | null; targetMrp?: string | number | null; remarks?: string; photo?: { mime: string; dataBase64: string } | null }) {
  await assertCan(ctx.db, ctx.actor.id, 'sample.manage', ANY);
  const s = (await ctx.db.query('SELECT * FROM product_sample WHERE id=$1 FOR UPDATE', [i.id])).rows[0]; if (!s) throw notFound('Sample');
  if (s.version !== i.expectedVersion) throw staleVersion(i.expectedVersion, s.version);
  let status = s.status;
  if (i.status && i.status !== s.status) {
    if (!PRODUCT_STATUS[i.status]) throw badRequest('Unknown stage');
    if (['approved', 'rejected', 'dropped'].includes(s.status)) throw invalidState(`This sample is already ${PRODUCT_STATUS[s.status].toLowerCase()}`);
    if (['approved', 'rejected'].includes(i.status)) {
      await assertCan(ctx.db, ctx.actor.id, 'sample.approve', ANY);
      if (i.status === 'rejected' && !i.decision?.trim()) throw badRequest('Say why it is rejected');
    }
    status = i.status;
  }
  const decided = status !== s.status && ['approved', 'rejected', 'dropped'].includes(status);
  const ph = i.photo ? image(i.photo) : { mime: s.photo_mime, data: s.photo_data };
  const r = (await ctx.db.query(`UPDATE product_sample SET status=$2, decision=$3, decided_by=$4, decided_at=$5, cost_price=$6, target_mrp=$7, remarks=$8, photo_mime=$9, photo_data=$10, version=version+1 WHERE id=$1 RETURNING id, number, status, version`,
    [s.id, status, decided ? i.decision?.trim() || null : s.decision, decided ? ctx.actor.id : s.decided_by, decided ? new Date() : s.decided_at,
     i.costPrice === undefined ? s.cost_price : money(i.costPrice, 'Cost price'), i.targetMrp === undefined ? s.target_mrp : money(i.targetMrp, 'Target MRP'), i.remarks === undefined ? s.remarks : i.remarks.trim() || null, ph.mime, ph.data])).rows[0];
  await audit(ctx, { action: 'sample.update', entityType: 'product_sample', entityId: s.id, before: { status: s.status }, after: { status, decision: i.decision ?? null } });
  return r;
}
export async function productSamplePhoto(db: Db, userId: string, id: string) {
  await assertCan(db, userId, 'sample.view', ANY);
  const r = (await db.query('SELECT photo_mime AS mime, photo_data AS data FROM product_sample WHERE id=$1', [id])).rows[0];
  if (!r?.data) throw notFound('Photo');
  return { mime: r.mime as string, data: r.data as string };
}
