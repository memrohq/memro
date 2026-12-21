-- Connecting a tool can make a team key (ADR 0045): the team chosen when the
-- device code is approved. Nullable, so this is safe to apply live.
ALTER TABLE device_codes ADD COLUMN IF NOT EXISTS team_id UUID REFERENCES tenants(id) ON DELETE SET NULL;
