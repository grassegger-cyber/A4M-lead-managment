// raynet.* methods: reading from Raynet CRM (REST API v2) and the only write to it: new leads of a
// batch (raynet.leadsCreateNext, after one confirmation) and one trial lead (raynet.testLead).
// Secrets (Supabase → Edge Functions → Secrets): RAYNET_API_KEY, RAYNET_USERNAME, RAYNET_INSTANCE.
import type { Ctx, MethodMap } from '../context.ts';
import { DEFAULT_SERVICES, inTransaction } from '../context.ts';
import { audit } from '../companies-core.ts';
import { getSetting } from '../settings-core.ts';
import { AppError } from '../errors.ts';

const BASE = 'https://app.raynet.cz/api/v2';
const SECRETS = ['RAYNET_API_KEY', 'RAYNET_USERNAME', 'RAYNET_INSTANCE'] as const;

/** The lists the connection test asks for: one record each. */
const PROBES: { key: string; label: string; path: string }[] = [
	{ key: 'company', label: 'Firmy', path: 'company/' },
	{ key: 'companyWithIco', label: 'Firmy s IČO', path: 'company/?regNumber[NE]=' },
	{ key: 'lead', label: 'Leady', path: 'lead/' },
	{ key: 'businessCase', label: 'Obchodní případy', path: 'businessCase/' },
	{ key: 'phoneCall', label: 'Telefonáty', path: 'phoneCall/' },
	{ key: 'meeting', label: 'Schůzky', path: 'meeting/' },
	{ key: 'email', label: 'E-maily', path: 'email/' },
	{ key: 'task', label: 'Úkoly', path: 'task/' },
	{ key: 'event', label: 'Události', path: 'event/' }
];

function credentials(ctx: Ctx) {
	const services = ctx.services ?? DEFAULT_SERVICES;
	const values = SECRETS.map((name) => services.secret(name)?.trim());
	const missing = SECRETS.filter((_, i) => !values[i]);
	if (missing.length) {
		throw new AppError(
			'raynet_not_configured',
			`Napojení na Raynet není nastavené: v Supabase chybí ${missing.join(', ')} (Edge Functions → Secrets).`,
			503
		);
	}
	const [key, username, instance] = values as string[];
	return {
		services,
		headers: { accept: 'application/json', authorization: `Basic ${btoa(`${username}:${key}`)}`, 'X-Instance-Name': instance }
	};
}

/** Names of the fields of a record, two levels deep; never a value. */
function fieldNames(record: unknown): string[] {
	if (!record || typeof record !== 'object') return [];
	const out: string[] = [];
	for (const [name, value] of Object.entries(record as Record<string, unknown>)) {
		if (value && typeof value === 'object' && !Array.isArray(value)) {
			for (const inner of Object.keys(value as Record<string, unknown>)) out.push(`${name}.${inner}`);
		} else out.push(name);
	}
	return out.sort();
}

/** The lists a run reads, in this order; the companies come first (the others refer to them by id). */
const STEPS = ['company', 'lead', 'businessCase', 'activity'] as const;
type Step = (typeof STEPS)[number];
const PAGE = 1000;

/** IČO as the database keeps it (8 digits), or null when the text is not an IČO. */
function normIco(value: unknown): string | null {
	const digits = String(value ?? '').replace(/\D/g, '');
	if (!digits || digits.length > 8 || /^0+$/.test(digits)) return null;
	return digits.padStart(8, '0');
}

const text = (value: unknown, max = 120): string | null => {
	const s = typeof value === 'string' ? value.trim() : typeof value === 'number' ? String(value) : '';
	return s ? s.slice(0, max) : null;
};
/** "2018-02-20 10:00" or "2018-02-20" as Raynet writes it (Prague time), else null. */
const stamp = (value: unknown): string | null => {
	const m = /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2}))?/.exec(String(value ?? ''));
	return m ? `${m[1]} ${m[2] ?? '00:00'}` : null;
};
const day = (value: unknown): string | null => stamp(value)?.slice(0, 10) ?? null;
const idOf = (value: unknown): number | null => {
	const id = Number((value as { id?: unknown } | null)?.id);
	return Number.isSafeInteger(id) && id > 0 ? id : null;
};

type Row = Record<string, unknown>;

async function fetchPage(ctx: Ctx, step: Step, offset: number): Promise<{ total: number; rows: Row[] }> {
	const { services, headers } = credentials(ctx);
	let response: Response;
	try {
		response = await services.fetch(`${BASE}/${step}/?offset=${offset}&limit=${PAGE}`, { headers });
	} catch {
		throw new AppError('raynet_unavailable', 'Raynet teď neodpovídá. Zkuste to za chvíli znovu.', 503);
	}
	if (response.status === 401) throw new AppError('raynet_unauthorized', 'Raynet odmítl přihlášení (klíč, e-mail nebo název instance).', 503);
	if (response.status === 429) throw new AppError('raynet_limit', 'Denní limit dotazů do Raynetu je vyčerpaný. Zkuste to zítra.', 503);
	if (!response.ok) throw new AppError('raynet_failed', `Raynet vrátil chybu ${response.status}.`, 503);
	const body = (await response.json()) as { totalCount?: number; data?: Row[] };
	return { total: Number(body.totalCount ?? 0), rows: Array.isArray(body.data) ? body.data : [] };
}

async function storePage(ctx: Ctx, step: Step, rows: Row[], runId: string): Promise<void> {
	if (step === 'company') {
		const kept = rows.map((r) => ({ id: Number(r.id), ico: normIco(r.regNumber), r })).filter((x) => x.ico && Number.isSafeInteger(x.id));
		if (!kept.length) return;
		await ctx.db.run(
			`insert into raynet_companies (raynet_id, ico, state, role, owner_name, last_activity_at, bc_open, bc_won, bc_lost, run_id)
			 select t.id, t.ico, t.state, t.role, t.owner, null, 0, 0, 0, $6::timestamptz
			 from unnest($1::bigint[], $2::char(8)[], $3::text[], $4::text[], $5::text[]) as t(id, ico, state, role, owner)
			 on conflict (raynet_id) do update set ico = excluded.ico, state = excluded.state, role = excluded.role,
				owner_name = excluded.owner_name, last_activity_at = null, bc_open = 0, bc_won = 0, bc_lost = 0, run_id = excluded.run_id`,
			[kept.map((x) => x.id), kept.map((x) => x.ico), kept.map((x) => text(x.r.state)), kept.map((x) => text(x.r.role)),
				kept.map((x) => text((x.r.owner as Row | null)?.fullName)), runId]
		);
		return;
	}
	if (step === 'lead') {
		const kept = rows.map((r) => ({ id: Number(r.id), ico: normIco(r.regNumber), r })).filter((x) => x.ico && Number.isSafeInteger(x.id));
		if (!kept.length) return;
		await ctx.db.run(
			`insert into raynet_leads (raynet_id, ico, status, phase, owner_name, contact_source, lead_date, converted_on, last_activity_at, run_id, category, updated_on)
			 select t.id, t.ico, t.status, t.phase, t.owner, t.source, t.lead_date::date, t.converted::date, null, $9::timestamptz, t.category, t.updated::date
			 from unnest($1::bigint[], $2::char(8)[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $10::text[], $11::text[])
				as t(id, ico, status, phase, owner, source, lead_date, converted, category, updated)
			 on conflict (raynet_id) do update set ico = excluded.ico, status = excluded.status, phase = excluded.phase,
				owner_name = excluded.owner_name, contact_source = excluded.contact_source, lead_date = excluded.lead_date,
				converted_on = excluded.converted_on, last_activity_at = null, run_id = excluded.run_id,
				category = excluded.category, updated_on = excluded.updated_on`,
			[kept.map((x) => x.id), kept.map((x) => x.ico),
				kept.map((x) => text((x.r.leadPhase as Row | null)?.status) ?? text(x.r.status)),
				kept.map((x) => text((x.r.leadPhase as Row | null)?.code01)),
				kept.map((x) => text((x.r.owner as Row | null)?.fullName)),
				kept.map((x) => text((x.r.contactSource as Row | null)?.value)),
				kept.map((x) => day(x.r.leadDate)), kept.map((x) => day(x.r.convertDate)), runId,
				kept.map((x) => text((x.r.category as Row | null)?.value)),
				kept.map((x) => day(x.r['rowInfo.updatedAt']) ?? day(x.r['rowInfo.createdAt']) ?? day(x.r.leadDate))]
		);
		return;
	}
	if (step === 'businessCase') {
		const cases = rows.map((r) => ({ id: Number(r.id), company: idOf(r.company), r })).filter((x) => x.company && Number.isSafeInteger(x.id));
		if (cases.length) {
			await ctx.db.run(
				`insert into raynet_cases (raynet_id, company_raynet_id, status, losing_category, closed_on, owner_name, run_id)
				 select t.id, t.company, t.status, t.reason, t.closed::date, t.owner, $7::timestamptz
				 from unnest($1::bigint[], $2::bigint[], $3::text[], $4::text[], $5::text[], $6::text[]) as t(id, company, status, reason, closed, owner)
				 on conflict (raynet_id) do update set company_raynet_id = excluded.company_raynet_id, status = excluded.status,
					losing_category = excluded.losing_category, closed_on = excluded.closed_on, owner_name = excluded.owner_name, run_id = excluded.run_id`,
				[cases.map((x) => x.id), cases.map((x) => x.company), cases.map((x) => text(x.r.status)),
					cases.map((x) => text((x.r.losingCategory as Row | null)?.value)),
					cases.map((x) => day(x.r.validTill) ?? day(x.r['rowInfo.updatedAt']) ?? day(x.r['rowInfo.createdAt'])),
					cases.map((x) => text((x.r.owner as Row | null)?.fullName)), runId]
			);
		}
		const counts = new Map<number, [number, number, number]>();
		for (const r of rows) {
			const company = idOf(r.company);
			const status = String(r.status ?? '');
			const slot = status === 'E_WIN' ? 1 : status === 'F_LOST' ? 2 : status === 'B_ACTIVE' ? 0 : -1;
			if (!company || slot < 0) continue;
			const c = counts.get(company) ?? [0, 0, 0];
			c[slot as 0 | 1 | 2]++;
			counts.set(company, c);
		}
		if (!counts.size) return;
		const ids = [...counts.keys()];
		await ctx.db.run(
			`update raynet_companies c set bc_open = c.bc_open + t.o, bc_won = c.bc_won + t.w, bc_lost = c.bc_lost + t.l
			 from unnest($1::bigint[], $2::int[], $3::int[], $4::int[]) as t(id, o, w, l) where c.raynet_id = t.id`,
			[ids, ids.map((id) => counts.get(id)![0]), ids.map((id) => counts.get(id)![1]), ids.map((id) => counts.get(id)![2])]
		);
		return;
	}
	// Completed activities: the latest one per company and per lead.
	const companies = new Map<number, string>();
	const leads = new Map<number, string>();
	const later = (map: Map<number, string>, id: number | null, at: string) => {
		if (id && (map.get(id) ?? '') < at) map.set(id, at);
	};
	for (const r of rows) {
		if (String(r.status ?? '') !== 'COMPLETED' && !r.completed) continue;
		const at = stamp(r.completed) ?? stamp(r.scheduledTill) ?? stamp(r.scheduledFrom);
		if (!at) continue;
		later(companies, idOf(r.company), at);
		later(leads, idOf(r.lead), at);
		for (const p of Array.isArray(r.participants) ? (r.participants as Row[]) : []) {
			later(companies, Number(p.company) || null, at);
			later(leads, Number(p.lead) || null, at);
		}
	}
	for (const [table, map] of [['raynet_companies', companies], ['raynet_leads', leads]] as const) {
		if (!map.size) continue;
		const ids = [...map.keys()];
		await ctx.db.run(
			`update ${table} c set last_activity_at = greatest(c.last_activity_at, t.at::timestamp at time zone 'Europe/Prague')
			 from unnest($1::bigint[], $2::text[]) as t(id, at) where c.raynet_id = t.id`,
			[ids, ids.map((id) => map.get(id)!)]
		);
	}
}

/** End of a run: records Raynet no longer has go away and the row per IČO is rebuilt. */
async function finishRun(ctx: Ctx, runId: string) {
	return inTransaction(ctx, async (tx) => {
		await tx.db.run(`delete from raynet_companies where run_id <> $1::timestamptz`, [runId]);
		await tx.db.run(`delete from raynet_leads where run_id <> $1::timestamptz`, [runId]);
		await tx.db.run(`delete from raynet_cases where run_id <> $1::timestamptz`, [runId]);
		// Which statuses exclude an IČO and for how long: settings (names compared without case).
		const names = async (key: string) => {
			const value = await getSetting<unknown>(tx.db, key).catch(() => []);
			return (Array.isArray(value) ? value : []).map((v) => String(v).trim().toLowerCase()).filter(Boolean);
		};
		const phases = await names('raynet.excluding_lead_phases');
		const categories = await names('raynet.excluding_lead_categories');
		const reasons = await names('raynet.excluding_lost_reasons');
		const untouched = await names('raynet.untouched_lead_phases');
		const rawDays = Number(await getSetting(tx.db, 'raynet.exclusion_valid_days').catch(() => 0));
		const validDays = Number.isFinite(rawDays) && rawDays > 0 ? Math.floor(rawDays) : 0;
		const today = tx.now().toISOString().slice(0, 10);
		const fresh = `($5::int = 0 or m.marked_on is null or m.marked_on >= $6::date - $5::int)`;
		await tx.db.run(`delete from raynet_marks`);
		await tx.db.run(
			`insert into raynet_marks (ico, kind, value, marked_on, owner_name, excluding)
			 select m.ico, m.kind, m.value, m.marked_on, m.owner_name,
				${fresh} and lower(m.value) = any(case m.kind when 'lead_phase' then $2::text[] when 'lead_category' then $3::text[] else $4::text[] end)
			 from (
				select ico, 'lead_phase' as kind, phase as value, coalesce(updated_on, lead_date) as marked_on, owner_name
				from raynet_leads where phase is not null and $1::int = 1
				union all
				-- Only the categories that are a status (the setting); PO / FOP say nothing about a contact.
				select ico, 'lead_category', category, coalesce(updated_on, lead_date), owner_name from raynet_leads
				where category is not null and lower(category) = any($3::text[])
				union all
				select c.ico, 'lost_reason', k.losing_category, k.closed_on, k.owner_name
				from raynet_cases k join raynet_companies c on c.raynet_id = k.company_raynet_id
				where k.status = 'F_LOST' and k.losing_category is not null
			 ) m`,
			[1, phases, categories, reasons, validDays, today]
		);
		await tx.db.run(`delete from raynet_ico`);
		await tx.db.run(
			`insert into raynet_ico (ico, as_company, as_lead, last_activity_at, bc_open, bc_won, bc_lost, contacted, synced_at)
			 select ico, bool_or(is_company), bool_or(not is_company), max(last_activity_at),
				sum(bc_open)::int, sum(bc_won)::int, sum(bc_lost)::int,
				max(last_activity_at) is not null or sum(bc_open + bc_won + bc_lost) > 0 or bool_or(worked), $1
			 from (
				select ico, true as is_company, last_activity_at, bc_open, bc_won, bc_lost, false as worked from raynet_companies
				union all
				select ico, false, last_activity_at, 0, 0, 0, phase is not null and lower(phase) <> all($2::text[]) from raynet_leads
			 ) u group by ico`,
			[tx.now(), untouched]
		);
		// The latest status of the IČO and the latest one that excludes it.
		await tx.db.run(
			`update raynet_ico r set status_text = l.value, status_on = l.marked_on
			 from (select distinct on (ico) ico, value, marked_on from raynet_marks
				order by ico, marked_on desc nulls last, (kind = 'lead_phase') desc, id desc) l
			 where l.ico = r.ico`
		);
		await tx.db.run(
			`update raynet_ico r set excluded = true, excluded_reason = l.value, excluded_on = l.marked_on
			 from (select distinct on (ico) ico, value, marked_on from raynet_marks where excluding
				order by ico, marked_on desc nulls last, id desc) l
			 where l.ico = r.ico`
		);
		const summary = (await tx.db.one<{ raynet: number; matched: number; contacted: number; excluded: number }>(
			`select count(*)::int as raynet,
				(count(*) filter (where exists (select 1 from companies c where c.ico = r.ico)))::int as matched,
				(count(*) filter (where r.contacted and exists (select 1 from companies c where c.ico = r.ico)))::int as contacted,
				(count(*) filter (where r.excluded and exists (select 1 from companies c where c.ico = r.ico)))::int as excluded
			 from raynet_ico r`
		))!;
		await audit(tx, 'raynet.synced', {
			entity: 'raynet',
			description: `Načteno z Raynetu: ${summary.raynet} IČO, z toho ${summary.matched} v databázi a u ${summary.contacted} z nich jsme už jednali, ${summary.excluded} je vyřazených`,
			details: summary
		});
		return summary;
	});
}

function leadCohortId(args: unknown): number {
	const id = Math.floor(Number((args as Row | null)?.cohortId));
	if (!Number.isInteger(id) || id < 1) throw new AppError('cohort_id_invalid', 'Chybí číslo várky.');
	return id;
}

/**
 * Members of batch $1 the robot did not answer NE about and that we still hold, each with its main
 * mobile number and what stands in the way of a lead. A lead is made from: an active IČO, a mobile
 * number with a verified operator, no Vodafone number, no record in Raynet yet.
 */
const LEAD_CANDIDATES = `
	select m.ico, c.name, c.subject_type, ph.phone, ph.operator,
		m.raynet_lead_id is not null as created,
		(c.ico_valid is false or c.state = 'neaktivni_ico') as inactive,
		exists (select 1 from company_phones vp where vp.ico = m.ico and vp.operator = 'VF') as has_vf,
		exists (select 1 from raynet_ico ri where ri.ico = m.ico) as in_raynet
	from cohort_members m
	join companies c on c.ico = m.ico
	left join lateral (
		select p.phone, p.operator from company_phones p
		where p.ico = m.ico and p.phone ~ '^\\+420[67][0-9]{8}$'
		order by (p.operator is null), p.is_primary desc, p.id limit 1
	) ph on true
	where m.cohort_id = $1 and m.robot_outcome in ('owned', 'missing_in_siebel') and m.removed_on is null`;
const LEAD_READY = `not created and not inactive and phone is not null and not has_vf and operator is not null and not in_raynet`;

/** Code lists of Raynet a lead needs, and the user the key belongs to (the owner of new leads). */
async function leadCodelists(ctx: Ctx) {
	const { services, headers } = credentials(ctx);
	const get = async (path: string): Promise<Row[]> => {
		let response: Response;
		try {
			response = await services.fetch(`${BASE}/${path}`, { headers });
		} catch {
			throw new AppError('raynet_unavailable', 'Raynet teď neodpovídá. Zkuste to za chvíli znovu.', 503);
		}
		if (response.status === 401) throw new AppError('raynet_unauthorized', 'Raynet odmítl přihlášení (klíč, e-mail nebo název instance).', 503);
		if (!response.ok) throw new AppError('raynet_failed', `Raynet vrátil chybu ${response.status}.`, 503);
		const body = (await response.json().catch(() => null)) as { data?: unknown } | null;
		return Array.isArray(body?.data) ? (body!.data as Row[]) : [];
	};
	const items = async (path: string) => (await get(`${path}/`)).map((x) => ({ id: Number(x.id), name: String(x.code01 ?? '') }));
	const username = (services.secret('RAYNET_USERNAME') ?? '').trim().toLowerCase();
	const me = (await get('userAccount/?offset=0&limit=1000')).find((u) => String(u.username ?? '').trim().toLowerCase() === username);
	return {
		ownerId: me ? (idOf(me.person) ?? null) : null,
		category: await items('leadCategory'),
		contactSource: await items('contactSource'),
		territory: await items('territory')
	};
}

export const methods: MethodMap = {
	/**
	 * One step of a run that reads Raynet: one page of one list. The browser calls it in a loop.
	 * args: { runId?, step?, offset? } (nothing = start of a run)
	 * → { runId, step, offset, total, done, summary? }; pass runId, step and offset back as they come.
	 */
	'raynet.syncNext': async (ctx, args) => {
		const a = (args ?? {}) as { runId?: unknown; step?: unknown; offset?: unknown };
		const runId = typeof a.runId === 'string' && !Number.isNaN(Date.parse(a.runId)) ? new Date(a.runId).toISOString() : ctx.now().toISOString();
		const step = STEPS.includes(a.step as Step) ? (a.step as Step) : STEPS[0];
		const offset = Number.isSafeInteger(a.offset) && (a.offset as number) > 0 ? (a.offset as number) : 0;
		const page = await fetchPage(ctx, step, offset);
		await inTransaction(ctx, (tx) => storePage(tx, step, page.rows, runId));
		const nextOffset = offset + page.rows.length;
		if (page.rows.length > 0 && nextOffset < page.total) return { runId, step, offset: nextOffset, total: page.total, done: false };
		const next = STEPS[STEPS.indexOf(step) + 1];
		if (next) return { runId, step: next, offset: 0, total: 0, done: false };
		return { runId, step, offset: nextOffset, total: page.total, done: true, summary: await finishRun(ctx, runId) };
	},

	/**
	 * Connection test: asks every list for one record and reports the HTTP status, the number of
	 * records and the names of the fields. No value of any record leaves the function.
	 * → { lists: [{ key, label, status, total, fields, error }], remaining }
	 */
	'raynet.probe': async (ctx) => {
		const { services, headers } = credentials(ctx);
		const lists: { key: string; label: string; status: number; total: number | null; fields: string[]; error: string | null }[] = [];
		let remaining: string | null = null;
		for (const probe of PROBES) {
			const separator = probe.path.includes('?') ? '&' : '?';
			try {
				const response = await services.fetch(`${BASE}/${probe.path}${separator}offset=0&limit=1`, { headers });
				remaining = response.headers.get('X-Ratelimit-Remaining') ?? remaining;
				const body = (await response.json().catch(() => null)) as { totalCount?: number; data?: unknown[]; message?: string } | null;
				lists.push({
					key: probe.key,
					label: probe.label,
					status: response.status,
					total: typeof body?.totalCount === 'number' ? body.totalCount : null,
					fields: fieldNames(body?.data?.[0]),
					// The name of the error only (e.g. AttributeAccessDeniedException), no text of a record.
					error: response.ok ? null : String(body?.message ?? '').slice(0, 80) || null
				});
			} catch {
				lists.push({ key: probe.key, label: probe.label, status: 0, total: null, fields: [], error: 'Raynet neodpověděl' });
			}
			if (lists[lists.length - 1].status === 401) break;
		}
		return { lists, remaining };
	},

	/**
	 * Trial of writing: creates ONE lead named as a test (fictional company, no real IČO or phone),
	 * owned by the user the key belongs to, and reads it back. Returns ids, booleans and the names
	 * of the code lists a batch of leads will need (category, source, territory, phase); never a
	 * name of a person.
	 */
	'raynet.testLead': async (ctx) => {
		const { services, headers } = credentials(ctx);
		const username = (services.secret('RAYNET_USERNAME') ?? '').trim().toLowerCase();
		const get = async (path: string): Promise<{ status: number; data: unknown }> => {
			const response = await services.fetch(`${BASE}/${path}`, { headers });
			const body = (await response.json().catch(() => null)) as { data?: unknown } | null;
			return { status: response.status, data: body?.data ?? null };
		};
		const list = async (path: string) => {
			const r = await get(`${path}/`);
			const rows = Array.isArray(r.data) ? (r.data as Row[]) : [];
			return { status: r.status, items: rows.map((x) => ({ id: Number(x.id), name: String(x.code01 ?? '') })) };
		};
		const users = await get('userAccount/?offset=0&limit=1000');
		const userRows = Array.isArray(users.data) ? (users.data as Row[]) : [];
		const me = userRows.find((u) => String(u.username ?? '').trim().toLowerCase() === username);
		const ownerId = me ? (idOf((me as Row).person) ?? Number(me.id)) : null;
		const codelists = {
			category: await list('leadCategory'),
			contactSource: await list('contactSource'),
			territory: await list('territory'),
			leadPhase: await list('leadPhase')
		};
		const pick = (items: { id: number; name: string }[], pattern: RegExp) => items.find((i) => pattern.test(i.name))?.id;
		const body: Record<string, unknown> = {
			topic: 'TEST Lead management – smazat',
			priority: 'DEFAULT',
			companyName: 'TEST Lead management (zkouška zápisu, smazat)',
			regNumber: '00000000',
			notice: 'Zkušební lead založený aplikací Lead management. Lze smazat.',
			contactInfo: { tel1: '+420 000 000 000', tel1Type: 'Mobil' }
		};
		if (ownerId) body.owner = ownerId;
		const category = pick(codelists.category.items, /^(po|právnick)/i);
		const territory = pick(codelists.territory.items, /t-?mobile|^tm$/i);
		if (category) body.category = category;
		if (territory) body.territory = territory;
		let created: Response;
		try {
			created = await services.fetch(`${BASE}/lead/`, {
				method: 'PUT',
				headers: { ...headers, 'content-type': 'application/json' },
				body: JSON.stringify(body)
			});
		} catch {
			throw new AppError('raynet_unavailable', 'Raynet teď neodpovídá. Zkuste to za chvíli znovu.', 503);
		}
		const createdBody = (await created.json().catch(() => null)) as { data?: { id?: number }; message?: string; translatedMessage?: string } | null;
		const leadId = Number(createdBody?.data?.id) || null;
		let readBack: Record<string, unknown> | null = null;
		if (leadId) {
			const lead = (await get(`lead/${leadId}/`)).data as Row | null;
			if (lead) {
				readBack = {
					ownerIsKeyUser: ownerId !== null && idOf(lead.owner) === ownerId,
					hasOwner: idOf(lead.owner) !== null,
					regNumberKept: lead.regNumber === body.regNumber,
					phoneKept: Boolean((lead.contactInfo as Row | null)?.tel1),
					category: text((lead.category as Row | null)?.value),
					territory: text((lead.territory as Row | null)?.value),
					phase: text((lead.leadPhase as Row | null)?.value),
					fields: fieldNames(lead)
				};
			}
			await audit(ctx, 'raynet.test_lead', {
				entity: 'raynet',
				description: `Zkušební lead v Raynetu založen (č. ${leadId})`,
				details: { leadId }
			});
		}
		return {
			status: created.status,
			leadId,
			// The name of the error only, no text of a record.
			error: created.ok ? null : String(createdBody?.message ?? createdBody?.translatedMessage ?? '').slice(0, 120) || null,
			usersStatus: users.status,
			users: userRows.length,
			keyUserFound: Boolean(me),
			userFields: fieldNames(userRows[0]),
			sent: { owner: Boolean(ownerId), category: Boolean(category), territory: Boolean(territory) },
			readBack,
			codelists
		};
	},

	/**
	 * What would go to Raynet from a batch: counts of the IČO that qualify and why the others do
	 * not, a sample, and the sources of contact to choose from. Reads only.
	 * args: { cohortId } → { cohort, counts, sample, contactSources, defaultSource, ownerFound, created }
	 */
	'raynet.leadsPreview': async (ctx, args) => {
		const cohortId = leadCohortId(args);
		const cohort = await ctx.db.one<{ name: string }>(`select code as name from cohorts where id = $1`, [cohortId]);
		if (!cohort) throw new AppError('cohort_not_found', `Várka č. ${cohortId} neexistuje.`, 404);
		const counts = (await ctx.db.one<Record<string, number>>(
			`select count(*)::int as candidates,
				(count(*) filter (where created))::int as created,
				(count(*) filter (where not created and inactive))::int as inactive,
				(count(*) filter (where not created and not inactive and phone is null))::int as "noMobile",
				(count(*) filter (where not created and not inactive and phone is not null and has_vf))::int as vodafone,
				(count(*) filter (where not created and not inactive and phone is not null and not has_vf and operator is null))::int as "operatorUnknown",
				(count(*) filter (where not created and not inactive and phone is not null and not has_vf and operator is not null and in_raynet))::int as "inRaynet",
				(count(*) filter (where ${LEAD_READY}))::int as ready
			 from (${LEAD_CANDIDATES}) x`,
			[cohortId]
		))!;
		const sample = await ctx.db.query(
			`select ico, name, phone, subject_type, operator from (${LEAD_CANDIDATES}) x where ${LEAD_READY} order by ico limit 8`,
			[cohortId]
		);
		const lists = await leadCodelists(ctx);
		const stored = await getSetting<unknown>(ctx.db, 'raynet.lead_contact_source').catch(() => null);
		return {
			cohort: { id: cohortId, name: cohort.name },
			counts,
			sample,
			contactSources: lists.contactSource.map((i) => i.name),
			defaultSource: typeof stored === 'string' && lists.contactSource.some((i) => i.name === stored) ? stored : null,
			ownerFound: lists.ownerId !== null
		};
	},

	/**
	 * Creates the next leads of a batch in Raynet (the browser asked for one confirmation of the
	 * whole batch before the first call). Only the allowed fields go out: IČO, name, phone,
	 * category, territory, source of contact, owner (the user of the key) and the topic (name of
	 * the batch). The id of every lead is stored right after Raynet confirms it.
	 * args: { cohortId, contactSource, limit? } → { created, failed, remaining, error }
	 */
	'raynet.leadsCreateNext': async (ctx, args) => {
		const cohortId = leadCohortId(args);
		const limit = Math.min(25, Math.max(1, Math.floor(Number((args as Row)?.limit ?? 15)) || 15));
		const sourceName = String((args as Row)?.contactSource ?? '').trim();
		const cohort = await ctx.db.one<{ name: string }>(`select code as name from cohorts where id = $1`, [cohortId]);
		if (!cohort) throw new AppError('cohort_not_found', `Várka č. ${cohortId} neexistuje.`, 404);
		const lists = await leadCodelists(ctx);
		if (lists.ownerId === null) throw new AppError('raynet_owner_missing', 'V Raynetu se nenašel uživatel, kterému patří API klíč; leady nemají komu patřit.', 409);
		const source = lists.contactSource.find((i) => i.name === sourceName);
		if (!source) throw new AppError('raynet_source_missing', 'Vyberte zdroj kontaktu, který v Raynetu existuje.');
		const mapOf = async (key: string) => {
			const value = await getSetting<unknown>(ctx.db, key).catch(() => null);
			return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, string>) : {};
		};
		const categoryMap = await mapOf('raynet.lead_category_map');
		const territoryMap = await mapOf('raynet.lead_territory_map');
		const idByName = (items: { id: number; name: string }[], name: string | undefined) => (name ? items.find((i) => i.name === name)?.id : undefined);
		const next = await ctx.db.query<{ ico: string; name: string | null; phone: string; subject_type: string | null; operator: string }>(
			`select ico, name, phone, subject_type, operator from (${LEAD_CANDIDATES}) x where ${LEAD_READY} order by ico limit ${limit}`,
			[cohortId]
		);
		const { services, headers } = credentials(ctx);
		let created = 0;
		let failed = 0;
		let error: string | null = null;
		for (const row of next) {
			const body: Record<string, unknown> = {
				topic: cohort.name,
				priority: 'DEFAULT',
				companyName: row.name?.trim() || row.ico,
				regNumber: row.ico,
				contactInfo: { tel1: row.phone },
				owner: lists.ownerId,
				contactSource: source.id
			};
			const category = idByName(lists.category, categoryMap[row.subject_type ?? '']);
			const territory = idByName(lists.territory, territoryMap[row.operator]);
			if (category) body.category = category;
			if (territory) body.territory = territory;
			let response: Response;
			try {
				response = await services.fetch(`${BASE}/lead/`, { method: 'PUT', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body) });
			} catch {
				error = 'Raynet neodpověděl';
				break;
			}
			const answer = (await response.json().catch(() => null)) as { data?: { id?: number }; message?: string } | null;
			const leadId = Number(answer?.data?.id);
			if (!response.ok || !Number.isSafeInteger(leadId) || leadId < 1) {
				failed++;
				// The kind of the error only, never the record.
				error = response.status === 429 ? 'Denní limit dotazů do Raynetu je vyčerpaný' : `Raynet vrátil chybu ${response.status}${answer?.message ? ` (${String(answer.message).slice(0, 60)})` : ''}`;
				break;
			}
			await ctx.db.run(`update cohort_members set raynet_lead_id = $3, raynet_lead_at = $4 where cohort_id = $1 and ico = $2`, [cohortId, row.ico, leadId, ctx.now()]);
			created++;
		}
		const remaining = (await ctx.db.one<{ n: number }>(`select count(*)::int as n from (${LEAD_CANDIDATES}) x where ${LEAD_READY}`, [cohortId]))!.n;
		if (created) {
			await ctx.db.run(`update settings set value = to_jsonb($1::text) where key = 'raynet.lead_contact_source'`, [source.name]);
			await audit(ctx, 'raynet.leads_created', {
				entity: 'cohort',
				entityId: cohortId,
				description: `Raynet: založeno ${created} leadů várky „${cohort.name}“ (zdroj ${source.name})`,
				details: { created, failed, remaining, contactSource: source.name }
			});
		}
		return { created, failed, remaining: error ? 0 : remaining, left: remaining, error };
	},

	/**
	 * How far the calling got with the IČO of a batch that went to Raynet. A lead is the one the
	 * application created, or (leads imported by hand) the newest lead of the IČO dated from the
	 * day the answer of the robot came. Data are as fresh as the last reading of Raynet.
	 * args: { cohortId } → { handed, waitingForSync, called, notCalled, converted, withCase, won, phases, syncedAt }
	 */
	'raynet.cohortOutreach': async (ctx, args) => {
		const cohortId = leadCohortId(args);
		const untouchedRaw = await getSetting<unknown>(ctx.db, 'raynet.untouched_lead_phases').catch(() => []);
		const untouched = Array.isArray(untouchedRaw) ? untouchedRaw.map(String) : [];
		const leads = `
			select m.ico, m.raynet_lead_id, l.raynet_id, l.phase, l.status, l.converted_on, l.last_activity_at
			from cohort_members m
			join cohorts co on co.id = m.cohort_id
			left join lateral (
				select rl.* from raynet_leads rl
				where (m.raynet_lead_id is not null and rl.raynet_id = m.raynet_lead_id)
					or (m.raynet_lead_id is null and rl.ico = m.ico and co.result_on is not null and rl.lead_date >= co.result_on)
				order by rl.lead_date desc nulls last, rl.raynet_id desc limit 1
			) l on true
			where m.cohort_id = $1 and (m.raynet_lead_id is not null or l.raynet_id is not null)`;
		const called = `(x.raynet_id is not null and (x.last_activity_at is not null or x.converted_on is not null or (x.phase is not null and not (x.phase = any($2::text[])))))`;
		const totals = (await ctx.db.one<Record<string, number>>(
			`select count(*)::int as handed,
				(count(*) filter (where x.raynet_id is null))::int as "waitingForSync",
				(count(*) filter (where ${called}))::int as called,
				(count(*) filter (where x.raynet_id is not null and not ${called}))::int as "notCalled",
				(count(*) filter (where x.converted_on is not null))::int as converted,
				(count(*) filter (where r.bc_open + r.bc_won + r.bc_lost > 0))::int as "withCase",
				(count(*) filter (where r.bc_won > 0))::int as won
			 from (${leads}) x left join raynet_ico r on r.ico = x.ico`,
			[cohortId, untouched]
		))!;
		const phases = await ctx.db.query<{ phase: string; count: number; called: boolean }>(
			`select coalesce(x.phase, '(bez fáze)') as phase, count(*)::int as count, bool_or(${called}) as called
			 from (${leads}) x where x.raynet_id is not null group by 1 order by 2 desc, 1`,
			[cohortId, untouched]
		);
		const synced = await ctx.db.one<{ at: string | null }>(`select max(synced_at)::text as at from raynet_ico`);
		return { ...totals, phases, syncedAt: synced?.at ?? null };
	}
};