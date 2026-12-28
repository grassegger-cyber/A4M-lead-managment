// ARES for every IČO of the database that was not checked within ares.max_age_days, run from the
// workflow "ARES – doplnění údajů" (GitHub Actions), so nobody has to keep a page open. Uses the same
// code as the button on the Statistiky screen: fills only missing data, never overwrites, an
// inactive IČO moves to "Neaktivní IČO".
//
// The log of the workflow is public (the repository is public): this script prints only counts,
// never an IČO, a name or a phone number.
//
// Usage: DATABASE_URL=… node scripts/ares-all.ts [--diag-only] [--workers 6]
import postgres from 'postgres';
import { openPostgres } from '../src/lib/server/db-postgres.ts';
import type { PostgresFactory } from '../src/lib/server/db-postgres.ts';
import { DEFAULT_SERVICES, inTransaction, systemCtx } from '../src/lib/server/context.ts';
import { audit } from '../src/lib/server/companies-core.ts';
import { getSetting } from '../src/lib/server/settings-core.ts';
import { ARES_BATCH, aresData, fetchAres } from '../src/lib/server/ares.ts';
import { methods as cohortMethods } from '../src/lib/server/methods/cohorts.ts';
import { verifyInAres } from '../src/lib/server/verify.ts';
import type { AresSummary } from '../src/lib/server/verify.ts';

const argv = process.argv.slice(2);
const diagOnly = argv.includes('--diag-only');
const fixFounded = argv.includes('--fix-founded');
const purgeImportRows = argv.includes('--purge-import-rows');
const resultDayArg = argv.indexOf('--result-day');
const workersArg = argv.indexOf('--workers');
const WORKERS = Math.min(10, Math.max(1, Number(workersArg >= 0 ? argv[workersArg + 1] : 6) || 6));
const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL is missing');

const db = openPostgres(postgres as unknown as PostgresFactory, url, { max: WORKERS + 1, statementTimeoutSeconds: 120 });
const ctx = systemCtx(db, { actor: { id: null, name: 'ARES (hromadně)' } });
const MOBILE = `'^\\+420[67][0-9]{8}$'`;

async function diagnostics() {
	const c = (await db.one<Record<string, number>>(
		`select count(*)::int as ico,
			(count(*) filter (where nullif(trim(name), '') is not null))::int as s_nazvem,
			(count(*) filter (where ico_verified_at is not null))::int as overeno_ares,
			(count(*) filter (where ico_valid is true))::int as aktivni,
			(count(*) filter (where ico_valid is false))::int as neaktivni,
			(count(*) filter (where subject_type is not null))::int as zname_po_fo,
			(count(*) filter (where region_code is not null))::int as zname_kraj
		 from companies`
	))!;
	const p = (await db.one<Record<string, number>>(
		`select count(*)::int as cisel,
			count(distinct ico)::int as ico_s_cislem,
			(count(*) filter (where phone ~ ${MOBILE}))::int as mobilnich,
			(count(*) filter (where phone ~ '^\\+420[2-5][0-9]{8}$'))::int as pevnych_linek,
			(count(*) filter (where phone !~ '^\\+420'))::int as zahranicnich,
			(count(*) filter (where is_primary))::int as hlavnich,
			(count(*) filter (where is_primary and phone !~ ${MOBILE}))::int as hlavni_neni_mobil,
			(count(*) filter (where operator is not null))::int as s_operatorem
		 from company_phones`
	))!;
	const perIco = await db.query<{ cisel: number; ico: number }>(
		`select n as cisel, count(*)::int as ico from (select count(*)::int as n from company_phones group by ico) t group by n order by n limit 12`
	);
	const imports = await db.query<{ id: number; purpose: string | null; status: string; rows: number; mapping: unknown }>(
		`select id::int as id, purpose, status, coalesce(rows_new, 0) + coalesce(rows_update, 0) as rows, mapping, rules
		 from imports order by id`
	);
	const size = await db.one<{ mb: number }>(`select (pg_database_size(current_database()) / 1048576)::int as mb`);
	console.log(`Velikost databáze: ${size!.mb} MB`);
	const tables = await db.query<Record<string, string | number>>(
		`select n.nspname || '.' || c.relname as name, (pg_total_relation_size(c.oid) / 1048576)::int as total,
			(pg_relation_size(c.oid) / 1048576)::int as heap, (pg_indexes_size(c.oid) / 1048576)::int as idx,
			coalesce(s.n_live_tup, 0)::int as live, coalesce(s.n_dead_tup, 0)::int as dead
		 from pg_class c join pg_namespace n on n.oid = c.relnamespace left join pg_stat_all_tables s on s.relid = c.oid
		 where c.relkind = 'r' order by pg_total_relation_size(c.oid) desc limit 12`
	);
	for (const t of tables) console.log(`Tabulka ${t.name}: ${t.total} MB (data ${t.heap}, indexy ${t.idx}), řádků ${t.live}, mrtvých ${t.dead}`);
	// Batches: counts and a fingerprint of the whole list, to recognise which file a batch came from
	// without printing an IČO or the name of the batch.
	const print = (where: string) =>
		`left(md5(string_agg(m.ico::text, ',' order by m.ico::text collate "C") filter (where ${where})), 12)`;
	const batches = await db.query<Record<string, unknown>>(
		`select co.id::int as varka, co.status, co.sent_on::text as odeslano, co.result_on::text as vysledek,
			count(m.ico)::int as ico, (count(*) filter (where m.robot_outcome = 'owned'))::int as ano,
			(count(*) filter (where m.robot_outcome = 'missing_in_siebel'))::int as doplnit,
			(count(*) filter (where m.robot_outcome = 'other_owner'))::int as ne,
			(count(*) filter (where m.robot_outcome in ('owned', 'missing_in_siebel') and exists
				(select 1 from company_phones p where p.ico = m.ico and p.phone ~ '^\\+420[67][0-9]{8}$')))::int as ano_s_mobilem,
			(count(*) filter (where exists (select 1 from company_phones p where p.ico = m.ico)))::int as s_telefonem,
			(select count(*)::int from company_phones p join cohort_members pm on pm.ico = p.ico where pm.cohort_id = co.id
				and pm.robot_outcome in ('owned', 'missing_in_siebel') and p.phone ~ '^\\+420[67][0-9]{8}$' and p.operator_verified_at is null) as neovereno,
			(count(m.raynet_lead_id))::int as leadu,
			(count(*) filter (where m.planned_status is not null))::int as se_statusem,
			(count(*) filter (where m.status_sent_on is not null))::int as status_odeslan,
			(count(*) filter (where m.removed_on is not null))::int as odebrano,
			(select min(c.ownership_ends_on)::text || ' až ' || max(c.ownership_ends_on)::text from companies c
				where c.cohort_id = co.id and c.state = 'superuser' and c.holder_type = 'superuser') as konec_ochrany,
			${print('true')} as otisk, ${print(`m.robot_outcome in ('owned', 'missing_in_siebel')`)} as otisk_bez_ne
		 from cohorts co left join cohort_members m on m.cohort_id = co.id group by co.id order by co.id`
	);
	for (const b of batches) console.log('Várka:', JSON.stringify(b));
	const files = await db.query<Record<string, unknown>>(
		`select r.id::int as soubor, r.cohort_id::int as varka, r.created_at::date::text as vytvoren, r.confirmed_at::date::text as potvrzen,
			r.cancelled_at::date::text as zahozen, r.total, r.extend_count as prodlouzit,
			(count(i.ico) filter (where m.robot_outcome is distinct from 'owned'))::int as bez_ano
		 from status_returns r left join status_return_items i on i.return_id = r.id
			left join cohort_members m on m.cohort_id = r.cohort_id and m.ico = i.ico
		 group by r.id order by r.id`
	);
	for (const f of files) console.log('Soubor statusů:', JSON.stringify(f));
	// Where the phone numbers are and are not, by the day the IČO came to the database and by its batch.
	const coverage = await db.query<Record<string, unknown>>(
		`select c.created_at::date::text as zalozeno, coalesce((select string_agg(m.cohort_id::text, '+' order by m.cohort_id)
				from cohort_members m where m.ico = c.ico), 'bez várky') as varka,
			count(*)::int as ico, (count(*) filter (where exists (select 1 from company_phones p where p.ico = c.ico)))::int as s_telefonem,
			(count(*) filter (where c.name is not null))::int as s_nazvem
		 from companies c group by 1, 2 order by 1, 2`
	);
	for (const c of coverage) console.log('Telefony podle původu:', JSON.stringify(c));
	const phoneTotals = await db.one<Record<string, unknown>>(
		`select count(*)::int as cisel, count(distinct ico)::int as ico,
			(count(*) filter (where phone ~ '^\\+420[67][0-9]{8}$'))::int as mobilu,
			(select count(*)::int from company_changes where field like 'phone%' and new_value is null) as smazanych from company_phones`
	);
	console.log('Telefony celkem:', JSON.stringify(phoneTotals));
	console.log('IČO:', JSON.stringify(c));
	console.log('Telefony:', JSON.stringify(p));
	console.log('Počet čísel na IČO:', perIco.map((r) => `${r.cisel}: ${r.ico}`).join(', '));
	const ops = await db.query<{ operator: string | null; hlavni: boolean; n: number }>(
		`select operator, is_primary as hlavni, count(*)::int as n from company_phones group by 1, 2 order by 1, 2`
	);
	console.log('Operátor čísel:', ops.map((r) => `${r.operator ?? 'neznámý'}${r.hlavni ? ' (hlavní)' : ''}: ${r.n}`).join(', '));
	const verified = await db.query<{ day: string; operator: string | null; n: number }>(
		`select (operator_verified_at at time zone 'Europe/Prague')::date::text as day, operator, count(*)::int as n
		 from company_phones where operator_verified_at is not null group by 1, 2 order by 1, 2`
	);
	console.log('Operátor ověřen (den, operátor, čísel):', verified.map((r) => `${r.day} ${r.operator}: ${r.n}`).join(', ') || 'nic');
	// History of the data: which field changed, from where and on which day (counts only).
	const changes = await db.query<{ day: string; field: string; source: string; n: number }>(
		`select (at at time zone 'Europe/Prague')::date::text as day, field, source, count(*)::int as n
		 from company_changes group by 1, 2, 3 order by 1, 2, 3`
	).catch(() => []);
	console.log('Změny údajů (den, pole, zdroj, počet):');
	for (const r of changes) console.log(`  ${r.day} ${r.field} ${r.source}: ${r.n}`);
	const opChanges = await db.query<{ day: string; old_value: string | null; new_value: string | null; source: string; n: number }>(
		`select (at at time zone 'Europe/Prague')::date::text as day, old_value, new_value, source, count(*)::int as n
		 from company_changes where field = 'operator' group by 1, 2, 3, 4 order by 1, 2, 3, 4`
	).catch(() => []);
	console.log('Změny operátora (den, z → na, zdroj, počet):');
	for (const r of opChanges) console.log(`  ${r.day} ${r.old_value ?? '-'} → ${r.new_value ?? '-'} (${r.source}): ${r.n}`);
	const actions = await db.query<{ day: string; action: string; n: number }>(
		`select (at at time zone 'Europe/Prague')::date::text as day, action, count(*)::int as n
		 from audit_log where at > now() - interval '14 days' group by 1, 2 order by 1, 2`
	);
	console.log('Audit posledních 14 dní (den, akce, počet):');
	for (const r of actions) console.log(`  ${r.day} ${r.action}: ${r.n}`);
	// What the operator column of the files held and what became of it. Only values that repeat
	// (a name of an operator, never a text about one company).
	const rawOps = await db.query<{ value: string | null; parsed: string | null; n: number }>(
		`select lower(trim(data->>'operator')) as value, parsed->>'operator' as parsed, count(*)::int as n
		 from import_rows group by 1, 2 having count(*) >= 20 order by 3 desc limit 40`
	).catch(() => []);
	console.log('Sloupec Operátor v importech (hodnota → rozpoznáno: řádků):');
	for (const r of rawOps) console.log(`  ${r.value ?? '(prázdné)'} → ${r.parsed ?? 'nic'}: ${r.n}`);
	const warns = await db.query<{ code: string; n: number }>(
		`select w->>'code' as code, count(*)::int as n from import_rows, jsonb_array_elements(coalesce(warnings, '[]'::jsonb)) w
		 group by 1 order by 2 desc`
	).catch(() => []);
	console.log('Varování importu:', warns.map((r) => `${r.code}: ${r.n}`).join(', ') || 'žádná');
	// Years of founding before 1990: how many, of which kind, and whether one date repeats (a sign of a
	// filler date, not of a real one). Counts only.
	const old = await db.query<{ k: string; n: number }>(
		`select 'celkem před 1990' as k, count(*)::int as n from companies where founded_on < '1990-01-01'
		 union all select 'typ ' || coalesce(subject_type, '?'), count(*)::int from companies where founded_on < '1990-01-01' group by 1
		 union all select 'ověřeno v ARES ' || (ico_verified_at is not null)::text, count(*)::int from companies where founded_on < '1990-01-01' group by 1
		 union all select 'aktivní ' || coalesce(ico_valid::text, '?'), count(*)::int from companies where founded_on < '1990-01-01' group by 1
		 union all select 'desetiletí ' || (floor(extract(year from founded_on) / 10) * 10)::int, count(*)::int from companies where founded_on < '1990-01-01' group by 1
		 union all select 'forma ' || coalesce(legal_form_code, '?'), count(*)::int from companies where founded_on < '1990-01-01' group by 1 having count(*) >= 20
		 union all select 'datum ' || founded_on::text, count(*)::int from companies where founded_on < '1990-01-01' group by 1 having count(*) >= 20
		 union all select 'zdroj ' || source, count(*)::int from company_changes where field = 'founded_on' and new_value < '1990' group by 1
		 order by 1`
	).catch((e) => [{ k: 'dotaz selhal ' + String((e as { code?: unknown })?.code ?? ''), n: 0 }]);
	console.log('Rok vzniku před 1990:');
	for (const r of old) console.log(`  ${r.k}: ${r.n}`);
	for (const i of imports) {
		// The mapping holds the column headers of the file and the field each one was used for.
		console.log(`Import ${i.id} (${i.purpose ?? '?'}, ${i.status}, ${i.rows} řádků): mapování ${JSON.stringify(i.mapping)}, volby ${JSON.stringify((i as { rules?: unknown }).rules)}`);
	}
}

async function runAres() {
	const raw = Number(await getSetting(db, 'ares.max_age_days').catch(() => 30));
	const maxAgeDays = Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 30;
	const cutoff = new Date(Date.now() - maxAgeDays * 86_400_000).toISOString();
	const due = `(ico_verified_at is null or ico_verified_at < $1::timestamptz)`;
	const start = (await db.one<{ n: number }>(`select count(*)::int as n from companies where ${due}`, [cutoff]))!.n;
	console.log(`K ověření: ${start} IČO, souběžně ${WORKERS} dotazů.`);
	const total: AresSummary = { checked: 0, active: 0, inactive: 0, notFound: 0, deactivated: 0, reactivated: 0 };
	let failures = 0;
	let lastReport = Date.now();

	// Each worker takes its own share of the IČO (by remainder), so no two work on the same row.
	const worker = async (k: number) => {
		let after = '';
		for (;;) {
			const next = await db.query<{ ico: string }>(
				`select ico from companies where ${due} and ico > $2::char(8) and mod(ico::bigint, $3) = $4
				 order by ico limit ${ARES_BATCH}`,
				[cutoff, after, WORKERS, k]
			);
			if (!next.length) return;
			after = next[next.length - 1].ico;
			try {
				const s = await inTransaction(ctx, (tx) => verifyInAres(tx, next.map((r) => r.ico)));
				for (const key of Object.keys(total) as (keyof AresSummary)[]) total[key] += s[key];
			} catch (e) {
				failures++;
				// Only the kind of the error: a database message may quote a row.
				console.log(`Dávka se nepovedla (${String((e as { code?: unknown })?.code ?? (e as Error)?.name ?? 'chyba')}), pokračuji další.`);
				if (failures > 50) throw new Error('Příliš mnoho chyb, končím.');
				await new Promise((r) => setTimeout(r, 5000));
			}
			if (Date.now() - lastReport > 60_000) {
				lastReport = Date.now();
				console.log(`Ověřeno ${total.checked} z ${start}, aktivních ${total.active}, neaktivních ${total.inactive}.`);
			}
		}
	};
	await Promise.all(Array.from({ length: WORKERS }, (_, k) => worker(k)));
	console.log(`Hotovo: ${JSON.stringify(total)}, nepovedených dávek ${failures}.`);
	if (total.checked) {
		await audit(ctx, 'ares.checked', {
			entity: 'companies',
			description: `ARES v celé databázi (GitHub Actions): ověřeno ${total.checked} IČO, aktivních ${total.active}, neaktivních ${total.inactive}`,
			details: { ...total, failures }
		});
	}
}

/**
 * Decision of Thomas, 18. 12. 2026: a day of founding before 1990 (it came from the import file) is
 * checked against ARES and replaced by the day ARES holds, when the two differ. The one place where
 * ARES overwrites a stored value; each change goes to the history of the IČO.
 */
async function fixFoundedBefore1990() {
	const rows = await db.query<{ ico: string; founded_on: string }>(
		`select ico, founded_on::text as founded_on from companies where founded_on < '1990-01-01' order by ico`
	);
	const stats = { checked: rows.length, same: 0, rewritten: 0, stillBefore1990: 0, notInAres: 0, noDateInAres: 0 };
	for (let i = 0; i < rows.length; i += ARES_BATCH) {
		const part = rows.slice(i, i + ARES_BATCH);
		const results = await fetchAres(ctx.services ?? DEFAULT_SERVICES, part.map((r) => r.ico));
		for (const row of part) {
			const subject = results.get(row.ico)?.subject;
			if (!subject) { stats.notInAres++; continue; }
			const founded = aresData(subject).foundedOn;
			if (!founded) { stats.noDateInAres++; continue; }
			if (founded < '1990-01-01') stats.stillBefore1990++;
			if (founded === row.founded_on) { stats.same++; continue; }
			await inTransaction(ctx, async (tx) => {
				await tx.db.run(`update companies set founded_on = $2 where ico = $1`, [row.ico, founded]);
				await tx.db.run(
					`insert into company_changes (ico, at, field, old_value, new_value, source, source_ref, actor_name)
					 values ($1, $2, 'founded_on', $3, $4, 'ares', null, $5)`,
					[row.ico, tx.now(), row.founded_on, founded, ctx.actor.name]
				);
			});
			stats.rewritten++;
		}
	}
	console.log(`Datum vzniku před 1990 podle ARES: ${JSON.stringify(stats)}`);
	if (stats.rewritten) {
		await audit(ctx, 'ares.checked', {
			entity: 'companies',
			description: `Datum vzniku před rokem 1990 přepsáno podle ARES u ${stats.rewritten} IČO z ${stats.checked} zkontrolovaných`,
			details: stats
		});
	}
}

/**
 * The staged copy of the rows of finished imports, deleted before retention.import_error_rows_days
 * passes, to free space on the free plan. Only the report of problem rows is lost; the written
 * data stays. VACUUM FULL gives the space back to the size of the database.
 */
async function purgeFinishedImportRows() {
	await inTransaction(ctx, async (tx) => {
		const due = await tx.db.query<{ id: number }>(
			`select id from imports where status in ('applied', 'cancelled') and rows_purged_at is null for update`
		);
		const ids = due.map((r) => Number(r.id));
		if (!ids.length) return console.log('Není co uklízet.');
		const rows = await tx.db.run('delete from import_rows where import_id = any($1::bigint[])', [ids]);
		await tx.db.run('update imports set rows_purged_at = $2 where id = any($1::bigint[])', [ids, tx.now()]);
		await audit(tx, 'import.rows_purged', {
			entity: 'import',
			description: `Smazány uložené řádky dokončených importů (${ids.length}) kvůli místu v databázi`,
			details: { import_ids: ids, rows }
		});
		console.log(`Smazáno řádků: ${rows}, importů: ${ids.length}`);
	});
	await db.exec('vacuum full analyze import_rows');
}

try {
	await diagnostics();
	if (resultDayArg >= 0) {
		// '<batch>:<YYYY-MM-DD>': the day the robot returned the answer, same method as in the app.
		const [id, resultOn] = String(argv[resultDayArg + 1]).split(':');
		console.log('Oprava dne výsledku:', JSON.stringify(await cohortMethods['cohorts.update'](ctx, { id, resultOn })));
		await diagnostics();
	} else if (purgeImportRows) {
		await purgeFinishedImportRows();
		await diagnostics();
	} else if (fixFounded) {
		await fixFoundedBefore1990();
		await diagnostics();
	} else if (!diagOnly) {
		await runAres();
		console.log('Po ověření:');
		await diagnostics();
	}
} finally {
	await db.close();
}
