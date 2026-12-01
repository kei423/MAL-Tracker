-- Independent of user sync transactions so global cooldowns survive rollback.
CREATE TABLE IF NOT EXISTS mal_api_rate_limit (
    id SMALLINT PRIMARY KEY CHECK (id = 1),
    next_allowed_at TIMESTAMPTZ NOT NULL DEFAULT 'epoch',
    cooldown_until TIMESTAMPTZ NOT NULL DEFAULT 'epoch',
    chunk_requests INTEGER NOT NULL DEFAULT 0 CHECK (chunk_requests >= 0)
);
INSERT INTO mal_api_rate_limit (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
