-- V3 : rôles, comptes partenaires et isolation stricte des données
BEGIN;

ALTER TABLE user_roles DROP CONSTRAINT IF EXISTS user_roles_role_check;
ALTER TABLE user_roles ADD CONSTRAINT user_roles_role_check
CHECK (role IN ('admin','utilisateur','partenaire'));

ALTER TABLE users ADD COLUMN IF NOT EXISTS partner_id TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS must_change_password BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS last_login_at TIMESTAMP;
ALTER TABLE users ADD COLUMN IF NOT EXISTS last_password_change_at TIMESTAMP;

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_active_partner
ON users (partner_id)
WHERE partner_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS partner_password_resets (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  temporary_password_hash TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  used_at TIMESTAMP,
  expires_at TIMESTAMP NOT NULL
);

CREATE TABLE IF NOT EXISTS activity_partners (
  activity_id TEXT NOT NULL,
  partner_id TEXT NOT NULL,
  role_in_activity TEXT,
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  PRIMARY KEY (activity_id, partner_id)
);
CREATE INDEX IF NOT EXISTS idx_activity_partners_partner ON activity_partners(partner_id);

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['activities','financings','contributions','deliverables','indicators']
  LOOP
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name=t) THEN
      EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS partner_id TEXT', t);
      EXECUTE format('CREATE INDEX IF NOT EXISTS idx_%s_partner ON %I(partner_id)', t, t);
    END IF;
  END LOOP;
END $$;

COMMIT;
