-- Vendors are purchase vendors (is_vendor), sub-contracting vendors (is_subcontractor) or both; both flags already exist on partner.
-- The business owner may now add and change vendors and send them for checking (approval stays with finance and commercial).
-- For databases made before this change; new ones get the same from src/seed/rbac.ts.
INSERT INTO role_permission(role_key, permission)
  SELECT r.key, p.perm FROM role r CROSS JOIN (VALUES ('partner.create'), ('partner.edit'), ('partner.submit')) AS p(perm) WHERE r.key = 'OWN'
  ON CONFLICT (role_key, permission) DO NOTHING;
