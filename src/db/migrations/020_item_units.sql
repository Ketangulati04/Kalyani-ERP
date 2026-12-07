-- A material can have its own conversions instead of its type's: how many BOM units in one purchase unit
-- (a heavier jersey gives fewer metres to the kilo), how many alternate units in one BOM unit, and its own purchase pack.
-- NULL means "as the type". purchase_factor_src says whether the figure was typed in or worked out from width and GSM.
ALTER TABLE item
  ADD COLUMN purchase_factor     numeric(18,6) CHECK (purchase_factor > 0),
  ADD COLUMN purchase_factor_src text CHECK (purchase_factor_src IN ('typed','auto')),
  ADD COLUMN alt_factor          numeric(18,6) CHECK (alt_factor > 0),
  ADD COLUMN purchase_pack       numeric(18,4) CHECK (purchase_pack > 0);
