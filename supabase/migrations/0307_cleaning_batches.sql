-- 0307 Batches sent to the robot for cleaning (decision of Thomas, 30. 11. 2026): which IČO went
-- out in which batch, what the robot answered for each, and the files returned for the batch.

alter table cohorts add column sent_on date;
alter table cohorts add column result_on date;

-- One row per IČO of a batch. robot_outcome stays empty until the robot answers.
create table cohort_members (
	cohort_id integer not null references cohorts (id) on delete cascade,
	ico char(8) not null references companies (ico),
	added_at timestamptz not null default now(),
	robot_outcome text check (robot_outcome in ('owned', 'other_owner', 'missing_in_siebel')),
	result_at timestamptz,
	primary key (cohort_id, ico)
);
create index cohort_members_ico_idx on cohort_members (ico);
alter table cohort_members enable row level security;

-- What an import is for: the master database, a new batch for cleaning, or the answer of the
-- robot to an existing batch.
alter table imports add column purpose text not null default 'database'
	check (purpose in ('database', 'cleaning', 'robot_result'));
alter table imports add column cohort_id integer references cohorts (id);
alter table imports add column cohort_name text;

alter table status_returns add column cohort_id integer references cohorts (id);

insert into state_transitions (from_state, to_state, label_cs, manual_allowed, note_required) values
	('v_poolu', 'u_robota_ocisteni', 'Zařazeno do dávky na očištění', false, false),
	('neni_v_siebelu', 'u_robota_ocisteni', 'Založeno v Siebelu, znovu na očištění', false, false)
on conflict (from_state, to_state) do nothing;
