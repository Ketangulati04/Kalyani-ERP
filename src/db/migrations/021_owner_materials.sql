-- The business owner may add and change materials and send them for approval. Approval stays with the engineer,
-- and nobody approves a material they added. For databases made before this change; new ones get it from src/seed/rbac.ts.
INSERT INTO role_permission(role_key, permission)
  SELECT r.key, p.perm FROM role r CROSS JOIN (VALUES ('item.create'), ('item.edit'), ('item.submit')) AS p(perm) WHERE r.key = 'OWN'
  ON CONFLICT (role_key, permission) DO NOTHING;
