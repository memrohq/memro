-- Per agent, per day: how often each route answered with each status, and from
-- which client. Answers "what did this account do?" after container logs are
-- gone (they restart with every deploy). Counts only: no bodies, queries or
-- IPs. Rows older than 90 days are pruned hourly.
CREATE TABLE IF NOT EXISTS request_log (
    day      DATE        NOT NULL,
    agent_id TEXT        NOT NULL REFERENCES agent_identities(id) ON DELETE CASCADE,
    route    TEXT        NOT NULL, -- "POST /memories", the matched pattern
    status   SMALLINT    NOT NULL,
    client   TEXT        NOT NULL, -- how it authenticated and what sent it, e.g. "api_key · python-httpx"
    count    BIGINT      NOT NULL,
    last_at  TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (agent_id, day, route, status, client)
);
CREATE INDEX IF NOT EXISTS idx_request_log_day ON request_log (day);
