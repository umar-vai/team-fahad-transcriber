-- AI connector (MCP): Claude, ChatGPT and other assistants sign in with OAuth and use the transcriber
-- as the person who allowed them. Every code and token is stored only as a SHA-256 hash.

-- Apps that registered themselves (dynamic client registration). They have no secret: PKCE protects them.
CREATE TABLE IF NOT EXISTS oauth_clients (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  redirect_uris TEXT NOT NULL,        -- JSON array
  created_at INTEGER NOT NULL,
  last_used_at INTEGER                -- NULL: nobody has allowed it yet
);

-- One-time codes, valid for a few minutes after "Allow".
CREATE TABLE IF NOT EXISTS oauth_codes (
  code_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  redirect_uri TEXT NOT NULL,
  challenge TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

-- One row per assistant a person connected. Deleting it disconnects the assistant at once.
CREATE TABLE IF NOT EXISTS oauth_grants (
  id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  client_name TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  refresh_hash TEXT NOT NULL UNIQUE,
  prev_refresh_hash TEXT,             -- still accepted for a short time, in case an answer got lost
  rotated_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS oauth_grants_user ON oauth_grants(user_id);
CREATE INDEX IF NOT EXISTS oauth_grants_prev ON oauth_grants(prev_refresh_hash);

CREATE TABLE IF NOT EXISTS oauth_access (
  token_hash TEXT PRIMARY KEY,
  grant_id TEXT NOT NULL REFERENCES oauth_grants(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS oauth_access_grant ON oauth_access(grant_id);

-- Jobs started by an assistant: the same request is not transcribed twice, and there is a daily limit.
CREATE TABLE IF NOT EXISTS mcp_jobs (
  id TEXT PRIMARY KEY,                -- id of the LinkJob or BatchRunner
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,                 -- file | folder
  request_key TEXT NOT NULL,          -- what was asked for (source and options)
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS mcp_jobs_user ON mcp_jobs(user_id, created_at DESC);
