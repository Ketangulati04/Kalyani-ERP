-- Vendor rates: purchase rates (a vendor's price for a material) and job-work rates (a sub-contracting vendor's price for a
-- process such as dyeing or compacting, done on a material). A rate on a base material covers all its colours; a colour can
-- have its own rate, which wins. Each rate can carry the vendor's quotation (an image or PDF) and a quotation reference.
ALTER TABLE rate
  ADD COLUMN kind      text NOT NULL DEFAULT 'purchase' CHECK (kind IN ('purchase','job')),
  ADD COLUMN process   text,
  ADD COLUMN quote_ref text,
  ADD COLUMN note      text,
  ADD COLUMN proposed_at timestamptz NOT NULL DEFAULT now(),
  ADD CONSTRAINT rate_job_has_process CHECK ((kind = 'job') = (process IS NOT NULL));
CREATE INDEX rate_lookup ON rate(partner_id, item_id, kind, status);

CREATE TABLE rate_document (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  rate_id     uuid NOT NULL REFERENCES rate(id),
  file_name   text NOT NULL,
  mime        text NOT NULL CHECK (mime IN ('image/jpeg','image/png','image/webp','application/pdf')),
  size_bytes  int  NOT NULL CHECK (size_bytes BETWEEN 1 AND 3145728),
  data        text NOT NULL,                          -- base64
  uploaded_by uuid REFERENCES app_user(id),
  uploaded_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX rate_document_rate ON rate_document(rate_id);

-- the business owner may propose rates (approval stays with commercial); for databases made before this change
INSERT INTO role_permission(role_key, permission) SELECT r.key, 'rate.propose' FROM role r WHERE r.key = 'OWN' ON CONFLICT (role_key, permission) DO NOTHING;
