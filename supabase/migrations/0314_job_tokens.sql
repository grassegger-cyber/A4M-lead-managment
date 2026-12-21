-- 0314 Scheduled jobs: a job run from GitHub Actions (it holds the database password) writes here
-- the hash of a random token valid for a short while and then calls the api function with it.
-- The function lets such a call run only the methods listed in its code (handler.ts, JOB_METHODS).
-- No secret of an outside service leaves the function this way and nobody new gains access:
-- whoever can write this table already holds the database.
create table job_tokens (
	token_hash text primary key,
	expires_at timestamptz not null,
	created_at timestamptz not null default now()
);
alter table job_tokens enable row level security;
