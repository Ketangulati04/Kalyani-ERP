-- The material master now holds what used to sit on its type: the purchase unit, the vendor's technical name and the default warehouse.
ALTER TABLE item ADD COLUMN IF NOT EXISTS purchase_unit text REFERENCES unit(code);
ALTER TABLE item ADD COLUMN IF NOT EXISTS vendor_name text;
ALTER TABLE item ADD COLUMN IF NOT EXISTS default_location_id uuid REFERENCES location(id);
