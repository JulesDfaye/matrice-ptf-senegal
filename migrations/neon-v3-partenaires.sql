-- V3 : rôle partenaire et lien compte <-> fiche partenaire (migration additive, à exécuter après neon-schema.sql)
BEGIN;
ALTER TABLE user_roles DROP CONSTRAINT IF EXISTS user_roles_role_check;
ALTER TABLE user_roles ADD CONSTRAINT user_roles_role_check CHECK (role IN ('admin','utilisateur','partenaire'));
ALTER TABLE users ADD COLUMN IF NOT EXISTS partner_id TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS partner_name TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_partner_id ON users (partner_id) WHERE partner_id IS NOT NULL;
COMMIT;
