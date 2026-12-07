-- Owner approval of masters. When anyone but the owner adds or changes a master (or gives the final approval in an existing
-- workflow: a material, a vendor, a rate, a BOM), the command is kept here as a request. Nothing changes until the owner approves;
-- the approval then carries the command out as the person who asked, so their rights and every existing check still apply.
CREATE TABLE master_change (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  number       bigserial UNIQUE,
  command      text NOT NULL,                  -- which change, e.g. 'item.approve', 'party.update'
  entity_type  text NOT NULL,
  entity_id    uuid,                           -- NULL for something new
  summary      text NOT NULL,
  args         jsonb NOT NULL,
  before       jsonb,                          -- the record as it was when asked
  status       text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','withdrawn')),
  requested_by uuid NOT NULL REFERENCES app_user(id),
  requested_at timestamptz NOT NULL DEFAULT now(),
  decided_by   uuid REFERENCES app_user(id),
  decided_at   timestamptz,
  reason       text,
  result       jsonb
);
CREATE INDEX master_change_pending ON master_change(status, requested_at);

-- one switch for the whole company; on unless the owner turns it off
CREATE TABLE governance_setting (id int PRIMARY KEY DEFAULT 1 CHECK (id = 1), owner_approval boolean NOT NULL DEFAULT true, updated_by uuid REFERENCES app_user(id), updated_at timestamptz NOT NULL DEFAULT now());
INSERT INTO governance_setting(id) VALUES (1) ON CONFLICT DO NOTHING;

INSERT INTO permission_def(key, area, label) VALUES ('master.approve', 'Master approvals', 'approve') ON CONFLICT (key) DO NOTHING;
INSERT INTO role_permission(role_key, permission) SELECT 'OWN', 'master.approve' WHERE EXISTS (SELECT 1 FROM role WHERE key='OWN') ON CONFLICT DO NOTHING;
