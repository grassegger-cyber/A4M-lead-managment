-- 0315 Statuses from Raynet (decision of Thomas, 21. 12. 2026): what Raynet says about an IČO is
-- kept with the day it was marked there: the phase of the lead (e.g. "Dovoláno - VF"), the category
-- of the lead (e.g. "Špatný kontakt") and the reason a business case was lost (e.g. "Signál").
-- Which of them exclude an IČO and for how long is a setting, not code.

alter table raynet_leads add column category text;
-- Day of the last change of the lead in Raynet: the nearest thing to "marked on" its API gives.
alter table raynet_leads add column updated_on date;

create table raynet_cases (
	raynet_id bigint primary key,
	company_raynet_id bigint not null,
	status text,
	losing_category text,
	closed_on date,
	owner_name text,
	run_id timestamptz not null
);
create index raynet_cases_company_idx on raynet_cases (company_raynet_id);
alter table raynet_cases enable row level security;

-- Every status of an IČO, rebuilt at the end of every run.
create table raynet_marks (
	id bigint generated always as identity primary key,
	ico char(8) not null,
	kind text not null check (kind in ('lead_phase', 'lead_category', 'lost_reason')),
	value text not null,
	marked_on date,
	owner_name text,
	-- Excludes the IČO today (by the settings at the time of the run).
	excluding boolean not null default false
);
create index raynet_marks_ico_idx on raynet_marks (ico);
alter table raynet_marks enable row level security;

alter table raynet_ico add column status_text text;
alter table raynet_ico add column status_on date;
alter table raynet_ico add column excluded boolean not null default false;
alter table raynet_ico add column excluded_reason text;
alter table raynet_ico add column excluded_on date;
create index raynet_ico_excluded_idx on raynet_ico (excluded);

insert into settings (key, group_key, value_type, value, default_value, label_cs, help_cs, sort_order) values
	('raynet.excluding_lead_phases', 'raynet_status', 'list',
		'["Dovoláno - nezájem", "Dovoláno - IZOLACE / nesouhlasí s kontaktem", "Dovoláno - VF", "Vyřadit - nepodniká / špatný kontakt"]'::jsonb,
		'["Dovoláno - nezájem", "Dovoláno - IZOLACE / nesouhlasí s kontaktem", "Dovoláno - VF", "Vyřadit - nepodniká / špatný kontakt"]'::jsonb,
		'Vyřazovací fáze leadu', 'Fáze leadu v Raynetu (přesný název), které IČO vyřazují.', 400),
	('raynet.excluding_lead_categories', 'raynet_status', 'list',
		'["RČ - nepodniká", "Špatný kontakt"]'::jsonb, '["RČ - nepodniká", "Špatný kontakt"]'::jsonb,
		'Vyřazovací kategorie leadu', 'Kategorie leadu v Raynetu (přesný název), které IČO vyřazují.', 410),
	('raynet.excluding_lost_reasons', 'raynet_status', 'list',
		'["Signál", "Nekontaktní", "Vodafone / jiz je zákazníkem"]'::jsonb, '["Signál", "Nekontaktní", "Vodafone / jiz je zákazníkem"]'::jsonb,
		'Vyřazovací důvody prohry', 'Důvod prohry obchodního případu v Raynetu (přesný název), který IČO vyřazuje.', 420),
	('raynet.exclusion_valid_days', 'raynet_status', 'number', '180'::jsonb, '180'::jsonb,
		'Vyřazení platí (dny)', 'Po tolika dnech od označení v Raynetu se status přestane brát jako vyřazovací a IČO jde volat znovu. 0 = platí stále.', 430),
	('raynet.untouched_lead_phases', 'raynet_status', 'list', '["Nový", "nevoláno"]'::jsonb, '["Nový", "nevoláno"]'::jsonb,
		'Fáze leadu bez jednání', 'Lead v jiné než těchto fázích se počítá jako „už jsme jednali“.', 440)
on conflict (key) do nothing;
