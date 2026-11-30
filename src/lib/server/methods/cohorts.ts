// cohorts.* methods: batches sent to the robot for cleaning. A batch is created by an import with
// the purpose 'cleaning'; the answer of the robot arrives by an import with the purpose 'robot_result'.
import type { Ctx, MethodMap } from '../context.ts';
import { AppError } from '../errors.ts';

const COUNTS = `
	(select count(*)::int from cohort_members m where m.cohort_id = co.id) as sent,
	(select count(*)::int from cohort_members m where m.cohort_id = co.id and m.robot_outcome = 'owned') as owned,
	(select count(*)::int from cohort_members m where m.cohort_id = co.id and m.robot_outcome = 'other_owner') as other_owner,
	(select count(*)::int from cohort_members m where m.cohort_id = co.id and m.robot_outcome = 'missing_in_siebel') as missing,
	(select count(*)::int from cohort_members m where m.cohort_id = co.id and m.robot_outcome is null) as no_answer,
	-- Still held by us on the protective login, and how many of those can still be extended.
	(select count(*)::int from cohort_members m join companies c on c.ico = m.ico
		where m.cohort_id = co.id and c.state = 'superuser' and c.holder_type = 'superuser') as held,
	(select count(*)::int from cohort_members m join companies c on c.ico = m.ico
		where m.cohort_id = co.id and c.state = 'superuser' and c.holder_type = 'superuser' and c.ownership_extended_on is null) as extendable,
	(select min(c.ownership_ends_on) from cohort_members m join companies c on c.ico = m.ico
		where m.cohort_id = co.id and c.state = 'superuser' and c.holder_type = 'superuser') as first_end_on`;

const COLUMNS = `co.id, co.code as name, co.status, co.sent_on, co.result_on, co.created_at, ${COUNTS}`;

function cohortId(args: any): number {
	const id = Math.floor(Number(args?.id));
	if (!Number.isInteger(id) || id < 1) throw new AppError('cohort_id_invalid', 'Chybí číslo dávky.');
	return id;
}

export const methods: MethodMap = {
	/** All batches, newest first, each with its counts. */
	'cohorts.list': async (ctx: Ctx) => {
		const rows = await ctx.db.query(`select ${COLUMNS} from cohorts co order by co.created_at desc, co.id desc limit 200`);
		const reserve = Math.floor(Number((await ctx.db.one<{ value: unknown }>(`select value from settings where key = 'ownership.return_reserve_days'`))?.value ?? 0));
		return { rows, reserveDays: Number.isFinite(reserve) ? reserve : 0 };
	},

	/** One batch: counts, the imports that fed it and the files of returned statuses made for it. args: { id } */
	'cohorts.get': async (ctx: Ctx, args) => {
		const id = cohortId(args);
		const cohort = await ctx.db.one(`select ${COLUMNS} from cohorts co where co.id = $1`, [id]);
		if (!cohort) throw new AppError('cohort_not_found', `Dávka č. ${id} neexistuje.`, 404);
		const imports = await ctx.db.query(
			`select id::int as id, filename, purpose, status, created_at, applied_at, created_by_name,
				coalesce(rows_new, 0) + coalesce(rows_update, 0) as rows
			 from imports where cohort_id = $1 order by id`,
			[id]
		);
		const files = await ctx.db.query(
			`select id::int as id, created_at, created_by_name, total, extend_count, blank_count, confirmed_at, extended_count, cancelled_at
			 from status_returns where cohort_id = $1 order by id desc`,
			[id]
		);
		const reserve = Math.floor(Number((await ctx.db.one<{ value: unknown }>(`select value from settings where key = 'ownership.return_reserve_days'`))?.value ?? 0));
		return { cohort, imports, files, reserveDays: Number.isFinite(reserve) ? reserve : 0 };
	}
};
