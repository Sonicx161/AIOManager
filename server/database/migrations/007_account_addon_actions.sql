-- Migration 007: per-account addon action identity; the functional creation path is ensureTable in server/database/setup.js.
-- url_key is a keyed hash of the client-normalized key; install_transport_url is encrypted at rest.

CREATE TABLE IF NOT EXISTS account_addon_actions (
  sync_user TEXT NOT NULL,
  account_id TEXT NOT NULL,
  url_key TEXT NOT NULL,
  install_transport_url TEXT NOT NULL DEFAULT '',
  last_install_at BIGINT,
  last_delete_at BIGINT,
  install_seq INTEGER NOT NULL DEFAULT 0,
  delete_seq INTEGER NOT NULL DEFAULT 0,
  delete_token TEXT,
  PRIMARY KEY (sync_user, account_id, url_key)
);

-- Canonical actions read by (sync_user, url_key) across all of the owner's accounts; the PK
-- order cannot seek url_key, so this covering index serves that read on both engines.
CREATE INDEX IF NOT EXISTS idx_addon_actions_sync_url_account ON account_addon_actions (sync_user, url_key, account_id, install_seq, delete_seq, delete_token, last_install_at, last_delete_at);
