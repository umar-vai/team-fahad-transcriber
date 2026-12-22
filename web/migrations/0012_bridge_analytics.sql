-- Analytics for Bridge PCs: how much each PC sends (files, audio or video, minutes) and how well the
-- representative on it speaks (fluency, proficiency and professionalism scores read from the transcript).

ALTER TABLE bridge_files ADD COLUMN duration REAL;
-- audio | video, from the file extension.
ALTER TABLE bridge_files ADD COLUMN media_kind TEXT;
-- folder = found in the watched folder; recorder = made with the Bridge mic recorder.
ALTER TABLE bridge_files ADD COLUMN source TEXT;
-- Scores from 0 to 100. NULL until scored.
ALTER TABLE bridge_files ADD COLUMN score_fluency INTEGER;
ALTER TABLE bridge_files ADD COLUMN score_proficiency INTEGER;
ALTER TABLE bridge_files ADD COLUMN score_professional INTEGER;
ALTER TABLE bridge_files ADD COLUMN score_overall INTEGER;
ALTER TABLE bridge_files ADD COLUMN score_note TEXT;
-- NULL = waiting to be scored, done, skip (too short, failed file or too old), error (gave up after a few tries).
ALTER TABLE bridge_files ADD COLUMN score_state TEXT;
ALTER TABLE bridge_files ADD COLUMN score_tries INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS bridge_files_created ON bridge_files(device_id, created_at);
CREATE INDEX IF NOT EXISTS bridge_files_score ON bridge_files(score_state, created_at);

-- Fill in what is already known for earlier files.
UPDATE bridge_files SET duration = (SELECT t.duration FROM transcriptions t WHERE t.id = bridge_files.history_id)
  WHERE history_id IS NOT NULL;
UPDATE bridge_files SET source = 'folder';
UPDATE bridge_files SET media_kind = CASE
  WHEN LOWER(name) LIKE '%.mp4' OR LOWER(name) LIKE '%.m4v' OR LOWER(name) LIKE '%.mkv' OR LOWER(name) LIKE '%.webm'
    OR LOWER(name) LIKE '%.mov' OR LOWER(name) LIKE '%.avi' OR LOWER(name) LIKE '%.3gp' THEN 'video'
  ELSE 'audio' END;
-- Failed files are never scored. Files older than 31 days are not scored afterwards (keeps the Gemini cost small).
UPDATE bridge_files SET score_state = 'skip'
  WHERE status != 'done' OR created_at < (CAST(strftime('%s', 'now') AS INTEGER) - 31 * 86400) * 1000;
