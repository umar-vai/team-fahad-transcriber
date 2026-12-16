-- SmartComm: a spreadsheet chosen for the call center alone (else the team's own), and one tab per agent.

-- Spreadsheet link or id the "SmartComm calls" tab and the agent tabs go to. NULL = the team's spreadsheet.
ALTER TABLE smartcomm_accounts ADD COLUMN spreadsheet TEXT;

-- The tab of each agent ("Agent - Rahim") in the spreadsheet. agent_key is the agent's email, or "none".
CREATE TABLE IF NOT EXISTS smartcomm_agent_tabs (
  workspace_id TEXT NOT NULL,
  agent_key TEXT NOT NULL,
  spreadsheet_id TEXT NOT NULL,
  sheet_id INTEGER NOT NULL,
  title TEXT NOT NULL,
  PRIMARY KEY (workspace_id, agent_key, spreadsheet_id)
);

-- 1 once the call has its row in its agent's tab too.
ALTER TABLE smartcomm_calls ADD COLUMN agent_sheet_done INTEGER NOT NULL DEFAULT 0;
