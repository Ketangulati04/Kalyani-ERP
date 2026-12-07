// Vendor rates: one list for purchase rates (a vendor's price for a material) and job-work rates (a sub-contracting vendor's price
// for a process on a material), material-wise or colour-wise, by date, with the vendor's quotation attached.
import type { Ctx } from '../core/command.js';
import type { Db } from '../db/pool.js';
import { assertCan, can } from '../core/permissions.js';
import { audit } from '../core/audit.js';
import { badRequest, notFound } from '../core/errors.js';

const ANY = { anySite: true } as const;
export const QUOTE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'] as const;
export const QUOTE_MAX = 3 * 1024 * 1024;

/** Attach the vendor's quotation (a photo, scan or PDF, up to 3 MB) to a rate. */
export async function attachQuote(ctx: Ctx, i: { rateId: string; fileName: string; mime: string; dataBase64: string }) {
  await assertCan(ctx.db, ctx.actor.id, 'rate.propose', ANY);
  const r = (await ctx.db.query('SELECT id FROM rate WHERE id=$1', [i.rateId])).rows[0];
  if (!r) throw notFound('Rate');
  if (!(QUOTE_TYPES as readonly string[]).includes(i.mime)) throw badRequest('The quotation must be a JPG, PNG or WEBP image, or a PDF');
  const data = (i.dataBase64 ?? '').replace(/^data:[^,]*,/, '');
  if (!/^[A-Za-z0-9+/]+=*$/.test(data)) throw badRequest('The file could not be read');
  const size = Math.floor((data.length * 3) / 4) - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0);
  if (size > QUOTE_MAX) throw badRequest('The quotation is over 3 MB. Take a smaller photo or scan');
  const name = (i.fileName ?? '').trim().slice(0, 120) || 'quotation';
  const d = (await ctx.db.query(`INSERT INTO rate_document(rate_id, file_name, mime, size_bytes, data, uploaded_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id, file_name, mime, size_bytes, uploaded_at`,
    [r.id, name, i.mime, size, data, ctx.actor.id])).rows[0];
  await audit(ctx, { action: 'rate.quote', entityType: 'rate', entityId: r.id, after: { file: name, bytes: size } });
  return d;
}

/** One quotation file, to show or download. */
export async function getQuote(db: Db, userId: string, docId: string) {
  if (!(await can(db, userId, 'partner.view', ANY)) && !(await can(db, userId, 'item.view', ANY))) throw notFound('Quotation');
  const d = (await db.query('SELECT id, rate_id, file_name, mime, size_bytes, data, uploaded_at FROM rate_document WHERE id=$1', [docId])).rows[0];
  if (!d) throw notFound('Quotation');
  return d as { id: string; rate_id: string; file_name: string; mime: string; size_bytes: number; data: string; uploaded_at: string };
}

export type RateFilter = { kind?: 'purchase' | 'job'; partnerId?: string; itemId?: string; status?: string; on?: string; q?: string };
/**
 * Every rate with its vendor, material (and colour, or "all colours" for a base material), process, dates, status, whether it
 * is in force on the chosen day, and its quotations.
 */
export async function listRates(db: Db, userId: string, f: RateFilter = {}) {
  if (!(await can(db, userId, 'partner.view', ANY))) return null;
  const on = f.on && /^\d{4}-\d{2}-\d{2}$/.test(f.on) ? f.on : new Date().toISOString().slice(0, 10);
  const q = f.q?.trim() ? `%${f.q.trim().toLowerCase()}%` : null;
  return (await db.query(
    `SELECT r.id, r.kind, r.process, r.rate::text, r.unit, r.min_qty::text, r.effective_from::text, r.effective_to::text, r.status, r.quote_ref, r.note, r.proposed_by, r.proposed_at,
            p.id AS partner_id, p.code AS vendor_code, p.name AS vendor, i.id AS item_id, COALESCE(i.code, ps.code) AS item_code, COALESCE(i.name, ps.name) AS item_name, i.colour_code, r.style_id, ps.brand_id, ps.category_id, r.reject_reason,
            i.parent_id AS base_id, pi.code AS base_code, pi.name AS base_name, (SELECT count(*) FROM item c WHERE c.parent_id=i.id AND c.colour_code IS NOT NULL)::int AS n_colours,
            pu.display_name AS proposer, au.display_name AS approver,
            (r.status IN ('approved','superseded') AND r.effective_from <= $1::date AND (r.effective_to IS NULL OR r.effective_to >= $1::date)) AS in_force,
            COALESCE((SELECT json_agg(json_build_object('id', d.id, 'file', d.file_name, 'mime', d.mime, 'bytes', d.size_bytes) ORDER BY d.uploaded_at) FROM rate_document d WHERE d.rate_id=r.id), '[]') AS docs
       FROM rate r JOIN partner p ON p.id=r.partner_id LEFT JOIN item i ON i.id=r.item_id LEFT JOIN product_style ps ON ps.id=r.style_id LEFT JOIN item pi ON pi.id=i.parent_id
       LEFT JOIN app_user pu ON pu.id=r.proposed_by LEFT JOIN app_user au ON au.id=r.approved_by
      WHERE ($2::text IS NULL OR r.kind=$2) AND ($3::uuid IS NULL OR r.partner_id=$3) AND ($4::uuid IS NULL OR r.item_id=$4 OR i.parent_id=$4)
        AND ($5::text IS NULL OR r.status=$5 OR ($5='in_force' AND r.status IN ('approved','superseded') AND r.effective_from <= $1::date AND (r.effective_to IS NULL OR r.effective_to >= $1::date)))
        AND ($6::text IS NULL OR lower(COALESCE(i.code, ps.code)) LIKE $6 OR lower(COALESCE(i.name, ps.name)) LIKE $6 OR lower(p.name) LIKE $6 OR lower(COALESCE(r.process,'')) LIKE $6)
      ORDER BY p.name, COALESCE(i.code, ps.code), r.kind, r.process NULLS FIRST, r.effective_from DESC`,
    [on, f.kind ?? null, f.partnerId || null, f.itemId || null, f.status || null, q])).rows;
}
