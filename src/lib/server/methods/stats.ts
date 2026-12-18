// stats.* methods: the statistics screen (what we know about the IČO in the database) and the run
// that fills missing data of all IČO from ARES. Read-only except stats.aresNext.
import type { Ctx, MethodMap } from '../context.ts';
import { inTransaction } from '../context.ts';
import { audit } from '../companies-core.ts';
import { getSetting } from '../settings-core.ts';
import { ARES_BATCH } from '../ares.ts';
import { verifyInAres } from '../verify.ts';

async function aresCutoff(ctx: Ctx): Promise<{ maxAgeDays: number; cutoff: string }> {
	const raw = Number(await getSetting(ctx.db, 'ares.max_age_days').catch(() => 30));
	const maxAgeDays = Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 30;
	// Generated from the clock, never from input.
	return { maxAgeDays, cutoff: new Date(ctx.now().getTime() - maxAgeDays * 86_400_000).toISOString() };
}

const ARES_DUE = `(ico_verified_at is null or ico_verified_at < $1::timestamptz)`;

export const methods: MethodMap = {
	/**
	 * Counts over the whole database.
	 * → { total, named, active, inactive, po, fo, foundedKnown, regionKnown, aresDue, aresMaxAgeDays,
	 *     withPhone, withOperator, operators: { VF, O2, TM, jiny }, years: [{ year, count }], regions: [{ code, count }] }
	 */
	'stats.overview': async (ctx) => {
		const { maxAgeDays, cutoff } = await aresCutoff(ctx);
		const base = (await ctx.db.one<Record<string, number>>(
			`select count(*)::int as total,
				(count(*) filter (where nullif(trim(name), '') is not null))::int as named,
				(count(*) filter (where ico_valid is true))::int as active,
				(count(*) filter (where ico_valid is false))::int as inactive,
				(count(*) filter (where subject_type = 'PO'))::int as po,
				(count(*) filter (where subject_type = 'FO'))::int as fo,
				(count(*) filter (where founded_on is not null))::int as "foundedKnown",
				(count(*) filter (where region_code is not null))::int as "regionKnown",
				(count(*) filter (where ${ARES_DUE}))::int as "aresDue"
			 from companies`,
			[cutoff]
		))!;
		// One operator per IČO: a number with a known operator first, then the main number.
		const phones = (await ctx.db.one<Record<string, number>>(
			`with first_number as (
				select distinct on (ico) ico, operator from company_phones
				order by ico, (operator is null), is_primary desc, operator_verified_at desc nulls last, id
			)
			select count(*)::int as "withPhone",
				count(operator)::int as "withOperator",
				(count(*) filter (where operator = 'VF'))::int as vf,
				(count(*) filter (where operator = 'O2'))::int as o2,
				(count(*) filter (where operator = 'TM'))::int as tm,
				(count(*) filter (where operator = 'jiny'))::int as jiny
			 from first_number`
		))!;
		const years = await ctx.db.query<{ year: number; count: number }>(
			`select extract(year from founded_on)::int as year, count(*)::int as count
			 from companies where founded_on is not null group by 1 order by 1`
		);
		const regions = await ctx.db.query<{ code: string; count: number }>(
			`select region_code as code, count(*)::int as count
			 from companies where region_code is not null group by region_code`
		);
		return {
			...base,
			aresMaxAgeDays: maxAgeDays,
			withPhone: phones.withPhone,
			withOperator: phones.withOperator,
			operators: { VF: phones.vf, O2: phones.o2, TM: phones.tm, jiny: phones.jiny },
			years,
			regions
		};
	},

	/**
	 * ARES for the next IČO of the whole database that were not checked within ares.max_age_days
	 * (one ARES request of at most 100 IČO per call). Fills only missing data, never overwrites;
	 * an inactive IČO moves to "Neaktivní IČO" by the same rules as in a batch.
	 * → { checked, active, inactive, notFound, deactivated, reactivated, remaining }
	 */
	'stats.aresNext': async (ctx) => {
		const { cutoff } = await aresCutoff(ctx);
		const next = await ctx.db.query<{ ico: string }>(
			`select ico from companies where ${ARES_DUE} order by ico limit ${ARES_BATCH}`,
			[cutoff]
		);
		const summary = await inTransaction(ctx, (tx) => verifyInAres(tx, next.map((r) => r.ico)));
		const remaining = (await ctx.db.one<{ n: number }>(
			`select count(*)::int as n from companies where ${ARES_DUE}`,
			[cutoff]
		))!.n;
		if (summary.checked) {
			await audit(ctx, 'ares.checked', {
				entity: 'companies',
				description: `ARES v celé databázi: ověřeno ${summary.checked} IČO, aktivních ${summary.active}, neaktivních ${summary.inactive}`,
				details: { ...summary }
			});
		}
		// Nothing could be checked although something is due: stop the loop in the browser.
		return { ...summary, remaining: summary.checked ? remaining : 0 };
	}
};
