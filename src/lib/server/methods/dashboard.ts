// dashboard.* methods: numbers for the overview page.
import type { Ctx, MethodMap } from '../context.ts';
import { getSetting, getSettings } from '../settings-core.ts';
import { phonesToCheckSql } from '../verify.ts';
import { buildWhere, parseFilter } from './companies.ts';
import { czechToday } from './imports.ts';

/** How far ahead the home screen looks ("what is coming"). A display window, not a business rule. */
const HORIZON_DAYS = 30;

/** IČO ready to be approached: the same filter the list of IČO opens from the home screen. */
const READY_FILTER = { hasPhone: 'yes', icoValid: 'yes', operator: ['O2', 'TM', 'jiny'], raynet: 'not_excluded' };

async function countWhere(ctx: Ctx, filter: Record<string, unknown>): Promise<number> {
	const where = buildWhere(parseFilter({ filter }));
	return (await ctx.db.one<{ n: number }>(`select count(*)::int as n from companies c ${where.sql}`, where.params))!.n;
}

interface CountRow {
	key: string | null;
	count: number;
}

/** Column names the overview understands in the imports table, in order of preference. */
const IMPORT_COLUMNS = {
	at: ['created_at', 'started_at', 'uploaded_at', 'at'],
	name: ['file_name', 'filename', 'original_name', 'name'],
	kind: ['kind', 'type', 'import_type'],
	status: ['status', 'state'],
	rows: ['received_rows', 'declared_rows', 'rows_total', 'total_rows', 'row_count']
} as const;

/**
 * Last imports. The imports table belongs to the import area and may not exist yet, so the
 * block is built from whichever known columns are present; null means "hide the block".
 */
async function lastImports(ctx: Ctx, limit: number) {
	const columns = (
		await ctx.db.query<{ column_name: string }>(
			`select column_name::text as column_name from information_schema.columns
			 where table_schema = current_schema() and table_name = 'imports'`
		)
	).map((c) => c.column_name);
	if (columns.length === 0) return null;
	const pick = (names: readonly string[]) => names.find((n) => columns.includes(n)) ?? null;
	const at = pick(IMPORT_COLUMNS.at);
	if (!at || !columns.includes('id')) return null;
	const select = [
		'id::text as id',
		`${at} as at`,
		...(['name', 'kind', 'status', 'rows'] as const).map((field) => {
			const column = pick(IMPORT_COLUMNS[field]);
			return column ? `${column}${field === 'rows' ? '::int' : '::text'} as ${field}` : `null as ${field}`;
		})
	];
	return ctx.db.query(`select ${select.join(', ')} from imports order by ${at} desc limit $1`, [limit]);
}

export const methods: MethodMap = {
	/**
	 * Home screen: what to do, what is coming and the summary of the database. Batches come from
	 * cohorts.list; this adds the numbers over all IČO.
	 * → { today, horizonDays, db: { total, active, withPhone, ready, readyFresh, held, missingInSiebel },
	 *     ares: { due, maxAgeDays }, operator: { due, maxAgeDays },
	 *     raynet: { syncedAt, contacted, excluded, validDays, ending: [{ day, count }] },
	 *     leads: { handed, called },
	 *     protectionEnds: [{ day, cohortId, cohortName, count }], lastImport: { at, name } | null, lastAudit }
	 */
	'dashboard.home': async (ctx) => {
		const today = czechToday(ctx.now());
		const db = (await ctx.db.one<Record<string, number>>(
			`select count(*)::int as total,
				(count(*) filter (where c.ico_valid is true))::int as active,
				(count(*) filter (where exists (select 1 from company_phones hp where hp.ico = c.ico)))::int as "withPhone",
				(count(*) filter (where c.state = 'superuser' and c.holder_type = 'superuser'))::int as held,
				(count(*) filter (where c.state = 'neni_v_siebelu'))::int as "missingInSiebel"
			 from companies c`
		))!;
		const ready = await countWhere(ctx, READY_FILTER);
		const readyFresh = await countWhere(ctx, { ...READY_FILTER, raynet: 'not_contacted' });

		const aresDays = Number(await getSetting(ctx.db, 'ares.max_age_days').catch(() => 30));
		const aresMaxAgeDays = Number.isFinite(aresDays) && aresDays >= 0 ? Math.floor(aresDays) : 30;
		const aresDue = (await ctx.db.one<{ n: number }>(
			`select count(*)::int as n from companies where ico_verified_at is null or ico_verified_at < $1::timestamptz`,
			[new Date(ctx.now().getTime() - aresMaxAgeDays * 86_400_000).toISOString()]
		))!.n;
		const phoneCheck = await phonesToCheckSql(ctx);
		const operatorDue = (await ctx.db.one<{ n: number }>(
			`select count(distinct p.ico)::int as n from company_phones p where ${phoneCheck.condition}`
		))!.n;

		const raynet = (await ctx.db.one<{ syncedAt: string | null; contacted: number; excluded: number }>(
			`select max(synced_at)::text as "syncedAt",
				(count(*) filter (where r.contacted))::int as contacted,
				(count(*) filter (where r.excluded))::int as excluded
			 from raynet_ico r join companies c on c.ico = r.ico`
		))!;
		const rawValid = Number(await getSetting(ctx.db, 'raynet.exclusion_valid_days').catch(() => 0));
		const validDays = Number.isFinite(rawValid) && rawValid > 0 ? Math.floor(rawValid) : 0;
		// Exclusions by Raynet that stop being valid within the horizon: these IČO can be called again.
		const ending = validDays
			? await ctx.db.query<{ day: string; count: number }>(
					`select (r.excluded_on + $1::int)::text as day, count(*)::int as count
					 from raynet_ico r join companies c on c.ico = r.ico
					 where r.excluded and r.excluded_on is not null
						and r.excluded_on + $1::int > $2::date and r.excluded_on + $1::int <= $2::date + $3::int
					 group by 1 order by 1`,
					[validDays, today, HORIZON_DAYS]
				)
			: [];
		const protectionEnds = await ctx.db.query<{ day: string; cohortId: number | null; cohortName: string | null; count: number }>(
			`select c.ownership_ends_on::text as day, c.cohort_id::int as "cohortId", max(co.code) as "cohortName", count(*)::int as count
			 from companies c left join cohorts co on co.id = c.cohort_id
			 where c.state = 'superuser' and c.holder_type = 'superuser' and c.ownership_ends_on is not null
				and c.ownership_ends_on <= $1::date + $2::int
			 group by 1, 2 order by 1, 2`,
			[today, HORIZON_DAYS]
		);
		// Leads the application created in Raynet from the batches, and how many of them were called.
		const untouchedRaw = await getSetting<unknown>(ctx.db, 'raynet.untouched_lead_phases').catch(() => []);
		const untouched = Array.isArray(untouchedRaw) ? untouchedRaw.map(String) : [];
		const leads = (await ctx.db.one<{ handed: number; called: number }>(
			`select count(*)::int as handed,
				(count(*) filter (where l.raynet_id is not null and (l.last_activity_at is not null or l.converted_on is not null
					or (l.phase is not null and not (l.phase = any($1::text[]))))))::int as called
			 from cohort_members m left join raynet_leads l on l.raynet_id = m.raynet_lead_id
			 where m.raynet_lead_id is not null`,
			[untouched]
		))!;
		const imports = await lastImports(ctx, 1);
		const lastAudit = await ctx.db.query(
			`select id::int as id, at, actor_name, action, description from audit_log order by at desc, id desc limit 6`
		);
		return {
			today,
			horizonDays: HORIZON_DAYS,
			db: { ...db, ready, readyFresh },
			ares: { due: aresDue, maxAgeDays: aresMaxAgeDays },
			operator: { due: operatorDue, maxAgeDays: phoneCheck.maxAgeDays },
			raynet: { ...raynet, validDays, ending },
			leads,
			protectionEnds,
			lastImport: (imports?.[0] as { at: string; name: string | null } | undefined) ?? null,
			lastAudit
		};
	},

	/**
	 * { total, byState, byHolder, bySubjectType, byRegion, superuser: { count, limit, pct, warningPct, level },
	 *   reps, cohorts, lastImports (null = table missing), lastAudit }
	 */
	'dashboard.overview': async (ctx) => {
		const group = (column: string) =>
			ctx.db.query<CountRow>(`select ${column} as key, count(*)::int as count from companies group by ${column}`);
		const byState = await group('state');
		const byHolder = await group('holder_type');
		const bySubjectType = await group('subject_type');
		const byRegion = await ctx.db.query<{ code: string | null; name: string | null; count: number }>(
			`select region_code as code, max(region_name) as name, count(*)::int as count
			 from companies group by region_code order by count desc, region_code`
		);
		const totals = await ctx.db.one<{ reps: number; cohorts: number }>(
			`select (select count(*)::int from sales_reps where active) as reps,
				(select count(*)::int from cohorts) as cohorts`
		);

		const limits = await getSettings(ctx.db, ['limits.superuser_max', 'limits.warning_pct']);
		const limit = Number(limits['limits.superuser_max']);
		const warningPct = Number(limits['limits.warning_pct']);
		const onSuperuser = byHolder.find((r) => r.key === 'superuser')?.count ?? 0;
		const pct = Number.isFinite(limit) && limit > 0 ? (onSuperuser / limit) * 100 : null;
		const level =
			pct === null ? 'unknown' : pct >= 100 ? 'full' : Number.isFinite(warningPct) && pct >= warningPct ? 'warning' : 'ok';

		const lastAudit = await ctx.db.query(
			`select id::int as id, at, actor_name, action, entity, entity_id, description
			 from audit_log order by at desc, id desc limit 10`
		);

		return {
			total: byState.reduce((sum, r) => sum + r.count, 0),
			byState,
			byHolder,
			bySubjectType,
			byRegion,
			superuser: {
				count: onSuperuser,
				limit: Number.isFinite(limit) ? limit : null,
				pct,
				warningPct: Number.isFinite(warningPct) ? warningPct : null,
				level
			},
			reps: totals?.reps ?? 0,
			cohorts: totals?.cohorts ?? 0,
			lastImports: await lastImports(ctx, 5),
			lastAudit
		};
	}
};
