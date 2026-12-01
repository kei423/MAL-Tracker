-- Keep the shared MAL gate coordinated across API replicas and workers.
ALTER TABLE mal_api_rate_limit
    ADD COLUMN IF NOT EXISTS chunk_requests INTEGER NOT NULL DEFAULT 0;

ALTER TABLE mal_api_rate_limit
    ADD CONSTRAINT mal_api_rate_limit_chunk_requests_nonnegative
    CHECK (chunk_requests >= 0);
