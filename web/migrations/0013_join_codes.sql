-- Join codes for Bridge PCs. A manager makes a code (and a link with it) on the Auto page; a PC that types the code
-- in the desktop app, or opens the link, joins that team as a new computer.

-- The team's reusable join code: many PCs can use it until a manager makes a new one or turns it off.
-- Kept readable (not hashed) so managers can copy it again; it only lets a PC join, never read anything.
ALTER TABLE workspaces ADD COLUMN join_code TEXT;
-- The manager who made the code: transcripts of PCs that join with it belong to them (like the team PIN).
ALTER TABLE workspaces ADD COLUMN join_user_id TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS workspaces_join_code ON workspaces(join_code) WHERE join_code IS NOT NULL;

-- One-time join codes: each works for one PC, for 24 hours. Only a hash is stored.
CREATE TABLE IF NOT EXISTS bridge_invites (
  code_hash TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS bridge_invites_workspace ON bridge_invites(workspace_id);
