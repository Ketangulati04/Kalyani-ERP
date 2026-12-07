-- Every pack (the final box made in the BOM screen) gets its own EAN-13 barcode, made when the pack is created.
ALTER TABLE sku_pack ADD COLUMN IF NOT EXISTS ean text UNIQUE CHECK (ean IS NULL OR ean ~ '^\d{13}$');
