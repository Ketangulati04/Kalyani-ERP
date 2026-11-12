-- Costing sheet of an article: expenses on top of the BOM's material cost, and the margins down the sales chain.
-- Each entry is a percentage or an amount per piece: {"name": "Stitching labour", "kind": "amount" | "pct", "value": 18}
CREATE TABLE article_costing (
  style_id     uuid PRIMARY KEY REFERENCES product_style(id),
  direct       jsonb NOT NULL DEFAULT '[]',
  indirect     jsonb NOT NULL DEFAULT '[]',
  distributor  jsonb NOT NULL DEFAULT '{"kind":"pct","value":0}',
  retailer     jsonb NOT NULL DEFAULT '{"kind":"pct","value":0}',
  notes        text,
  updated_by   uuid REFERENCES app_user(id),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  version      int NOT NULL DEFAULT 1
);
INSERT INTO permission_def(key, area, label) VALUES ('costing.view', 'Costing', 'view'), ('costing.manage', 'Costing', 'manage') ON CONFLICT (key) DO NOTHING;
INSERT INTO role_permission(role_key, permission) SELECT r.key, p FROM role r, unnest(ARRAY['costing.view','costing.manage']) p WHERE r.key IN ('OWN','MD') ON CONFLICT DO NOTHING;
INSERT INTO role_permission(role_key, permission) SELECT r.key, 'costing.view' FROM role r WHERE r.key IN ('ENG','COM','FC','PLN') ON CONFLICT DO NOTHING;
-- the price picked for a material (a rate id; key = item id, or "job:" + input item id for a job-work charge) and waste % changed for costing
ALTER TABLE article_costing ADD COLUMN IF NOT EXISTS choices jsonb NOT NULL DEFAULT '{}';
ALTER TABLE article_costing ADD COLUMN IF NOT EXISTS waste jsonb NOT NULL DEFAULT '{}';
