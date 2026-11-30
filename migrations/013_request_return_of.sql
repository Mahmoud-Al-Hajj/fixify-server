-- 013: a return visit links to the completed job it returns to (same
-- customer, provider and category, booked within 24 hours of its completion;
-- the match is checked by the server). Old rows stay NULL. No cascade: the
-- link is permanent, and requests are never deleted. Not re-runnable (ADD
-- COLUMN). Apply before deploying the code that reads it, or every request
-- read fails.
-- To undo: ALTER TABLE requests DROP FOREIGN KEY fk_req_return_of,
--   DROP INDEX idx_req_return_of, DROP COLUMN return_of_request_id;

ALTER TABLE requests
  ADD COLUMN return_of_request_id CHAR(36) CHARACTER SET ascii NULL
    AFTER intake_session_id,
  ADD KEY idx_req_return_of (return_of_request_id),
  ADD CONSTRAINT fk_req_return_of FOREIGN KEY (return_of_request_id)
    REFERENCES requests(id);
