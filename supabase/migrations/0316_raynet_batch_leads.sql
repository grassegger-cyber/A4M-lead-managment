-- Leads of a batch created in Raynet by the application (after one confirmation of the batch):
-- the id of the lead is kept at the member, so the statistics of calling match exactly.
alter table cohort_members add column raynet_lead_id bigint;
alter table cohort_members add column raynet_lead_at timestamptz;
create index cohort_members_lead_idx on cohort_members (raynet_lead_id) where raynet_lead_id is not null;

insert into settings (key, group_key, value_type, value, default_value, label_cs, help_cs, sort_order) values
	('raynet.lead_contact_source', 'raynet_status', 'text', 'null'::jsonb, 'null'::jsonb,
		'Zdroj kontaktu nových leadů', 'Název zdroje kontaktu v Raynetu (přesně), který se předvyplní při zakládání leadů várky.', 450),
	('raynet.lead_category_map', 'raynet_status', 'map', '{"PO": "PO", "FO": "FOP"}'::jsonb, '{"PO": "PO", "FO": "FOP"}'::jsonb,
		'Kategorie leadu podle typu subjektu', 'Typ subjektu (PO / FO) → název kategorie leadu v Raynetu.', 460),
	('raynet.lead_territory_map', 'raynet_status', 'map',
		'{"O2": "O2", "TM": "TM", "VF": "VF", "jiny": "Jiné"}'::jsonb, '{"O2": "O2", "TM": "TM", "VF": "VF", "jiny": "Jiné"}'::jsonb,
		'Teritorium leadu podle operátora', 'Operátor hlavního čísla → název teritoria v Raynetu.', 470)
on conflict (key) do nothing;
