-- Phones that get a push when one of the account's agents waits for the user.
-- A token belongs to one coordination scope; signing in elsewhere moves it.
CREATE TABLE IF NOT EXISTS push_devices (
    token TEXT PRIMARY KEY,
    scope_key TEXT NOT NULL,
    platform TEXT NOT NULL CHECK (platform IN ('ios', 'android')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_push_devices_scope ON push_devices (scope_key);
