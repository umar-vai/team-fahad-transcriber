-- Customers never write into the original team's Notion and spreadsheet, so the Team plan does not promise it.
UPDATE plans SET features = REPLACE(features, 'Results in Google Sheets and Notion', 'Results in your team''s own Google Sheet') WHERE id = 'team';

-- Switches an admin sets on the website (key, value).
CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_by TEXT,
  updated_at INTEGER NOT NULL
);

-- Minutes of transcripts a person deleted from their own History, per month ("2026-12", Bangladesh time).
-- Without it, deleting a transcript gave its minutes back.
CREATE TABLE IF NOT EXISTS usage_removed (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  month TEXT NOT NULL,
  seconds REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, month)
);

-- "I want this plan": sent from My plan, answered by an admin on the Pricing page.
CREATE TABLE IF NOT EXISTS plan_requests (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  plan_id TEXT NOT NULL,
  -- month | year
  period TEXT NOT NULL DEFAULT 'month',
  phone TEXT,
  message TEXT,
  -- open | approved | declined | cancelled
  status TEXT NOT NULL DEFAULT 'open',
  created_at INTEGER NOT NULL,
  decided_at INTEGER,
  decided_by TEXT
);
CREATE INDEX IF NOT EXISTS plan_requests_status ON plan_requests(status, created_at DESC);
-- One open request per person: asking again changes it.
CREATE UNIQUE INDEX IF NOT EXISTS plan_requests_open ON plan_requests(user_id) WHERE status = 'open';
