// Material MSL: each material with its colours, how much of it production uses a month and in which articles, and a suggested MSL.
// Monthly usage is worked out from the finished goods: pieces dispatched in the last 6 months, per month, × each article's approved BOM
// (the quantity for that size with its wastage; a job-work line also uses its input material, plus the job worker's loss).
import type { Db } from '../db/pool.js';
import { applies, lineQty, jobInput } from './bom.js';
import { stockLevels } from './stock-levels.js';

type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
type Use = { style_id: string; code: string; name: string; per_piece: number; n: number; monthly: number; skus: number; sale: number; fg_msl: number; seen?: Set<string> };

/** For every material: monthly usage, and by article the average quantity per piece (over its SKUs) and the monthly usage. */
export async function materialUsage(db: Db) {
  const skus = (await db.query(`SELECT k.id, k.size, k.colour_code, k.cup, k.style_id, s.code, s.name, b.id AS bom_id, COALESCE(i.min_stock, 0)::float AS fg_msl,
      COALESCE((SELECT sum(dl.qty) FROM dispatch_line dl JOIN dispatch dp ON dp.id=dl.dispatch_id JOIN so_line sl ON sl.id=dl.so_line_id WHERE sl.item_id=k.item_id AND dp.dispatched_at >= now() - interval '6 months'),0)::float AS sold6
    FROM sku k JOIN item i ON i.id=k.item_id JOIN product_style s ON s.id=k.style_id JOIN bom b ON b.style_id=s.id AND b.status='active'`)).rows as Row[];
  const lines = (await db.query(`SELECT l.* FROM bom_line l JOIN bom b ON b.id=l.bom_id WHERE b.status='active'`)).rows as Row[];
  const byBom = new Map<string, Row[]>(); for (const l of lines) byBom.set(l.bom_id, [...(byBom.get(l.bom_id) ?? []), l]);
  const out = new Map<string, { monthly: number; articles: Map<string, Use> }>();
  const add = (itemId: string, k: Row, perPiece: number) => {
    const e = out.get(itemId) ?? { monthly: 0, articles: new Map<string, Use>() }; out.set(itemId, e);
    const m = (k.sold6 / 6) * perPiece; e.monthly += m;
    const a = e.articles.get(k.style_id) ?? { style_id: k.style_id, code: k.code, name: k.name, per_piece: 0, n: 0, monthly: 0, skus: 0, sale: 0, fg_msl: 0, seen: new Set<string>() }; e.articles.set(k.style_id, a);
    a.per_piece += perPiece; a.n += 1; a.monthly += m;
    // the SKUs that use it: how many, their sale a month and their MSL (each SKU once, even if two lines use the material)
    if (!a.seen!.has(k.id)) { a.seen!.add(k.id); a.skus += 1; a.sale += k.sold6 / 6; a.fg_msl += k.fg_msl; }
  };
  for (const k of skus) for (const l of byBom.get(k.bom_id) ?? []) {
    if (!applies(l as never, k.size, k.colour_code, k.cup)) continue;
    const g = lineQty(l as never, k.size).gross; add(l.item_id, k, g);
    if (l.job_work && l.job_input_item_id) add(l.job_input_item_id, k, jobInput(g, Number(l.job_loss_pct)));
  }
  return new Map([...out].map(([id, e]) => [id, { monthly: e.monthly, articles: [...e.articles.values()].map(({ seen: _s, ...a }) => ({ ...a, per_piece: a.n ? a.per_piece / a.n : 0, need_msl: a.n ? (a.per_piece / a.n) * a.fg_msl : 0 })).sort((x, y) => y.monthly - x.monthly) }]));
}

/** Every material (not finished goods) with its colours, stock, MSL, monthly usage, where it is used and a suggested MSL. */
export async function materialMsl(db: Db, userId: string) {
  const levels = await stockLevels(db, userId); if (!levels) return null;
  const use = await materialUsage(db);
  const lead = Number((await db.query('SELECT lead_days FROM plan_setting')).rows[0]?.lead_days ?? 21);
  const meta = new Map((await db.query(`SELECT i.id, i.version, t.name AS type_name, i.parent_id FROM item i LEFT JOIN material_type t ON t.id=i.material_type_id WHERE i.kind <> 'FG'`)).rows.map((r) => [r.id as string, r]));
  const suggest = (monthly: number) => (monthly > 0 ? Math.ceil(monthly * lead / 30) : null);
  const merge = (lists: Use[][]) => { const m = new Map<string, Use>(); for (const a of lists.flat()) { const x = m.get(a.style_id); if (x) { x.monthly += a.monthly; x.per_piece = Math.max(x.per_piece, a.per_piece); x.skus += a.skus; x.sale += a.sale; x.fg_msl += a.fg_msl; } else m.set(a.style_id, { ...a }); } return [...m.values()].sort((x, y) => y.monthly - x.monthly); };
  return levels.filter((x) => x.kind !== 'FG').map((x) => {
    const colours = x.colours.map((c) => { const u = use.get(c.id); return { ...c, version: meta.get(c.id)?.version ?? 0, monthly: u?.monthly ?? 0, articles: u?.articles ?? [], suggested: suggest(u?.monthly ?? 0) }; });
    const own = use.get(x.id);
    const monthly = (own?.monthly ?? 0) + colours.reduce((a, c) => a + c.monthly, 0);
    return { ...x, version: meta.get(x.id)?.version ?? 0, type_name: meta.get(x.id)?.type_name ?? null, monthly, suggested: suggest(monthly), lead,
      own_articles: own?.articles ?? [], articles: merge([own?.articles ?? [], ...colours.map((c) => c.articles)]), colours };
  });
}
