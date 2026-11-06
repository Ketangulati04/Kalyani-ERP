-- Units of a material type. The BOM unit (default_unit) is the main unit: stock, BOMs and the plan count in it.
-- Purchase unit: what vendors sell in, with how many BOM units one purchase unit holds (1 KG of jersey = 3.5 M).
-- Alternate unit: another way to show a quantity, with how many alternate units one BOM unit is (1 M = 1.0936 YD).
-- Purchase pack: buy in whole packs of this many purchase units (labels in packs of 1000 PC).
ALTER TABLE material_type
  ADD COLUMN purchase_unit   text REFERENCES unit(code),
  ADD COLUMN purchase_factor numeric(18,6) CHECK (purchase_factor > 0),
  ADD COLUMN alt_unit        text REFERENCES unit(code),
  ADD COLUMN alt_factor      numeric(18,6) CHECK (alt_factor > 0),
  ADD COLUMN purchase_pack   numeric(18,4) CHECK (purchase_pack > 0),
  ADD CONSTRAINT material_type_purchase_pair CHECK ((purchase_unit IS NULL) = (purchase_factor IS NULL)),
  ADD CONSTRAINT material_type_alt_pair CHECK ((alt_unit IS NULL) = (alt_factor IS NULL));

-- the business owner may now add and change material types and units (for databases made before this change)
INSERT INTO role_permission(role_key, permission)
  SELECT r.key, p.perm FROM role r CROSS JOIN (VALUES ('mtype.manage'), ('unit.create')) AS p(perm) WHERE r.key = 'OWN'
  ON CONFLICT (role_key, permission) DO NOTHING;
