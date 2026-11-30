-- 0308 Header names of the robot's own answer file (ICO, LOGIN, RESULT), so its columns are
-- recognised without assigning them by hand.
update settings
set value = jsonb_set(jsonb_set(value, '{robot_status}',
		coalesce(value->'robot_status', '[]'::jsonb) || '["result", "vysledek", "vysledek robota"]'::jsonb),
		'{robot_login}', '["login", "login drzitele", "ochranny user"]'::jsonb),
	default_value = jsonb_set(jsonb_set(default_value, '{robot_status}',
		coalesce(default_value->'robot_status', '[]'::jsonb) || '["result", "vysledek", "vysledek robota"]'::jsonb),
		'{robot_login}', '["login", "login drzitele", "ochranny user"]'::jsonb)
where key = 'import.header_aliases' and not coalesce(value->'robot_status', '[]'::jsonb) ? 'result';
