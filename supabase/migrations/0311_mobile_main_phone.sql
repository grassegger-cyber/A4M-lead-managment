-- 0311 Main phone number (decision of Thomas, 18. 12. 2026): the first number from the left in the
-- import file is the main one; a landline in the first place gives way to the next mobile number.
-- The import does this from now on. Here once for the numbers already stored: an IČO whose main
-- number is not a Czech mobile, while it has one, gets its earliest stored mobile number (the stored
-- order follows the columns of the file) as the main one. IČO whose main number was chosen by hand in
-- the detail are left alone. Only the mark of the main number changes, no number is added or removed.

with manual as (
	select distinct entity_id as ico from audit_log
	where entity = 'company' and action = 'company.phone_saved' and details->>'primary' = 'true'
), wrong as (
	select p.ico from company_phones p
	where p.is_primary and p.phone !~ '^\+420[67][0-9]{8}$'
		and exists (select 1 from company_phones m where m.ico = p.ico and m.phone ~ '^\+420[67][0-9]{8}$')
		and p.ico not in (select ico from manual)
), pick as (
	select distinct on (m.ico) m.ico, m.id from company_phones m
	where m.ico in (select ico from wrong) and m.phone ~ '^\+420[67][0-9]{8}$'
	order by m.ico, m.id
)
update company_phones p set is_primary = (p.id = pick.id)
from pick
where p.ico = pick.ico and p.is_primary is distinct from (p.id = pick.id);
