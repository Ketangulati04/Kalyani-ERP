-- Sampling: new product samples (garments being developed), with picture, costing and a decision.
-- Fabric and trim samples stay in vendor_parcel (purpose material_sample), shown together under Sampling.
CREATE TABLE product_sample (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  number       text NOT NULL UNIQUE,
  name         text NOT NULL,
  category_id  uuid REFERENCES product_category(id),
  brand_id     uuid REFERENCES brand(id),
  colours      text,
  sizes        text,
  source       text NOT NULL DEFAULT 'in_house' CHECK (source IN ('in_house','vendor')),
  partner_id   uuid REFERENCES partner(id),
  fabric       text,
  cost_price   numeric(14,2) CHECK (cost_price IS NULL OR cost_price >= 0),
  target_mrp   numeric(14,2) CHECK (target_mrp IS NULL OR target_mrp >= 0),
  remarks      text,
  photo_mime   text CHECK (photo_mime IN ('image/jpeg','image/png','image/webp')),
  photo_data   text,
  status       text NOT NULL DEFAULT 'development' CHECK (status IN ('development','review','approved','rejected','dropped')),
  decision     text,
  decided_by   uuid REFERENCES app_user(id), decided_at timestamptz,
  created_by   uuid NOT NULL REFERENCES app_user(id),
  created_at   timestamptz NOT NULL DEFAULT now(),
  version      int NOT NULL DEFAULT 1
);
CREATE INDEX product_sample_status ON product_sample(status, created_at DESC);

INSERT INTO permission_def(key, area, label) VALUES ('sample.view', 'Sampling', 'view'), ('sample.manage', 'Sampling', 'manage'), ('sample.approve', 'Sampling', 'approve') ON CONFLICT (key) DO NOTHING;
INSERT INTO role_permission(role_key, permission) SELECT r.key, p FROM role r, unnest(ARRAY['sample.view','sample.manage']) p WHERE r.key IN ('OWN','MD','ENG','BUY','QCM') ON CONFLICT DO NOTHING;
INSERT INTO role_permission(role_key, permission) SELECT r.key, 'sample.approve' FROM role r WHERE r.key IN ('OWN','MD') ON CONFLICT DO NOTHING;
