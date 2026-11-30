-- 0308 The protective login is KAJZARJ2, as the robot's own files write it (confirmed by Thomas,
-- 30. 11. 2026). Until now it was stored as KAJZAR2.
update settings set value = '"KAJZARJ2"'::jsonb, default_value = '"KAJZARJ2"'::jsonb
where key = 'import.robot_owner_login' and value = '"KAJZAR2"'::jsonb;

update companies set holder_login = 'KAJZARJ2' where holder_login = 'KAJZAR2';
