-- 0317 The staged rows of an import, including those with a problem, are deleted as soon as it is
-- written (decision of Thomas, 22. 12. 2026): he has the source files, and the space of the free
-- plan matters more than a report kept for 30 days.
update settings
set value = '0'::jsonb, default_value = '0'::jsonb,
	help_cs = '0 = řádky importu se smažou hned po zápisu (šetří místo v databázi, report chyb jde stáhnout před zápisem).'
where key = 'retention.import_error_rows_days';
