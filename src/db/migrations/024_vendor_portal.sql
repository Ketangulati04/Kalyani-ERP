-- Vendor app: people at a vendor sign in and see only their own company's orders, prices, parcels and messages.
CREATE TABLE vendor_user (
  user_id    uuid PRIMARY KEY REFERENCES app_user(id),
  partner_id uuid NOT NULL REFERENCES partner(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX vendor_user_partner ON vendor_user(partner_id);

-- the date the vendor promises to deliver each line
ALTER TABLE po_line ADD COLUMN promised_date date;

-- what the vendor said about an order: accepted it, gave or changed delivery dates, a progress note, dispatched
CREATE TABLE po_vendor_update (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  po_id      uuid NOT NULL REFERENCES purchase_order(id),
  partner_id uuid NOT NULL REFERENCES partner(id),
  kind       text NOT NULL CHECK (kind IN ('accepted','dates','update','dispatched')),
  note       text,
  dates      jsonb NOT NULL DEFAULT '[]',                 -- [{line: 1, from: '2026-11-10', to: '2026-11-14'}]
  by_user    uuid REFERENCES app_user(id),
  at         timestamptz NOT NULL DEFAULT now(),
  seen_by    uuid REFERENCES app_user(id),
  seen_at    timestamptz
);
CREATE INDEX po_vendor_update_po ON po_vendor_update(po_id, at DESC);

-- parcels the vendor sends: lab dips and production samples for approval, samples of new materials
CREATE TABLE vendor_parcel (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  number      text NOT NULL UNIQUE,
  partner_id  uuid NOT NULL REFERENCES partner(id),
  purpose     text NOT NULL CHECK (purpose IN ('lab_dip','production_sample','material_sample','other')),
  courier     text NOT NULL,
  tracking_no text,
  sent_on     date NOT NULL,
  description text NOT NULL,
  po_id       uuid REFERENCES purchase_order(id),
  item_id     uuid REFERENCES item(id),
  colour      text,
  photo_mime  text CHECK (photo_mime IN ('image/jpeg','image/png','image/webp')),
  photo_data  text,
  status      text NOT NULL DEFAULT 'sent' CHECK (status IN ('sent','received','approved','rejected','resubmit')),
  response    text,
  sent_by     uuid REFERENCES app_user(id),
  received_by uuid REFERENCES app_user(id), received_at timestamptz,
  decided_by  uuid REFERENCES app_user(id), decided_at timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX vendor_parcel_partner ON vendor_parcel(partner_id, created_at DESC);

-- one conversation per vendor: the vendor, the company's people, and the assistant answering simple questions
CREATE TABLE vendor_message (
  id          bigserial PRIMARY KEY,
  partner_id  uuid NOT NULL REFERENCES partner(id),
  side        text NOT NULL CHECK (side IN ('vendor','company','bot')),
  author_id   uuid REFERENCES app_user(id),
  body        text NOT NULL DEFAULT '',
  image_mime  text CHECK (image_mime IN ('image/jpeg','image/png','image/webp')),
  image_data  text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  read_by_company boolean NOT NULL DEFAULT false,
  read_by_vendor  boolean NOT NULL DEFAULT false,
  CHECK (body <> '' OR image_data IS NOT NULL)
);
CREATE INDEX vendor_message_partner ON vendor_message(partner_id, id);

-- roles: VEN (a vendor's user) and who answers vendors on the company side (for databases made before this change)
INSERT INTO role(key, description) VALUES ('VEN', 'Vendor user: own company''s orders, prices, parcels and messages only') ON CONFLICT (key) DO NOTHING;
INSERT INTO permission_def(key, area, label) VALUES ('vendor.portal', 'Vendor app', 'portal'), ('vendor.inbox', 'Vendor app', 'inbox') ON CONFLICT (key) DO NOTHING;
INSERT INTO role_permission(role_key, permission) SELECT 'VEN', 'vendor.portal' WHERE EXISTS (SELECT 1 FROM role WHERE key='VEN') ON CONFLICT DO NOTHING;
INSERT INTO role_permission(role_key, permission) SELECT r.key, 'vendor.inbox' FROM role r WHERE r.key IN ('BUY','QCM','OWN','MD') ON CONFLICT DO NOTHING;
