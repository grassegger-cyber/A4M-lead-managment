-- 0309 The robot's own file names its result column "RESULT": recognised as "Stav z robota".
update settings
set value = jsonb_set(value, '{robot_status}', coalesce(value->'robot_status', '[]'::jsonb) || '["result"]'::jsonb),
	default_value = jsonb_set(default_value, '{robot_status}', coalesce(default_value->'robot_status', '[]'::jsonb) || '["result"]'::jsonb)
where key = 'import.header_aliases' and not coalesce(value->'robot_status', '[]'::jsonb) ? 'result';
