-- Combo packs: made colour by colour, sold as a combo. A combo is an article whose parent is the article it is made from;
-- its contents say how many pieces of each of the parent's colours go in (for example 1 black + 1 white + 1 navy).
-- It has one combo SKU per size (and cup) of its own, each with its own barcodes. Making combos takes the colour SKUs of that
-- size out of stock and puts the combo into stock.
ALTER TABLE product_style ADD COLUMN combo_of uuid REFERENCES product_style(id);
CREATE INDEX product_style_combo_of ON product_style(combo_of) WHERE combo_of IS NOT NULL;

CREATE TABLE combo_line (
  style_id    uuid NOT NULL REFERENCES product_style(id),   -- the combo article
  colour_code text NOT NULL,                                -- one of the parent's colours
  qty         int  NOT NULL CHECK (qty BETWEEN 1 AND 50),   -- pieces of that colour in one combo
  PRIMARY KEY (style_id, colour_code)
);

-- every time combos are packed: which combo SKU, how many, and the new lot of combos it made
CREATE TABLE combo_run (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id     uuid NOT NULL REFERENCES site(id),
  number      text NOT NULL UNIQUE,
  sku_id      uuid NOT NULL REFERENCES sku(id),
  qty         int  NOT NULL CHECK (qty > 0),
  lot_id      uuid NOT NULL REFERENCES lot(id),
  location_id uuid NOT NULL REFERENCES location(id),
  movement_id uuid NOT NULL,
  made_by     uuid REFERENCES app_user(id),
  made_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX combo_run_sku ON combo_run(sku_id, made_at DESC);

-- who packs combos (for databases made before this change; new ones get it from src/seed/rbac.ts)
INSERT INTO permission_def(key, area, label) VALUES ('combo.make', 'Combo packs', 'make') ON CONFLICT (key) DO NOTHING;
INSERT INTO role_permission(role_key, permission) SELECT r.key, 'combo.make' FROM role r WHERE r.key IN ('STO', 'INV', 'OWN') ON CONFLICT (role_key, permission) DO NOTHING;
