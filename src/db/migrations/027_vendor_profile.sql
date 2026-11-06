-- Vendor profile: what a vendor supplies (raw material, finished goods, sub-contracting, stitching), a discount for paying early, and shipping terms.
ALTER TABLE partner ADD COLUMN IF NOT EXISTS supplies text[] NOT NULL DEFAULT '{}';
ALTER TABLE partner ADD COLUMN IF NOT EXISTS early_pay_discount numeric(5,2) CHECK (early_pay_discount IS NULL OR (early_pay_discount >= 0 AND early_pay_discount <= 25));
ALTER TABLE partner ADD COLUMN IF NOT EXISTS early_pay_days int CHECK (early_pay_days IS NULL OR (early_pay_days >= 0 AND early_pay_days <= 365));
ALTER TABLE partner ADD COLUMN IF NOT EXISTS shipping_terms text CHECK (shipping_terms IS NULL OR shipping_terms IN ('included','extra'));
UPDATE partner SET supplies = ARRAY_REMOVE(ARRAY[CASE WHEN is_vendor THEN 'raw' END, CASE WHEN is_subcontractor THEN 'sub' END], NULL) WHERE supplies = '{}' AND (is_vendor OR is_subcontractor);
