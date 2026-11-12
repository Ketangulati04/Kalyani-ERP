-- Article lifecycle: an article is Active or Inactive; a colour can be closed (with a colour that replaces it), and production can be
-- stopped for the whole article or one colour, from a chosen stage onwards.
ALTER TABLE product_style
  ADD COLUMN IF NOT EXISTS stop_stage  text CHECK (stop_stage IN ('PLANNING','CUTTING','STITCHING','PACKING')),
  ADD COLUMN IF NOT EXISTS stop_reason text,
  ADD COLUMN IF NOT EXISTS stopped_at  date;
ALTER TABLE sku
  ADD COLUMN IF NOT EXISTS stop_stage  text CHECK (stop_stage IN ('PLANNING','CUTTING','STITCHING','PACKING')),
  ADD COLUMN IF NOT EXISTS stop_reason text,
  ADD COLUMN IF NOT EXISTS stopped_at  date,
  ADD COLUMN IF NOT EXISTS closed_at   date,
  ADD COLUMN IF NOT EXISTS replaced_by text;
-- the old "close" status (sell what is left, make nothing new) is now an active article with production stopped from planning
UPDATE product_style SET stop_stage='PLANNING', stop_reason='Discontinued: sell the remaining stock', stopped_at=CURRENT_DATE, status='active' WHERE status='close';
