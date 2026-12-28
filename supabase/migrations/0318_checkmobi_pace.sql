-- 0318 The operator check asks for ten numbers at a time (request of Thomas, 28. 12. 2026: too slow).
-- A pace changed by hand in the settings stays.
update settings
set value = case when value = default_value then '600'::jsonb else value end,
	default_value = '600'::jsonb,
	help_cs = 'Nejvyšší tempo. Když CheckMobi hlásí přetížení, aplikace sama počká a dotaz zopakuje.'
where key = 'checkmobi.requests_per_minute';
