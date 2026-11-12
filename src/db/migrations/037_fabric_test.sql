-- Fabric test cuts for a new article: a test lay of a fabric (width, GSM), how much fabric it used, how many pieces of each size came
-- out, and the efficiency (share of the fabric that went into pieces). It gives the average fabric per piece for a colour and cup.
CREATE TABLE IF NOT EXISTS fabric_test (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  style_id    uuid NOT NULL REFERENCES product_style(id),
  colour_code text NOT NULL,
  cup         text NOT NULL DEFAULT '',
  item_id     uuid NOT NULL REFERENCES item(id),
  width_cm    numeric(8,2) NOT NULL CHECK (width_cm > 0),
  gsm         numeric(8,2) NOT NULL CHECK (gsm > 0),
  used_qty    numeric(14,4) NOT NULL CHECK (used_qty > 0),
  used_unit   text NOT NULL,
  sizes       jsonb NOT NULL DEFAULT '{}',
  efficiency_pct numeric(5,2) NOT NULL CHECK (efficiency_pct > 0 AND efficiency_pct <= 100),
  pieces      int NOT NULL CHECK (pieces > 0),
  avg_gross   numeric(14,4) NOT NULL,
  avg_net     numeric(14,4) NOT NULL,
  unit        text NOT NULL,
  created_by  uuid NOT NULL REFERENCES app_user(id),
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS fabric_test_style ON fabric_test(style_id, colour_code, cup);
