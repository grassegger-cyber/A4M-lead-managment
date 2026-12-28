// cohorts.* methods: batches (várky) of IČO for the robot of the operator.
// A batch is made either by an import of a file that was already sent (origin 'import'), or in the
// application from a filter of the IČO list (origin 'filter'). The second one is assembled first
// (status 'draft': ARES, operator, removing IČO), then its request file is downloaded and the batch
// is marked as sent. The answer of the robot arrives by an import with the purpose 'robot_result'.
// During the protection Thomas marks IČO taken from the protective user, chooses the final status
// of each IČO and sends the file of statuses (returns.*).
import type { Ctx, MethodMap } from '../context.ts';
import { inTransaction } from '../context.ts';
import { AppError } from '../errors.ts';
import { audit } from '../companies-core.ts';
import { clampPageSize, getSetting } from '../settings-core.ts';
import { buildWhere, parseFilter } from './companies.ts';
import { czechToday } from './imports.ts';
import { ARES_BATCH } from '../ares.ts';
import { phonesToCheckSql, verifyInAres, verifyOperators } from '../verify.ts';
import { parseIco } from '../../ico.ts';
import { FINAL_STATUSES, isFinalStatus } from '../../states.ts';

/** IČO held by us on the protective user (the state the file of statuses is about). */
const HELD = `c.state = 'superuser' and c.holder_type = 'superuser'`;
/** An IČO that has a Vodafone number (verified operator). */
const HAS_VODAFONE = `exists (select 1 from company_phones vp where vp.ico = c.ico and vp.operator = 'VF')`;
const HAS_PHONE = `exists (select 1 from company_phones hp where hp.ico = c.ico)`;
/**
 * Members (alias pm) whose phone numbers the operator check covers. While the batch is assembled
 * it is everyone; once it went to the robot only the IČO the robot answered ANO or "doplň do
 * Siebelu" (an IČO with NE is not ours, paying for its operator makes no sense).
 */
const operatorScope = (cohort: { status: string }) =>
	cohort.status === 'draft' ? 'true' : `pm.robot_outcome in ('owned', 'missing_in_siebel')`;

const COUNTS = `
	(select count(*)::int from cohort_members m where m.cohort_id = co.id) as sent,
	(select count(*)::int from cohort_members m where m.cohort_id = co.id and m.robot_outcome = 'owned') as owned,
	(select count(*)::int from cohort_members m where m.cohort_id = co.id and m.robot_outcome = 'other_owner') as other_owner,
	(select count(*)::int from cohort_members m where m.cohort_id = co.id and m.robot_outcome = 'missing_in_siebel') as missing,
	(select count(*)::int from cohort_members m where m.cohort_id = co.id and m.robot_outcome is null) as no_answer,
	(select count(*)::int from cohort_members m where m.cohort_id = co.id and m.removed_on is not null) as removed,
	(select count(*)::int from cohort_members m where m.cohort_id = co.id and m.status_sent_on is not null) as returned,
	(select count(*)::int from cohort_members m join companies c on c.ico = m.ico
		where m.cohort_id = co.id and ${HELD} and c.cohort_id = co.id) as held,
	(select count(*)::int from cohort_members m join companies c on c.ico = m.ico
		where m.cohort_id = co.id and ${HELD} and c.cohort_id = co.id and c.ownership_extended_on is null) as extendable,
	(select count(*)::int from cohort_members m join companies c on c.ico = m.ico
		where m.cohort_id = co.id and ${HELD} and c.cohort_id = co.id and m.planned_status is not null) as with_status,
	(select min(c.ownership_ends_on) from cohort_members m join companies c on c.ico = m.ico
		where m.cohort_id = co.id and ${HELD} and c.cohort_id = co.id) as first_end_on`;

const COLUMNS = `co.id, co.code as name, co.status, co.origin, co.note, co.sent_on, co.result_on, co.created_at, ${COUNTS}`;

interface CohortRow {
	id: number;
	name: string;
	status: string;
	origin: string;
	sent: number;
	held: number;
	no_answer: number;
	result_on: string | null;
	first_end_on: string | null;
}

/** Where the batch is: assembling, waiting for the robot, under protection, finished. */
function phase(row: CohortRow): 'draft' | 'waiting' | 'protection' | 'done' {
	if (row.status === 'draft') return 'draft';
	if (row.held > 0) return 'protection';
	if (!row.result_on && row.no_answer === row.sent) return 'waiting';
	return 'done';
}

function cohortId(args: any): number {
	const id = Math.floor(Number(args?.id));
	if (!Number.isInteger(id) || id < 1) throw new AppError('cohort_id_invalid', 'Chybí číslo várky.');
	return id;
}

function cohortName(value: unknown): string {
	const name = String(value ?? '').trim().slice(0, 80);
	if (!name) throw new AppError('cohort_name_missing', 'Zadejte název várky.');
	return name;
}

function isoDate(value: unknown, what: string): string {
	if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(value))) {
		throw new AppError('date_invalid', `Neplatné datum: ${what}.`);
	}
	return value;
}

function icoList(value: unknown): string[] {
	if (!Array.isArray(value) || !value.length) throw new AppError('icos_missing', 'Vyberte aspoň jedno IČO.');
	if (value.length > 50_000) throw new AppError('icos_too_many', 'Příliš mnoho IČO najednou.');
	const out = new Set<string>();
	for (const item of value) {
		const parsed = parseIco(String(item ?? ''));
		if (!parsed.ok) throw new AppError('ico_invalid', `Neplatné IČO: ${String(item).slice(0, 20)}.`);
		out.add(parsed.ico);
	}
	return [...out];
}

async function readCohort(ctx: Ctx, id: number, lock = false): Promise<CohortRow & Record<string, unknown>> {
	const row = await ctx.db.one<CohortRow & Record<string, unknown>>(
		`select ${COLUMNS} from cohorts co where co.id = $1${lock ? ' for update' : ''}`,
		[id]
	);
	if (!row) throw new AppError('cohort_not_found', `Várka č. ${id} neexistuje.`, 404);
	return row;
}

async function requireDraft(ctx: Ctx, id: number): Promise<CohortRow & Record<string, unknown>> {
	const cohort = await readCohort(ctx, id, true);
	if (cohort.status !== 'draft') {
		throw new AppError('cohort_not_draft', 'Várka už byla odeslána robotovi, její složení nejde měnit.', 409);
	}
	return cohort;
}

async function settingOr<T>(ctx: Ctx, key: string, fallback: T): Promise<T> {
	try {
		const value = await getSetting<T>(ctx.db, key);
		return value ?? fallback;
	} catch {
		return fallback;
	}
}

async function reserveDays(ctx: Ctx): Promise<number> {
	const n = Math.floor(Number(await settingOr(ctx, 'ownership.return_reserve_days', 0)));
	return Number.isFinite(n) && n >= 0 ? n : 0;
}

async function sendableStates(ctx: Ctx): Promise<string[]> {
	const value = await settingOr<unknown>(ctx, 'batch.sendable_states', null);
	return Array.isArray(value) ? value.map(String) : ['v_poolu', 'robot_ne', 'vraceno', 'neni_v_siebelu'];
}

// ---------- members ----------
const MEMBER_VIEWS = [
	'all',
	'owned',
	'other_owner',
	'missing',
	'no_answer',
	'held',
	'removed',
	'with_status',
	'without_status',
	'returned',
	'inactive',
	'vodafone',
	'no_phone'
] as const;
type MemberView = (typeof MEMBER_VIEWS)[number];

const VIEW_SQL: Record<MemberView, string> = {
	all: 'true',
	owned: `m.robot_outcome = 'owned'`,
	other_owner: `m.robot_outcome = 'other_owner'`,
	missing: `m.robot_outcome = 'missing_in_siebel'`,
	no_answer: 'm.robot_outcome is null',
	held: `${HELD} and c.cohort_id = m.cohort_id`,
	removed: 'm.removed_on is not null',
	with_status: `${HELD} and c.cohort_id = m.cohort_id and m.planned_status is not null`,
	without_status: `${HELD} and c.cohort_id = m.cohort_id and m.planned_status is null`,
	returned: 'm.status_sent_on is not null',
	inactive: `(c.state = 'neaktivni_ico' or c.ico_valid is false)`,
	vodafone: HAS_VODAFONE,
	no_phone: `not ${HAS_PHONE}`
};

function memberView(value: unknown): MemberView {
	if (value === undefined || value === null || value === '') return 'all';
	if (!(MEMBER_VIEWS as readonly unknown[]).includes(value)) throw new AppError('view_invalid', 'Neznámý pohled na várku.');
	return value as MemberView;
}

const MEMBER_SORT: Record<string, string> = {
	ico: 'm.ico',
	name: 'c.name_search',
	state: 'c.state',
	outcome: 'm.robot_outcome',
	status: 'm.planned_status',
	region: 'c.region_name',
	ends: 'c.ownership_ends_on'
};

export const methods: MethodMap = {
	/** All batches, newest first, each with its counts and phase; plus the reserve before a deadline. */
	'cohorts.list': async (ctx: Ctx) => {
		const rows = await ctx.db.query<CohortRow>(`select ${COLUMNS} from cohorts co order by co.created_at desc, co.id desc limit 300`);
		return { rows: rows.map((row) => ({ ...row, phase: phase(row) })), reserveDays: await reserveDays(ctx), today: czechToday(ctx.now()) };
	},

	/** One batch with its counts, phase, the checks it still needs, imports and files of statuses. args: { id } */
	'cohorts.get': async (ctx: Ctx, args) => {
		const id = cohortId(args);
		const cohort = await readCohort(ctx, id);
		const aresMaxAge = Math.floor(Number(await settingOr(ctx, 'ares.max_age_days', 30)));
		const aresCutoff = new Date(ctx.now().getTime() - aresMaxAge * 86_400_000).toISOString();
		const phoneCheck = await phonesToCheckSql(ctx);
		const sendable = await sendableStates(ctx);
		const checks = await ctx.db.one<Record<string, number>>(
			`select
				(count(*) filter (where c.ico_verified_at is null or c.ico_verified_at < $2::timestamptz))::int as ares_due,
				(count(*) filter (where c.state = 'neaktivni_ico' or c.ico_valid is false))::int as inactive,
				(count(*) filter (where ${HAS_VODAFONE}))::int as vodafone,
				(count(*) filter (where not ${HAS_PHONE}))::int as no_phone,
				(count(*) filter (where not (c.state = any($3::text[])) and not (c.state = 'u_robota_ocisteni' and c.cohort_id = m.cohort_id)))::int as not_sendable,
				(select count(*)::int from company_phones p join cohort_members pm on pm.ico = p.ico
					where pm.cohort_id = $1 and ${operatorScope(cohort)} and ${phoneCheck.condition}) as operator_due,
				(select count(*)::int from cohort_members pm where pm.cohort_id = $1 and ${operatorScope(cohort)}) as operator_icos,
				(select count(*)::int from cohort_members pm where pm.cohort_id = $1 and ${operatorScope(cohort)}
					and not exists (select 1 from company_phones p where p.ico = pm.ico and p.phone ~ '^\\+420[67][0-9]{8}$')) as operator_no_mobile
			 from cohort_members m join companies c on c.ico = m.ico
			 where m.cohort_id = $1`,
			[id, aresCutoff, sendable]
		);
		const imports = await ctx.db.query(
			`select id::int as id, filename, purpose, status, created_at, applied_at, created_by_name, rules,
				coalesce(rows_new, 0) + coalesce(rows_update, 0) as rows
			 from imports where cohort_id = $1 order by id`,
			[id]
		);
		const files = await ctx.db.query(
			`select id::int as id, created_at, created_by_name, total, extend_count, blank_count, status_count, confirmed_at,
				extended_count, returned_count, cancelled_at
			 from status_returns where cohort_id = $1 order by id desc`,
			[id]
		);
		const price = Number(await settingOr(ctx, 'checkmobi.price_per_lookup', 0));
		const currency = String(await settingOr(ctx, 'checkmobi.currency', ''));
		return {
			cohort: { ...cohort, phase: phase(cohort) },
			checks: { ...checks, aresMaxAgeDays: aresMaxAge, operatorMaxAgeDays: phoneCheck.maxAgeDays, pricePerLookup: price, currency },
			imports,
			files,
			reserveDays: await reserveDays(ctx),
			today: czechToday(ctx.now())
		};
	},

	/**
	 * Members of a batch, one page. args: { id, view?, search?, sort?: { key, dir }, page?, pageSize? }
	 * → { rows, total, page, pageSize }
	 */
	'cohorts.members': async (ctx: Ctx, args) => {
		const id = cohortId(args);
		const view = memberView(args?.view);
		const params: unknown[] = [id];
		const conditions = ['m.cohort_id = $1', VIEW_SQL[view]];
		const search = typeof args?.search === 'string' ? args.search.trim().slice(0, 100) : '';
		if (search) {
			const digits = search.replace(/\s/g, '');
			params.push(/^\d+$/.test(digits) ? `${digits}%` : `%${search}%`);
			conditions.push(/^\d+$/.test(digits) ? `m.ico like $${params.length}` : `c.name_search like search_norm($${params.length})`);
		}
		const where = conditions.join(' and ');
		const total = (await ctx.db.one<{ n: number }>(
			`select count(*)::int as n from cohort_members m join companies c on c.ico = m.ico where ${where}`,
			params
		))!.n;
		const pageSize = await clampPageSize(ctx.db, args?.pageSize, 100);
		const pages = Math.max(1, Math.ceil(total / pageSize));
		const requested = Math.floor(Number(args?.page));
		const page = Math.min(pages, Number.isFinite(requested) && requested >= 1 ? requested : 1);
		const s = (args?.sort && typeof args.sort === 'object' ? args.sort : {}) as { key?: unknown; dir?: unknown };
		const sortKey = typeof s.key === 'string' && Object.hasOwn(MEMBER_SORT, s.key) ? s.key : 'ico';
		const dir = s.dir === 'desc' ? 'desc' : 'asc';
		const order = sortKey === 'ico' ? `m.ico ${dir}` : `${MEMBER_SORT[sortKey]} ${dir} nulls last, m.ico`;
		const rows = await ctx.db.query(
			`select m.ico, c.name, c.subject_type, c.region_name, c.district_name, c.state, c.cohort_id = m.cohort_id as current_batch,
				c.ico_valid, c.ares_note, c.ownership_ends_on, c.ownership_extended_on,
				m.robot_outcome, m.result_at, m.removed_on, m.removed_note, m.planned_status, m.status_sent_on,
				ph.phone, ph.operator, ph.contact_name, coalesce(ph.phone_count, 0) as phone_count, coalesce(ph.vodafone, false) as vodafone
			 from cohort_members m
			 join companies c on c.ico = m.ico
			 left join lateral (
				select (array_agg(p.phone order by p.is_primary desc, p.id))[1] as phone,
					(array_agg(p.operator order by p.is_primary desc, p.id))[1] as operator,
					(array_agg(p.contact_name order by p.is_primary desc, p.id))[1] as contact_name,
					count(*)::int as phone_count, bool_or(p.operator = 'VF') as vodafone
				from company_phones p where p.ico = m.ico
			 ) ph on true
			 where ${where}
			 order by ${order}
			 limit $${params.length + 1} offset $${params.length + 2}`,
			[...params, pageSize, (page - 1) * pageSize]
		);
		return { rows, total, page, pageSize, view };
	},

	/** All IČO of one view of a batch (for "select all" and for an export). args: { id, view } */
	'cohorts.memberIcos': async (ctx: Ctx, args) => {
		const id = cohortId(args);
		const view = memberView(args?.view);
		const rows = await ctx.db.query<{ ico: string }>(
			`select m.ico from cohort_members m join companies c on c.ico = m.ico where m.cohort_id = $1 and ${VIEW_SQL[view]} order by m.ico`,
			[id]
		);
		return { icos: rows.map((r) => r.ico) };
	},

	/**
	 * New batch from the filter of the IČO list. Only IČO in a state from batch.sendable_states join;
	 * the others are counted as skipped. args: { name, note?, search?, filter? } → { id, added, skipped }
	 */
	'cohorts.createFromFilter': async (ctx: Ctx, args) => {
		const name = cohortName(args?.name);
		const note = typeof args?.note === 'string' ? args.note.trim().slice(0, 500) || null : null;
		const filter = parseFilter(args);
		const where = buildWhere(filter);
		const sendable = await sendableStates(ctx);
		const maxSize = Math.floor(Number(await settingOr(ctx, 'batch.max_size', 20000)));
		return inTransaction(ctx, async (tx) => {
			if (await tx.db.one('select 1 from cohorts where code = $1', [name])) {
				throw new AppError('cohort_name_taken', `Várka s názvem „${name}“ už existuje. Zvolte jiný název.`, 409);
			}
			const n = where.params.length;
			const counts = (await tx.db.one<{ total: number; usable: number }>(
				`select count(*)::int as total, (count(*) filter (where c.state = any($${n + 1}::text[])))::int as usable
				 from companies c ${where.sql}`,
				[...where.params, sendable]
			))!;
			if (!counts.usable) {
				throw new AppError('cohort_empty', 'Ve výběru není žádné IČO, které by šlo poslat robotovi (všechna jsou v jiném stavu).');
			}
			if (counts.usable > maxSize) {
				throw new AppError('cohort_too_large', `Výběr má ${counts.usable} IČO, várka smí mít nejvýše ${maxSize} (Nastavení → Várky).`);
			}
			const cohort = (await tx.db.one<{ id: number }>(
				`insert into cohorts (code, status, origin, note, filter, created_by, created_at)
				 values ($1, 'draft', 'filter', $2, $3::jsonb, $4, $5) returning id`,
				[name, note, JSON.stringify({ search: filter.search, filter: args?.filter ?? {} }), tx.actor.id, tx.now()]
			))!;
			const id = Number(cohort.id);
			const added = await tx.db.run(
				`insert into cohort_members (cohort_id, ico, added_at, state_before)
				 select $${n + 1}, c.ico, $${n + 2}, c.state from companies c
				 ${where.sql ? `${where.sql} and` : 'where'} c.state = any($${n + 3}::text[])`,
				[...where.params, id, tx.now(), sendable]
			);
			await audit(tx, 'cohort.created_from_filter', {
				entity: 'cohort',
				entityId: id,
				description: `Várka „${name}“ sestavena z výběru: ${added} IČO (${counts.total - counts.usable} přeskočeno kvůli stavu)`,
				details: { rows: added, skipped: counts.total - counts.usable }
			});
			return { id, added, skipped: counts.total - counts.usable };
		});
	},

	/**
	 * args: { id, name?, note?, resultOn? } → { ok, moved }. resultOn corrects the day the answer of the
	 * robot came back: the protection of the IČO that count from the old day moves by the same number of
	 * days (an IČO with its own start of ownership stays).
	 */
	'cohorts.update': async (ctx: Ctx, args) => {
		const id = cohortId(args);
		return inTransaction(ctx, async (tx) => {
			const cohort = await readCohort(tx, id, true);
			const name = args?.name === undefined ? cohort.name : cohortName(args.name);
			const note = args?.note === undefined ? (cohort.note as string | null) : String(args.note ?? '').trim().slice(0, 500) || null;
			if (name !== cohort.name && (await tx.db.one('select 1 from cohorts where code = $1 and id <> $2', [name, id]))) {
				throw new AppError('cohort_name_taken', `Várka s názvem „${name}“ už existuje.`, 409);
			}
			await tx.db.run('update cohorts set code = $2, note = $3 where id = $1', [id, name, note]);
			await tx.db.run('update imports set cohort_name = $2 where cohort_id = $1', [id, name]);
			if (name !== cohort.name || args?.resultOn === undefined) {
				await audit(tx, 'cohort.renamed', { entity: 'cohort', entityId: id, description: `Várka č. ${id}: „${cohort.name}“ → „${name}“` });
			}
			let moved = 0;
			if (args?.resultOn !== undefined && args.resultOn !== cohort.result_on) {
				const day = isoDate(args.resultOn, 'den, kdy se výsledek vrátil');
				if (!cohort.result_on) throw new AppError('no_result', 'Várka ještě nemá výsledek z robota. Den se zadává při jeho nahrání.', 409);
				if (day > czechToday(tx.now())) throw new AppError('result_on_future', 'Datum, kdy se výsledek vrátil, nemůže být v budoucnosti.');
				if (cohort.sent_on && day < cohort.sent_on) {
					throw new AppError('result_before_sent', 'Výsledek se nemohl vrátit dřív, než várka odešla robotovi.');
				}
				moved = await tx.db.run(
					`update companies c set owned_from = $3::date, ownership_ends_on = c.ownership_ends_on + ($3::date - $2::date)
					 from cohort_members m
					 where m.cohort_id = $1 and m.robot_outcome = 'owned' and c.ico = m.ico and ${HELD}
						and c.cohort_id = m.cohort_id and c.owned_from = $2::date`,
					[id, cohort.result_on, day]
				);
				await tx.db.run('update cohorts set result_on = $2::date, day_zero_on = $2::date where id = $1', [id, day]);
				await audit(tx, 'cohort.result_day_changed', {
					entity: 'cohort',
					entityId: id,
					description: `Várka „${name}“: den výsledku z robota ${cohort.result_on} → ${day}, konec ochrany posunut u ${moved} IČO`,
					details: { from: cohort.result_on, to: day, rows: moved }
				});
			}
			return { ok: true, moved };
		});
	},

	/** A batch that was never sent can be thrown away. args: { id } */
	'cohorts.delete': async (ctx: Ctx, args) => {
		const id = cohortId(args);
		return inTransaction(ctx, async (tx) => {
			const cohort = await requireDraft(tx, id);
			await tx.db.run('delete from cohort_members where cohort_id = $1', [id]);
			await tx.db.run('delete from cohorts where id = $1', [id]);
			await audit(tx, 'cohort.deleted', { entity: 'cohort', entityId: id, description: `Rozpracovaná várka „${cohort.name}“ smazána` });
			return { ok: true };
		});
	},

	/**
	 * Removes IČO from a batch that was not sent yet.
	 * args: { id, icos } or { id, view: 'inactive' | 'vodafone' | 'no_phone' | 'not_sendable' } → { removed }
	 */
	'cohorts.removeMembers': async (ctx: Ctx, args) => {
		const id = cohortId(args);
		return inTransaction(ctx, async (tx) => {
			await requireDraft(tx, id);
			let removed: number;
			if (args?.view !== undefined) {
				const sendable = await sendableStates(tx);
				const condition =
					args.view === 'not_sendable'
						? 'not (c.state = any($2::text[]))'
						: args.view === 'inactive' || args.view === 'vodafone' || args.view === 'no_phone'
							? VIEW_SQL[args.view as MemberView]
							: null;
				if (!condition) throw new AppError('view_invalid', 'Neznámá skupina IČO.');
				removed = await tx.db.run(
					`delete from cohort_members m using companies c where m.cohort_id = $1 and c.ico = m.ico and ${condition}`,
					args.view === 'not_sendable' ? [id, sendable] : [id]
				);
			} else {
				removed = await tx.db.run('delete from cohort_members where cohort_id = $1 and ico = any($2::char(8)[])', [id, icoList(args?.icos)]);
			}
			await audit(tx, 'cohort.members_removed', {
				entity: 'cohort',
				entityId: id,
				description: `Z várky č. ${id} vyřazeno ${removed} IČO`,
				details: { rows: removed, view: args?.view ?? null }
			});
			return { removed };
		});
	},

	/**
	 * ARES for the next members that were not checked within ares.max_age_days (at most one
	 * ARES request of 100 IČO per call). args: { id } → { ...summary, remaining }
	 */
	'cohorts.aresNext': async (ctx: Ctx, args) => {
		const id = cohortId(args);
		await readCohort(ctx, id);
		const maxAge = Math.floor(Number(await settingOr(ctx, 'ares.max_age_days', 30)));
		const cutoff = new Date(ctx.now().getTime() - maxAge * 86_400_000).toISOString();
		const due = `m.cohort_id = $1 and (c.ico_verified_at is null or c.ico_verified_at < $2::timestamptz)`;
		const next = await ctx.db.query<{ ico: string }>(
			`select m.ico from cohort_members m join companies c on c.ico = m.ico where ${due} order by m.ico limit ${ARES_BATCH}`,
			[id, cutoff]
		);
		const summary = await inTransaction(ctx, (tx) => verifyInAres(tx, next.map((r) => r.ico)));
		const remaining = (await ctx.db.one<{ n: number }>(
			`select count(*)::int as n from cohort_members m join companies c on c.ico = m.ico where ${due}`,
			[id, cutoff]
		))!.n;
		if (summary.checked) {
			await audit(ctx, 'ares.checked', {
				entity: 'cohort',
				entityId: id,
				description: `ARES u várky č. ${id}: ověřeno ${summary.checked} IČO, aktivních ${summary.active}, neaktivních ${summary.inactive}`,
				details: { ...summary }
			});
		}
		// Nothing could be checked although something is due: stop the loop in the browser.
		return { ...summary, remaining: summary.checked ? remaining : 0 };
	},

	/**
	 * Operator (CheckMobi) for the next phone numbers of the members that need it. Costs credit:
	 * the browser asks for a confirmation of the count first. The browser passes the last phone id
	 * it got back, so a number that failed is not asked again in the same run (no double charge).
	 * args: { id, afterId?, limit? } → { ...summary, lastId, remaining }
	 */
	'cohorts.operatorNext': async (ctx: Ctx, args) => {
		const id = cohortId(args);
		const cohort = await readCohort(ctx, id);
		const limit = Math.min(60, Math.max(1, Math.floor(Number(args?.limit ?? 30)) || 30));
		const afterId = Math.max(0, Math.floor(Number(args?.afterId ?? 0)) || 0);
		const check = await phonesToCheckSql(ctx);
		const due = `pm.cohort_id = $1 and p.id > $2 and ${operatorScope(cohort)} and ${check.condition}`;
		const next = await ctx.db.query<{ id: number }>(
			`select p.id::int as id from company_phones p join cohort_members pm on pm.ico = p.ico where ${due} order by p.id limit ${limit}`,
			[id, afterId]
		);
		// No transaction: the lookups are paced, every stored answer stands on its own.
		const summary = await verifyOperators(ctx, next.map((r) => r.id));
		// Stopped early (credit, key): start the next run from the beginning; answered numbers are no longer due.
		const lastId = summary.stopped ? afterId : next.length ? next[next.length - 1].id : afterId;
		const remaining = next.length
			? (await ctx.db.one<{ n: number }>(
					`select count(*)::int as n from company_phones p join cohort_members pm on pm.ico = p.ico where ${due}`,
					[id, lastId]
				))!.n
			: 0;
		return { ...summary, lastId, remaining: summary.stopped ? 0 : remaining };
	},

	/**
	 * Content of the request file for the robot: every member that may go to the robot.
	 * args: { id } → { filename, sheet, icoHeader, loginHeader, login, icos }
	 */
	'cohorts.requestFile': async (ctx: Ctx, args) => {
		const id = cohortId(args);
		const cohort = await readCohort(ctx, id);
		const file = (await settingOr<Record<string, unknown> | null>(ctx, 'batch.request_file', null)) ?? {};
		const login = String(await getSetting(ctx.db, 'import.robot_owner_login')).trim();
		if (!login) throw new AppError('setting_invalid', 'V nastavení importu chybí ochranný user.', 500);
		const sendable = await sendableStates(ctx);
		const rows = await ctx.db.query<{ ico: string }>(
			`select m.ico from cohort_members m join companies c on c.ico = m.ico
			 where m.cohort_id = $1 and (c.state = any($2::text[]) or (c.state = 'u_robota_ocisteni' and c.cohort_id = m.cohort_id))
			 order by m.ico`,
			[id, sendable]
		);
		if (!rows.length) throw new AppError('cohort_empty', 'Ve várce není žádné IČO, které by šlo poslat robotovi.');
		await audit(ctx, 'cohort.request_file', {
			entity: 'cohort',
			entityId: id,
			description: `Soubor na očištění pro várku „${cohort.name}“: ${rows.length} IČO`,
			details: { rows: rows.length }
		});
		return {
			filename: String(file.filename ?? 'newRequests_Potencial_nerozpoznane.xlsx'),
			sheet: String(file.sheet ?? 'requests'),
			icoHeader: String(file.ico_header ?? 'ICO'),
			loginHeader: String(file.login_header ?? 'LOGIN'),
			login,
			icos: rows.map((r) => r.ico)
		};
	},

	/**
	 * The request file went to the robot: the members wait for its answer. Members that cannot go
	 * (meanwhile inactive, …) leave the batch. args: { id, sentOn } → { sent, left }
	 */
	'cohorts.markSent': async (ctx: Ctx, args) => {
		const id = cohortId(args);
		const sentOn = isoDate(args?.sentOn, 'den odeslání');
		if (sentOn > czechToday(ctx.now())) throw new AppError('date_future', 'Den odeslání nemůže být v budoucnosti.');
		return inTransaction(ctx, async (tx) => {
			const cohort = await requireDraft(tx, id);
			const sendable = await sendableStates(tx);
			const left = await tx.db.run(
				`delete from cohort_members m using companies c where m.cohort_id = $1 and c.ico = m.ico and not (c.state = any($2::text[]))`,
				[id, sendable]
			);
			const sent = await tx.db.run(
				`with l as (
					select c.ico, c.state as from_state,
						case when c.holder_login is null then c.holder_type else c.holder_type || ':' || c.holder_login end as holder
					from cohort_members m join companies c on c.ico = m.ico
					where m.cohort_id = $1
					for update of c
				), u as (
					update companies c set state = 'u_robota_ocisteni', cohort_id = $1 from l where c.ico = l.ico returning c.ico
				)
				insert into company_state_history
					(ico, at, from_state, to_state, from_holder, to_holder, reason_code, note, cohort_id, source, actor_id, actor_name)
				select l.ico, $2, l.from_state, 'u_robota_ocisteni', l.holder, l.holder, 'batch_sent', $3, $1, 'batch', $4, $5
				from l join u on u.ico = l.ico`,
				[id, tx.now(), `Várka „${cohort.name}“`, tx.actor.id, tx.actor.name]
			);
			if (!sent) throw new AppError('cohort_empty', 'Ve várce nezbylo žádné IČO, které by šlo poslat robotovi.', 409);
			await tx.db.run(`update cohorts set status = 'at_robot', sent_on = $2::date where id = $1`, [id, sentOn]);
			await audit(tx, 'cohort.sent', {
				entity: 'cohort',
				entityId: id,
				description: `Várka „${cohort.name}“ odeslána robotovi ${sentOn}: ${sent} IČO${left ? `, ${left} vyřazeno kvůli stavu` : ''}`,
				details: { rows: sent, left }
			});
			return { sent, left };
		});
	},

	/**
	 * IČO taken from the protective user (Thomas learns it by e-mail). They leave the protection
	 * and never get a status in the file. args: { id, icos, removedOn, note? } → { marked }
	 */
	'cohorts.markRemoved': async (ctx: Ctx, args) => {
		const id = cohortId(args);
		const icos = icoList(args?.icos);
		const removedOn = isoDate(args?.removedOn, 'den odebrání');
		const note = typeof args?.note === 'string' ? args.note.trim().slice(0, 500) || null : null;
		return inTransaction(ctx, async (tx) => {
			const cohort = await readCohort(tx, id);
			const marked = await tx.db.run(
				`with l as (
					select c.ico, c.holder_type, c.holder_login from cohort_members m join companies c on c.ico = m.ico
					where m.cohort_id = $1 and m.ico = any($2::char(8)[]) and ${HELD} and c.cohort_id = m.cohort_id
					for update of c
				), u as (
					update companies c set state = 'odebrano', holder_type = 'jiny_partner', holder_login = null, state_verified_at = $3
					from l where c.ico = l.ico returning c.ico
				), mm as (
					update cohort_members m set removed_on = $4::date, removed_note = $5
					from u where m.cohort_id = $1 and m.ico = u.ico returning m.ico
				)
				insert into company_state_history
					(ico, at, from_state, to_state, from_holder, to_holder, reason_code, note, cohort_id, source, actor_id, actor_name)
				select l.ico, $3, 'superuser', 'odebrano',
					case when l.holder_login is null then l.holder_type else l.holder_type || ':' || l.holder_login end, 'jiny_partner',
					'removed_from_protection', $5, $1, 'manual', $6, $7
				from l join mm on mm.ico = l.ico`,
				[id, icos, tx.now(), removedOn, note, tx.actor.id, tx.actor.name]
			);
			if (!marked) throw new AppError('nothing_marked', 'Žádné z vybraných IČO není na ochranném userovi z této várky.', 409);
			await audit(tx, 'cohort.removed_from_protection', {
				entity: 'cohort',
				entityId: id,
				description: `Várka „${cohort.name}“: ${marked} IČO odebráno z ochranného usera (${removedOn})`,
				details: { rows: marked, note }
			});
			return { marked };
		});
	},

	/** Undo of a mistaken mark: the IČO is back on the protective user. args: { id, ico } */
	'cohorts.undoRemoved': async (ctx: Ctx, args) => {
		const id = cohortId(args);
		const [ico] = icoList([args?.ico]);
		const login = String(await getSetting(ctx.db, 'import.robot_owner_login')).trim();
		return inTransaction(ctx, async (tx) => {
			const row = await tx.db.one<{ state: string }>(
				`select c.state from cohort_members m join companies c on c.ico = m.ico
				 where m.cohort_id = $1 and m.ico = $2 and m.removed_on is not null and c.cohort_id = m.cohort_id for update of c`,
				[id, ico]
			);
			if (!row || row.state !== 'odebrano') throw new AppError('not_removed', 'IČO není u této várky označené jako odebrané.', 409);
			await tx.db.run(
				`update companies set state = 'superuser', holder_type = 'superuser', holder_login = $2 where ico = $1`,
				[ico, login]
			);
			await tx.db.run('update cohort_members set removed_on = null, removed_note = null where cohort_id = $1 and ico = $2', [id, ico]);
			await tx.db.run(
				`insert into company_state_history
					(ico, at, from_state, to_state, from_holder, to_holder, reason_code, cohort_id, source, actor_id, actor_name)
				 values ($1, $2, 'odebrano', 'superuser', 'jiny_partner', $3, 'removed_mark_undone', $4, 'manual', $5, $6)`,
				[ico, tx.now(), `superuser:${login}`, id, tx.actor.id, tx.actor.name]
			);
			await audit(tx, 'cohort.removed_mark_undone', { entity: 'company', entityId: ico, description: `IČO ${ico}: zrušeno označení „Odebráno z ochrany“` });
			return { ok: true };
		});
	},

	/**
	 * Status the IČO will get in the next file of statuses (null = none, the file extends it).
	 * args: { id, icos, status } → { updated }
	 */
	'cohorts.setStatus': async (ctx: Ctx, args) => {
		const id = cohortId(args);
		const icos = icoList(args?.icos);
		const status = args?.status === null || args?.status === '' ? null : args?.status;
		if (status !== null && !isFinalStatus(status)) {
			throw new AppError('status_invalid', `Neznámý status. Povolené: ${FINAL_STATUSES.join(', ')}.`);
		}
		return inTransaction(ctx, async (tx) => {
			const updated = await tx.db.run(
				`update cohort_members m set planned_status = $3
				 from companies c
				 where m.cohort_id = $1 and m.ico = any($2::char(8)[]) and c.ico = m.ico and ${HELD} and c.cohort_id = m.cohort_id`,
				[id, icos, status]
			);
			if (!updated) throw new AppError('nothing_updated', 'Status jde nastavit jen u IČO, která z této várky držíme na ochranném userovi.', 409);
			await audit(tx, 'cohort.status_set', {
				entity: 'cohort',
				entityId: id,
				description: `Várka č. ${id}: status ${status ?? '(žádný)'} u ${updated} IČO`,
				details: { rows: updated, status }
			});
			return { updated };
		});
	}
};
