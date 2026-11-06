-- Warehouses (location, department, store name, address) and, under stock management, their rows, racks and shelves,
-- and which article sits on which shelf in what quantity. Each place is a location, so stock can be put on a shelf.
ALTER TABLE location ADD COLUMN IF NOT EXISTS parent_id uuid REFERENCES location(id);
ALTER TABLE location ADD COLUMN IF NOT EXISTS level text CHECK (level IN ('WAREHOUSE','ROW','RACK','SHELF'));
ALTER TABLE location ADD COLUMN IF NOT EXISTS place text;        -- the warehouse's location: town, area or plant
ALTER TABLE location ADD COLUMN IF NOT EXISTS department text;
ALTER TABLE location ADD COLUMN IF NOT EXISTS address text;
ALTER TABLE location ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive'));
ALTER TABLE location ADD COLUMN IF NOT EXISTS version int NOT NULL DEFAULT 1;
UPDATE location SET level='WAREHOUSE' WHERE kind='STORE' AND level IS NULL;

CREATE TABLE shelf_allotment (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  location_id uuid NOT NULL REFERENCES location(id),
  item_id     uuid NOT NULL REFERENCES item(id),
  qty         numeric(18,4) NOT NULL CHECK (qty > 0),
  note        text,
  updated_by  uuid NOT NULL REFERENCES app_user(id),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (location_id, item_id)
);
CREATE INDEX shelf_allotment_item ON shelf_allotment(item_id);

INSERT INTO permission_def(key, area, label) VALUES ('location.configure', 'Locations', 'configure'), ('storage.allot', 'Stock management', 'allot') ON CONFLICT (key) DO NOTHING;
INSERT INTO role_permission(role_key, permission) SELECT r.key, 'location.configure' FROM role r WHERE r.key IN ('OWN','MD','INV') ON CONFLICT DO NOTHING;
INSERT INTO role_permission(role_key, permission) SELECT r.key, 'storage.allot' FROM role r WHERE r.key IN ('OWN','MD','INV','STO') ON CONFLICT DO NOTHING;

-- fabric kept in KG and shown in metres (or the other way) may leave the factor blank: each roll's measured width and GSM decide it
ALTER TABLE material_type DROP CONSTRAINT IF EXISTS material_type_alt_pair;
ALTER TABLE material_type ADD CONSTRAINT material_type_alt_pair CHECK ((alt_unit IS NULL AND alt_factor IS NULL) OR (alt_unit IS NOT NULL AND (alt_factor IS NOT NULL OR (default_unit, alt_unit) IN (('KG','M'),('M','KG')))));

-- MSL, reorder level and reorder quantity for a whole material type (all its materials and colours added up)
ALTER TABLE material_type ADD COLUMN IF NOT EXISTS min_stock numeric(18,4);
ALTER TABLE material_type ADD COLUMN IF NOT EXISTS reorder_level numeric(18,4);
ALTER TABLE material_type ADD COLUMN IF NOT EXISTS reorder_qty numeric(18,4);
