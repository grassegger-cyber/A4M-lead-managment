-- 0310 Simpler model (decision of Thomas, 14. 12. 2026): the tool starts again from a clean
-- surface, the data and the import stay. An IČO is in one of a few plain states, which follow from
-- what happened to it (batch, robot, statuses, ARES):
--   v_poolu            V databázi
--   u_robota_ocisteni  Ve várce – čeká na robota
--   superuser          Na ochranném userovi
--   robot_ne           Robot – NE (another partner holds it; new)
--   neni_v_siebelu     Doplnit do Siebelu
--   odebrano           Odebráno z ochrany (taken from the protective user, learnt by e-mail; new)
--   vraceno            Vráceno se statusem
--   neaktivni_ico      Neaktivní IČO
-- The other states of the first design stay allowed for old rows, but nothing sets them any more.

alter table companies drop constraint companies_state_check;
alter table companies add constraint companies_state_check check (state in (
	'v_poolu', 'u_robota_ocisteni', 'superuser', 'robot_ne', 'neni_v_siebelu', 'odebrano', 'vraceno', 'neaktivni_ico',
	've_filtru', 'login_oz', 'odvlastneno', 'plovak', 'karantena', 'ztraceno', 'zakaznik'));

alter table company_state_history drop constraint company_state_history_source_check;
alter table company_state_history add constraint company_state_history_source_check check (source in (
	'import', 'robot', 'siebel', 'semaphore', 'loss_rule', 'allocation', 'manual', 'system', 'ares', 'batch'));

-- Result of the last ARES check in words (why an IČO is not active).
alter table companies add column ares_note text;

-- A person a number belongs to (jednatel, …) and the name of the network from the operator check.
alter table company_phones add column contact_name text;
alter table company_phones add column contact_role text;
alter table company_phones add column operator_name text;

-- Members of a batch: the state an IČO had before it was sent (to put it back when it leaves the
-- batch), the manual mark "taken from the protective user" and the status chosen for the file of
-- statuses and the day it was sent.
alter table cohort_members add column state_before text;
alter table cohort_members add column removed_on date;
alter table cohort_members add column removed_note text;
alter table cohort_members add column planned_status text
	check (planned_status in ('interest', 'no_interest', 'isolation', 'unreachable'));
alter table cohort_members add column status_sent_on date;

-- A batch made in the application (from a filter) is assembled first and sent later; a batch
-- made by an import of a file was sent already.
alter table cohorts add column origin text not null default 'import' check (origin in ('import', 'filter'));
alter table cohorts add column note text;
-- The day the answer of the robot came back (import of the answer): the protection runs from it.
alter table imports add column result_on date;

-- Final statuses in the file of returned statuses.
alter table status_returns add column status_count integer not null default 0;
alter table status_returns add column returned_count integer;

-- ---------- existing data ----------
-- "Ve filtru" is not used any more: back to the database.
with l as (
	update companies set state = 'v_poolu' where state = 've_filtru' returning ico, cohort_id
)
insert into company_state_history (ico, from_state, to_state, reason_code, note, cohort_id, source, actor_name)
select ico, 've_filtru', 'v_poolu', 'model_simplified', 'Zjednodušení stavů 14. 12. 2026', cohort_id, 'system', 'Systém' from l;

-- Robot answered NE: until now the state stayed and only the holder said "another partner".
with l as (
	update companies set state = 'robot_ne'
	where state = 'v_poolu' and holder_type = 'jiny_partner'
	returning ico, cohort_id
)
insert into company_state_history (ico, from_state, to_state, from_holder, to_holder, reason_code, note, cohort_id, source, actor_name)
select ico, 'v_poolu', 'robot_ne', 'jiny_partner', 'jiny_partner', 'model_simplified', 'Zjednodušení stavů 14. 12. 2026', cohort_id, 'system', 'Systém' from l;

-- Members that were sent before this migration: the state before the robot is not known.
update cohort_members set state_before = 'v_poolu' where state_before is null;

-- ---------- ways the import may still move an IČO ----------
insert into state_transitions (from_state, to_state, label_cs, manual_allowed, note_required) values
	('v_poolu', 'robot_ne', 'Výsledek robota: NE', false, false),
	('u_robota_ocisteni', 'robot_ne', 'Výsledek robota: NE', false, false),
	('neni_v_siebelu', 'robot_ne', 'Výsledek robota: NE', false, false),
	('robot_ne', 'superuser', 'Výsledek robota: ANO', false, false),
	('robot_ne', 'neni_v_siebelu', 'Výsledek robota: doplň do Siebelu', false, false),
	('robot_ne', 'u_robota_ocisteni', 'Znovu na očištění', false, false),
	('vraceno', 'u_robota_ocisteni', 'Znovu na očištění', false, false),
	('vraceno', 'superuser', 'Výsledek robota: ANO', false, false),
	('vraceno', 'robot_ne', 'Výsledek robota: NE', false, false),
	('vraceno', 'neni_v_siebelu', 'Výsledek robota: doplň do Siebelu', false, false),
	('u_robota_ocisteni', 'superuser', 'Výsledek robota: ANO', false, false),
	('neni_v_siebelu', 'u_robota_ocisteni', 'Znovu na očištění', false, false),
	('robot_ne', 'neaktivni_ico', 'ARES: IČO zaniklo', false, false),
	('neni_v_siebelu', 'neaktivni_ico', 'ARES: IČO zaniklo', false, false),
	('superuser', 'odebrano', 'Odebráno z ochranného usera (e-mail)', false, false),
	('odebrano', 'superuser', 'Zrušeno označení „Odebráno“', false, false)
on conflict (from_state, to_state) do nothing;

update settings
set value = (select jsonb_agg(distinct v) from jsonb_array_elements_text(value || '["robot_ne", "vraceno"]'::jsonb) as v),
	default_value = (select jsonb_agg(distinct v) from jsonb_array_elements_text(default_value || '["robot_ne", "vraceno"]'::jsonb) as v)
where key = 'import.robot_overwrite_states';

update settings
set help_cs = 'Texty (malá písmena bez diakritiky a pomlček): owned = ANO, jsme vlastníkem (Na ochranném userovi), other_owner = NE, jiný vlastník (Robot – NE), missing_in_siebel = IČO v Siebelu není (Doplnit do Siebelu).'
where key = 'import.robot_status_values';

-- ---------- settings of the new screens ----------
insert into settings (key, group_key, value_type, value, default_value, label_cs, help_cs, sort_order) values
	('batch.sendable_states', 'batch', 'list',
		'["v_poolu", "robot_ne", "vraceno", "neni_v_siebelu"]'::jsonb,
		'["v_poolu", "robot_ne", "vraceno", "neni_v_siebelu"]'::jsonb,
		'Stavy, ze kterých jde IČO do nové várky',
		'IČO v jiném stavu (čeká na robota, je na ochranném userovi, neaktivní…) se do várky z výběru nepřidá.', 10),
	('batch.max_size', 'batch', 'number', '20000'::jsonb, '20000'::jsonb,
		'Největší várka (IČO)', 'Pojistka proti omylem příliš širokému výběru.', 20),
	('batch.request_file', 'batch', 'map',
		'{"filename": "newRequests_Potencial_nerozpoznane.xlsx", "sheet": "requests", "ico_header": "ICO", "login_header": "LOGIN"}'::jsonb,
		'{"filename": "newRequests_Potencial_nerozpoznane.xlsx", "sheet": "requests", "ico_header": "ICO", "login_header": "LOGIN"}'::jsonb,
		'Soubor na očištění pro robota',
		'Název souboru, listu a záhlaví sloupců přesně podle vzoru robota. Login je ochranný user z nastavení importu.', 30),
	('ares.max_age_days', 'ares', 'number', '30'::jsonb, '30'::jsonb,
		'Znovu ověřit v ARES po (dny)', 'IČO ověřené v ARES v posledních tolika dnech se při ověření várky přeskočí.', 110)
on conflict (key) do nothing;

update settings set value = '{"23001": "TM", "23002": "O2", "23003": "VF", "default": "jiny"}'::jsonb
where key = 'checkmobi.operator_map' and value is null;
