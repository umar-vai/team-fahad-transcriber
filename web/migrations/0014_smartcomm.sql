-- SmartComm call center: every night the team's recorded calls are listed from SmartComm's API, each recording is
-- downloaded only into memory, transcribed, read for business insights, and thrown away. Audio is never stored.

-- One SmartComm connection per team. The API key is never sent back to the browser.
CREATE TABLE IF NOT EXISTS smartcomm_accounts (
  workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  api_key TEXT NOT NULL,
  base_url TEXT NOT NULL DEFAULT 'https://apisukunlife.smartcomm.ai',
  -- The person who connected it: owner of the transcript rows (transcriptions.user_id must be a user).
  user_id TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  -- Shorter calls (hello, cut off) are listed but not transcribed.
  min_seconds INTEGER NOT NULL DEFAULT 30,
  language TEXT NOT NULL DEFAULT 'Bangla (Bangladesh)',
  -- The "SmartComm calls" tab of the team's spreadsheet, once made.
  sheet_json TEXT,
  last_list_at INTEGER,
  last_error TEXT,
  created_at INTEGER NOT NULL
);

-- Which Bangladesh days have been listed. pending = to list, done = listed, error = gave up after a few tries.
CREATE TABLE IF NOT EXISTS smartcomm_days (
  workspace_id TEXT NOT NULL,
  day TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending',
  calls INTEGER NOT NULL DEFAULT 0,
  tries INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  listed_at INTEGER,
  PRIMARY KEY (workspace_id, day)
);
CREATE INDEX IF NOT EXISTS smartcomm_days_state ON smartcomm_days(state, day);

-- One row per SmartComm call (their id is unique, so a repeated run never adds a call twice).
CREATE TABLE IF NOT EXISTS smartcomm_calls (
  workspace_id TEXT NOT NULL,
  id INTEGER NOT NULL,
  call_id TEXT,
  customer_mobile TEXT,
  agent_id INTEGER,
  agent_email TEXT,
  call_type TEXT,
  call_status TEXT,
  -- Bangladesh time as SmartComm sends it ("2026-12-07 10:21:49"), its day and the same moment in ms.
  called_at TEXT,
  day TEXT NOT NULL,
  called_ms INTEGER NOT NULL,
  duration INTEGER NOT NULL DEFAULT 0,
  audio_link TEXT,
  -- queued | running | done | failed | skipped
  state TEXT NOT NULL,
  tries INTEGER NOT NULL DEFAULT 0,
  next_try_at INTEGER NOT NULL DEFAULT 0,
  lease_until INTEGER,
  error TEXT,
  history_id TEXT,
  words INTEGER NOT NULL DEFAULT 0,

  -- Business insights read from the transcript. insight_state: NULL = waiting, done, error.
  insight_state TEXT,
  insight_tries INTEGER NOT NULL DEFAULT 0,
  summary TEXT,
  customer_name TEXT,
  customer_need TEXT,
  -- JSON array of service names the customer asked about.
  services_json TEXT,
  -- new_inquiry | booking | follow_up | reschedule_cancel | complaint | support | other
  purpose TEXT,
  -- booked | interested | follow_up | not_interested | info_only | complaint | other
  outcome TEXT,
  -- 0 to 100: how likely the customer is to buy or book.
  chance INTEGER,
  -- positive | neutral | negative
  sentiment TEXT,
  price_objection INTEGER NOT NULL DEFAULT 0,
  price_detail TEXT,
  -- JSON array of objection categories (price, location, timing, trust, family, not_needed, competitor, unclear_info, other).
  objections_json TEXT,
  -- Why the customer did not book (one category, or none), and in their words.
  lost_reason TEXT,
  lost_detail TEXT,
  callback INTEGER NOT NULL DEFAULT 0,
  callback_reason TEXT,
  -- high | medium | low
  callback_priority TEXT,
  callback_done INTEGER NOT NULL DEFAULT 0,
  callback_done_at INTEGER,
  callback_done_by TEXT,
  next_step TEXT,
  missed_opportunity TEXT,
  -- How the agent handled the call, 0 to 100.
  agent_greeting INTEGER,
  agent_understanding INTEGER,
  agent_knowledge INTEGER,
  agent_selling INTEGER,
  agent_politeness INTEGER,
  agent_closing INTEGER,
  agent_overall INTEGER,
  agent_strength TEXT,
  agent_improve TEXT,

  sheet_done INTEGER NOT NULL DEFAULT 0,
  listed_at INTEGER NOT NULL,
  done_at INTEGER,
  PRIMARY KEY (workspace_id, id)
);
CREATE INDEX IF NOT EXISTS smartcomm_calls_queue ON smartcomm_calls(state, next_try_at);
CREATE INDEX IF NOT EXISTS smartcomm_calls_insight ON smartcomm_calls(insight_state, state);
CREATE INDEX IF NOT EXISTS smartcomm_calls_day ON smartcomm_calls(workspace_id, called_ms);
CREATE INDEX IF NOT EXISTS smartcomm_calls_agent ON smartcomm_calls(workspace_id, agent_email, called_ms);
CREATE INDEX IF NOT EXISTS smartcomm_calls_callback ON smartcomm_calls(workspace_id, callback, callback_done, called_ms);
CREATE INDEX IF NOT EXISTS smartcomm_calls_customer ON smartcomm_calls(workspace_id, customer_mobile);
