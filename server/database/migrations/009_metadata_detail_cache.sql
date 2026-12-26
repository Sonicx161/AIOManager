-- Migration 009: shared persistent SWR cache for aggregated detail and reviews bundles.
-- Functional creation path is ensureTable in server/database/setup.js.
-- cache_key examples: detail:movie:tt15239678, reviews:series:tt7441658.

CREATE TABLE IF NOT EXISTS metadata_detail_cache (
  cache_key TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  fetched_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  stale_until BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_metadata_detail_cache_stale ON metadata_detail_cache (stale_until);
CREATE INDEX IF NOT EXISTS idx_metadata_detail_cache_updated ON metadata_detail_cache (updated_at);
