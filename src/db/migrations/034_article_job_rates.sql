-- Sub-contracting rates per article: stitching and cutting are paid per piece of an article, dyeing per kilo or metre of a material.
-- A rate is for a material (item) or for an article (style), never both. A proposed rate can be rejected.
ALTER TABLE rate ALTER COLUMN item_id DROP NOT NULL;
ALTER TABLE rate ADD COLUMN IF NOT EXISTS style_id uuid REFERENCES product_style(id);
ALTER TABLE rate ADD COLUMN IF NOT EXISTS reject_reason text;
ALTER TABLE rate ADD CONSTRAINT rate_item_or_article CHECK ((item_id IS NOT NULL) <> (style_id IS NOT NULL));
ALTER TABLE rate ADD CONSTRAINT rate_article_is_job CHECK (style_id IS NULL OR kind = 'job');
ALTER TABLE rate DROP CONSTRAINT IF EXISTS rate_status_check;
ALTER TABLE rate ADD CONSTRAINT rate_status_check CHECK (status IN ('proposed','approved','superseded','rejected'));
CREATE INDEX IF NOT EXISTS rate_style ON rate(style_id) WHERE style_id IS NOT NULL;
