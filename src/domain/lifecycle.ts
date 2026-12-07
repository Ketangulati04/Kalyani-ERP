// Article lifecycle: close a colour (and name the colour that replaces it), stop production of the whole article or one colour from a
// chosen stage onwards, and undo either. All of these are master changes, so anyone but the owner asks the owner first.
import type { Ctx } from '../core/command.js';
import type { Db } from '../db/pool.js';
import { govern, label, type Meta } from '../core/governance.js';
import { assertCan } from '../core/permissions.js';
import { audit } from '../core/audit.js';
import { badRequest, invalidState, notFound } from '../core/errors.js';
import { getColours } from './catalog.js';
import { createSkus } from './bom.js';

const ANY = { anySite: true } as const;
export const STOP_STAGES = ['PLANNING', 'CUTTING', 'STITCHING', 'PACKING'] as const;
export type StopStage = (typeof STOP_STAGES)[number];
export const STOP_LABEL: Record<StopStage, string> = { PLANNING: 'Planning and material purchase', CUTTING: 'Cutting', STITCHING: 'Stitching', PACKING: 'Packing' };
/** The earlier of two stops (a stop from cutting also blocks stitching and packing). */
export const firstStop = (a: string | null | undefined, b: string | null | undefined): StopStage | null => {
  const ia = a ? STOP_STAGES.indexOf(a as StopStage) : 99, ib = b ? STOP_STAGES.indexOf(b as StopStage) : 99;
  return Math.min(ia, ib) === 99 ? null : STOP_STAGES[Math.min(ia, ib)];
};
/** Is this stage blocked by a stop from `stop`? */
export const blocks = (stop: string | null | undefined, stage: StopStage) => !!stop && STOP_STAGES.indexOf(stop as StopStage) <= STOP_STAGES.indexOf(stage);

type Colour = { code: string; name: string };
async function styleFor(ctx: Ctx, styleId: string) {
  await assertCan(ctx.db, ctx.actor.id, 'article.edit', ANY);
  const s = (await ctx.db.query('SELECT * FROM product_style WHERE id=$1 FOR UPDATE', [styleId])).rows[0];
  if (!s) throw notFound('Article');
  if (s.combo_of) throw invalidState('A pack follows its article. Close colours or stop production on the article itself');
  return s;
}
const reasonOf = (r: string | undefined) => { const x = (r ?? '').trim(); if (x.length < 3) throw badRequest('Say why'); return x; };

/** Close a colour: its SKUs stay for selling what is left, nothing new is planned or made. Optionally a new colour takes its place. */
async function closeColourNow(ctx: Ctx, i: { styleId: string; colour: string; replaceWith?: string | null; reason: string }) {
  const s = await styleFor(ctx, i.styleId); const reason = reasonOf(i.reason);
  const code = (i.colour ?? '').toUpperCase(); const colours = s.colours as Colour[];
  if (!code) throw badRequest('Choose the colour to close');
  if (!colours.some((c) => c.code === code)) throw badRequest(`${s.code} has no colour ${code}`);
  const open = (await ctx.db.query('SELECT count(*)::int n FROM sku WHERE style_id=$1 AND colour_code=$2 AND closed_at IS NULL', [s.id, code])).rows[0].n;
  if (!open) throw invalidState((await ctx.db.query('SELECT 1 FROM sku WHERE style_id=$1 AND colour_code=$2', [s.id, code])).rowCount ? `Colour ${code} is already closed` : `Colour ${code} has no SKUs yet. Just remove it from the article's colours`);
  const rep = i.replaceWith ? i.replaceWith.toUpperCase() : null;
  if (rep === code) throw badRequest('The new colour must be a different colour');
  let added: Colour | null = null;
  if (rep) {
    const m = (await getColours(ctx.db, [rep]))[0];
    if (!m) throw badRequest(`Colour ${rep} is not in the Colours master. Add it there first`);
    if (m.status !== 'active') throw badRequest(`Colour ${rep} (${m.name}) is switched off in the Colours master`);
    if (!colours.some((c) => c.code === rep)) { added = { code: rep, name: m.name }; await ctx.db.query('UPDATE product_style SET colours=$2, version=version+1 WHERE id=$1', [s.id, JSON.stringify([...colours, added])]); }
  }
  await ctx.db.query('UPDATE sku SET closed_at=CURRENT_DATE, replaced_by=$3, stop_reason=$4 WHERE style_id=$1 AND colour_code=$2 AND closed_at IS NULL', [s.id, code, rep, reason]);
  if (added && s.status !== 'disable') await createSkus(ctx, { styleId: s.id });
  await audit(ctx, { action: 'style.colour.close', entityType: 'product_style', entityId: s.id, after: { colour: code, replacedBy: rep, skus: open }, reason });
  return (await ctx.db.query('SELECT * FROM product_style WHERE id=$1', [s.id])).rows[0];
}

/** Open a closed colour again. */
async function reopenColourNow(ctx: Ctx, i: { styleId: string; colour: string }) {
  const s = await styleFor(ctx, i.styleId); const code = (i.colour ?? '').toUpperCase();
  const r = await ctx.db.query('UPDATE sku SET closed_at=NULL, replaced_by=NULL, stop_reason=CASE WHEN stop_stage IS NULL THEN NULL ELSE stop_reason END WHERE style_id=$1 AND colour_code=$2 AND closed_at IS NOT NULL', [s.id, code]);
  if (!r.rowCount) throw invalidState(`Colour ${code} is not closed`);
  await audit(ctx, { action: 'style.colour.reopen', entityType: 'product_style', entityId: s.id, after: { colour: code } });
  return s;
}

/** Stop production of the whole article (no colour) or one colour, from a stage onwards. */
async function stopProductionNow(ctx: Ctx, i: { styleId: string; colour?: string | null; stage: StopStage; reason: string }) {
  const s = await styleFor(ctx, i.styleId); const reason = reasonOf(i.reason);
  if (!STOP_STAGES.includes(i.stage)) throw badRequest(`Stage: one of ${STOP_STAGES.map((x) => STOP_LABEL[x]).join(', ')}`);
  if (i.colour) {
    const code = i.colour.toUpperCase();
    const r = await ctx.db.query('UPDATE sku SET stop_stage=$3, stop_reason=$4, stopped_at=CURRENT_DATE WHERE style_id=$1 AND colour_code=$2', [s.id, code, i.stage, reason]);
    if (!r.rowCount) throw invalidState(`${s.code} has no SKUs in colour ${code}`);
  } else await ctx.db.query('UPDATE product_style SET stop_stage=$2, stop_reason=$3, stopped_at=CURRENT_DATE, version=version+1 WHERE id=$1', [s.id, i.stage, reason]);
  await audit(ctx, { action: 'style.production.stop', entityType: 'product_style', entityId: s.id, after: { colour: i.colour ?? 'all', stage: i.stage }, reason });
  return s;
}

/** Start production again (the whole article, or one colour). */
async function resumeProductionNow(ctx: Ctx, i: { styleId: string; colour?: string | null }) {
  const s = await styleFor(ctx, i.styleId);
  if (i.colour) {
    const r = await ctx.db.query('UPDATE sku SET stop_stage=NULL, stopped_at=NULL, stop_reason=CASE WHEN closed_at IS NULL THEN NULL ELSE stop_reason END WHERE style_id=$1 AND colour_code=$2 AND stop_stage IS NOT NULL', [s.id, i.colour.toUpperCase()]);
    if (!r.rowCount) throw invalidState(`Production of colour ${i.colour} is not stopped`);
  } else {
    if (!s.stop_stage) throw invalidState(`Production of ${s.code} is not stopped`);
    await ctx.db.query('UPDATE product_style SET stop_stage=NULL, stop_reason=NULL, stopped_at=NULL, version=version+1 WHERE id=$1', [s.id]);
  }
  await audit(ctx, { action: 'style.production.resume', entityType: 'product_style', entityId: s.id, after: { colour: i.colour ?? 'all' } });
  return s;
}

const art = (ctx: Ctx, id: string) => label(ctx.db, 'product_style', id);
export const closeColour = govern('article.colour.close', closeColourNow, async (ctx: Ctx, i: { styleId: string; colour: string; replaceWith?: string | null }): Promise<Meta> => ({ entityType: 'product_style', entityId: i.styleId, summary: `Close colour ${i.colour} of ${await art(ctx, i.styleId)}${i.replaceWith ? `, ${i.replaceWith} in its place` : ''}` }));
export const reopenColour = govern('article.colour.reopen', reopenColourNow, async (ctx: Ctx, i: { styleId: string; colour: string }): Promise<Meta> => ({ entityType: 'product_style', entityId: i.styleId, summary: `Open colour ${i.colour} of ${await art(ctx, i.styleId)} again` }));
export const stopProduction = govern('article.production.stop', stopProductionNow, async (ctx: Ctx, i: { styleId: string; colour?: string | null; stage: StopStage }): Promise<Meta> => ({ entityType: 'product_style', entityId: i.styleId, summary: `Stop production of ${await art(ctx, i.styleId)}${i.colour ? ` colour ${i.colour}` : ''} from ${STOP_LABEL[i.stage] ?? i.stage}` }));
export const resumeProduction = govern('article.production.resume', resumeProductionNow, async (ctx: Ctx, i: { styleId: string; colour?: string | null }): Promise<Meta> => ({ entityType: 'product_style', entityId: i.styleId, summary: `Start production of ${await art(ctx, i.styleId)}${i.colour ? ` colour ${i.colour}` : ''} again` }));

/** Where an article stands: its own stop, and per colour whether it is closed or stopped. */
export async function lifecycleOf(db: Db, styleId: string) {
  const s = (await db.query('SELECT stop_stage, stop_reason, stopped_at::text, colours FROM product_style WHERE id=$1', [styleId])).rows[0];
  if (!s) throw notFound('Article');
  const rows = (await db.query(`SELECT colour_code AS code, min(closed_at)::text AS closed_at, max(replaced_by) AS replaced_by, max(stop_stage) AS stop_stage, max(stop_reason) AS reason, min(stopped_at)::text AS stopped_at, count(*)::int AS skus
      FROM sku WHERE style_id=$1 GROUP BY colour_code`, [styleId])).rows;
  const name = new Map((s.colours as Colour[]).map((c) => [c.code, c.name]));
  return { stop: s.stop_stage as StopStage | null, reason: s.stop_reason as string | null, stoppedAt: s.stopped_at as string | null,
    colours: rows.map((r) => ({ ...r, name: name.get(r.code) ?? r.code, replaced_name: r.replaced_by ? name.get(r.replaced_by) ?? r.replaced_by : null })) };
}

/** For each SKU: the stage production is stopped from (its own stop or its article's, whichever is earlier), and whether its colour is closed. */
export async function stopsOf(db: Db, skuIds: string[]) {
  const rows = skuIds.length ? (await db.query(`SELECT k.id, k.code, k.stop_stage, s.stop_stage AS style_stop, k.closed_at IS NOT NULL AS closed FROM sku k JOIN product_style s ON s.id=k.style_id WHERE k.id = ANY($1::uuid[])`, [skuIds])).rows : [];
  return new Map(rows.map((r) => [r.id as string, { code: r.code as string, stop: firstStop(r.stop_stage, r.style_stop), closed: r.closed as boolean }]));
}
/** Refuse if any of these SKUs may not go through this stage. A closed colour makes nothing new (planning and cutting). */
export async function assertCanProduce(db: Db, skuIds: string[], stage: StopStage, newWork = false) {
  for (const x of (await stopsOf(db, skuIds)).values()) {
    if (blocks(x.stop, stage)) throw invalidState(`Production of ${x.code} is stopped from ${STOP_LABEL[x.stop!]}`);
    if (newWork && x.closed) throw invalidState(`${x.code}: this colour is closed, nothing new is made`);
  }
}
