-- 014: one voice note per customer intake message: the file's path under
-- uploads/ (server-generated) and its length in whole seconds, measured by
-- the server. Old rows stay NULL. Not re-runnable (ADD COLUMN). Apply before
-- deploying the code that reads it, or every intake message read fails.
-- To undo: ALTER TABLE intake_messages DROP CONSTRAINT chk_im_audio,
--   DROP COLUMN audio_seconds, DROP COLUMN audio_path;

ALTER TABLE intake_messages
  ADD COLUMN audio_path    VARCHAR(500) NULL AFTER body,
  ADD COLUMN audio_seconds TINYINT UNSIGNED NULL AFTER audio_path,
  ADD CONSTRAINT chk_im_audio CHECK (
    (audio_path IS NULL) = (audio_seconds IS NULL) AND
    (audio_seconds IS NULL OR audio_seconds BETWEEN 1 AND 60) AND
    (audio_path IS NULL OR sender = 'customer'));
