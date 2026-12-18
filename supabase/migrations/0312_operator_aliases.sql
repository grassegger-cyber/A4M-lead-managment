-- 0312 Operator names of the import file (decision of Thomas, 18. 12. 2026): the file wrote Vodafone
-- and O2 as "Vodafone Czech Republic" and "Telfonica O2 Czech Republic", which the import did not
-- know, so only T-Mobile was stored. The two spellings join the setting and the operator is filled
-- in from the stored import rows: to the first number of the row, only where no operator is stored,
-- with the day of the import as the day of verification (the same rules as the import itself).

update settings
set value = jsonb_set(jsonb_set(value,
		'{VF}', coalesce(value->'VF', '[]'::jsonb) || '["vodafone czech republic"]'::jsonb),
		'{O2}', coalesce(value->'O2', '[]'::jsonb) || '["telfonica o2 czech republic", "telefonica o2 czech republic"]'::jsonb),
	default_value = jsonb_set(jsonb_set(default_value,
		'{VF}', coalesce(default_value->'VF', '[]'::jsonb) || '["vodafone czech republic"]'::jsonb),
		'{O2}', coalesce(default_value->'O2', '[]'::jsonb) || '["telfonica o2 czech republic", "telefonica o2 czech republic"]'::jsonb)
where key = 'import.operator_values' and not (value->'VF' ? 'vodafone czech republic');

update import_rows r
set parsed = r.parsed || jsonb_build_object('operator', m.operator)
from (values
	('vodafone czech republic', 'VF'),
	('telfonica o2 czech republic', 'O2'),
	('telefonica o2 czech republic', 'O2')
) as m(raw, operator)
where r.parsed is not null and not (r.parsed ? 'operator')
	and lower(trim(regexp_replace(r.data->>'operator', '[-_.,]+', ' ', 'g'))) = m.raw;

with filled as (
	update company_phones p
	set operator = r.parsed->>'operator', operator_verified_at = coalesce(i.applied_at, i.created_at)
	from import_rows r join imports i on i.id = r.import_id
	where i.status = 'applied' and r.status in ('new', 'update')
		and r.parsed->>'operator' in ('VF', 'O2')
		and p.ico = r.ico and p.phone = r.parsed->'phones'->>0
		and p.operator is null
	returning p.ico, p.phone, p.operator, p.operator_verified_at, r.import_id
)
insert into company_changes (ico, at, field, old_value, new_value, source, source_ref, subject, actor_name)
select ico, operator_verified_at, 'operator', null, operator, 'import', import_id::text, phone, 'Oprava názvů operátorů'
from filled;
