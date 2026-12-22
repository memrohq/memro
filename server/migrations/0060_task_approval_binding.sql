-- A client-supplied session label is never proof of a human identity. Resolve
-- known legacy IDs, leaving opaque labels assigned (and therefore denied)
-- until an operator can identify the reviewer. Never make them unassigned.
UPDATE coordination_tasks t SET reviewer = u.id::text
FROM users u WHERE lower(t.reviewer) IN (u.id::text, 'human:' || u.id::text, 'user:' || u.id::text);
UPDATE coordination_tasks t SET reviewer = s.user_id::text
FROM sessions s WHERE lower(t.reviewer) IN (s.id::text, 'session:' || s.id::text)
  AND NOT EXISTS (SELECT 1 FROM users u WHERE u.id::text = t.reviewer);

ALTER TABLE coordination_task_attempts
    ADD COLUMN worker_principal TEXT,
    ADD COLUMN approved_commit TEXT;

-- Old attempts did not record the claiming credential. Hosted workers are
-- identifiable by their signed workspace ID. Other historical sessions can
-- only be continued with the original credential when its ID was recorded.
UPDATE coordination_task_attempts SET worker_principal = CASE
    WHEN kind = 'hosted_workspace' AND machine LIKE 'workspace:%' THEN machine
    WHEN session LIKE 'key:%' OR session LIKE 'sig:%' THEN session
END;
UPDATE coordination_task_attempts SET status = 'expired'
WHERE status = 'current' AND worker_principal IS NULL;

-- A token issued before the upgrade must not become usable again if the
-- same attempt is recovered and subsequently approved for different work.
UPDATE coordination_task_export_tokens SET used_at = NOW()
WHERE used_at IS NULL AND expires_at > NOW();

-- Never infer a human's approval of a commit from the current result.
-- Unidentifiable active workers and in-flight landings need explicit recovery.
-- Preserve automatic approvals only when the recorded verification agrees.
UPDATE coordination_task_attempts a SET approved_commit = t.result->>'commit'
FROM coordination_tasks t
WHERE t.current_attempt_id = a.id AND t.id = a.task_id AND t.review = 'none'
  AND t.state = 'approved' AND a.worker_principal IS NOT NULL AND a.status = 'completed'
  AND t.result->>'commit' <> ''
  AND t.result->>'commit' = t.result #>> '{verification,commit}';
UPDATE coordination_tasks t SET approved_by = 'system'
FROM coordination_task_attempts a WHERE a.id = t.current_attempt_id AND a.approved_commit IS NOT NULL;

WITH pending AS (
    SELECT t.id, t.state AS old_state,
        CASE WHEN t.state = 'approved' AND t.review <> 'none' AND a.worker_principal IS NOT NULL
             THEN 'review_required' ELSE 'needs_attention' END AS new_state
    FROM coordination_tasks t LEFT JOIN coordination_task_attempts a
      ON a.id = t.current_attempt_id AND a.task_id = t.id
    WHERE t.state = 'landing' OR (t.state = 'approved' AND a.approved_commit IS NULL)
       OR (t.state IN ('claimed','running','waiting_for_input','review_required','changes_requested')
           AND a.worker_principal IS NULL)
), changed AS (
    UPDATE coordination_tasks t SET state = p.new_state, approved_by = NULL, updated_at = NOW()
    FROM pending p WHERE t.id = p.id
    RETURNING t.id, t.scope_key, t.current_attempt_id, p.old_state, t.state
)
INSERT INTO coordination_task_events (id, task_id, scope_key, who, event_type, attempt_id, from_state, to_state, note)
SELECT 'evt_' || replace(gen_random_uuid()::text, '-', ''), id, scope_key, 'system',
       'state_changed', current_attempt_id, old_state, state,
       'Legacy worker or approval could not be verified. Check the worker and main before retrying or reviewing.'
FROM changed;
