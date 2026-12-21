-- 0313 Raynet (decision of Thomas, 21. 12. 2026): where we have already dealt. The application reads
-- companies, leads, business cases and completed activities from Raynet and matches them to the
-- IČO of the database. Nothing is written to Raynet. Stored is only what the match needs: the id
-- of the record, the IČO, state, owner, dates and counts; no names of companies, no contacts.

create table raynet_companies (
	raynet_id bigint primary key,
	ico char(8) not null,
	state text,
	role text,
	owner_name text,
	last_activity_at timestamptz,
	bc_open integer not null default 0,
	bc_won integer not null default 0,
	bc_lost integer not null default 0,
	-- The run that saw the record last; records of older runs are removed when a run finishes.
	run_id timestamptz not null
);
create index raynet_companies_ico_idx on raynet_companies (ico);
alter table raynet_companies enable row level security;

create table raynet_leads (
	raynet_id bigint primary key,
	ico char(8) not null,
	status text,
	phase text,
	owner_name text,
	contact_source text,
	lead_date date,
	converted_on date,
	last_activity_at timestamptz,
	run_id timestamptz not null
);
create index raynet_leads_ico_idx on raynet_leads (ico);
alter table raynet_leads enable row level security;

-- One row per IČO, rebuilt at the end of every run: what the list and the statistics filter by.
create table raynet_ico (
	ico char(8) primary key,
	as_company boolean not null default false,
	as_lead boolean not null default false,
	last_activity_at timestamptz,
	bc_open integer not null default 0,
	bc_won integer not null default 0,
	bc_lost integer not null default 0,
	-- A completed activity or a business case of any result.
	contacted boolean not null default false,
	synced_at timestamptz not null
);
create index raynet_ico_contacted_idx on raynet_ico (contacted);
alter table raynet_ico enable row level security;
