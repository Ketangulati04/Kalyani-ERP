-- Warehouse master: a warehouse holds rows, a row holds racks, a rack holds shelves. Each is a location, so stock can sit on a shelf.
ALTER TABLE location ADD COLUMN IF NOT EXISTS parent_id uuid REFERENCES location(id);
ALTER TABLE location ADD COLUMN IF NOT EXISTS level text CHECK (level IN ('WAREHOUSE','ROW','RACK','SHELF'));
ALTER TABLE location ADD COLUMN IF NOT EXISTS address text;
ALTER TABLE location ADD COLUMN IF NOT EXISTS note text;
ALTER TABLE location ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive'));
ALTER TABLE location ADD COLUMN IF NOT EXISTS version int NOT NULL DEFAULT 1;
UPDATE location SET level='WAREHOUSE' WHERE kind='STORE' AND level IS NULL;
INSERT INTO permission_def(key, area, label) VALUES ('location.configure', 'Locations', 'configure') ON CONFLICT (key) DO NOTHING;
INSERT INTO role_permission(role_key, permission) SELECT r.key, 'location.configure' FROM role r WHERE r.key IN ('OWN','MD','INV') ON CONFLICT DO NOTHING;
