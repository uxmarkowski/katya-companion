CREATE TABLE katya_sessions (
  id TEXT PRIMARY KEY NOT NULL,
  payload TEXT,
  lease_token TEXT,
  lease_until INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
CREATE TABLE katya_rate_limits (
  bucket TEXT PRIMARY KEY NOT NULL,
  used INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL
);
