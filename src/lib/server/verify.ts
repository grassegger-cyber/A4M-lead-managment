// Verification of IČO in ARES and of the operator of phone numbers (CheckMobi), shared by the
// batch screen (whole batch, in chunks) and the IČO detail (one company).
// Each call does a bounded amount of work, so a request stays well inside the time limit of the
// cloud function; the browser calls again until nothing is left.
import type { Ctx } from './context.ts';
import { DEFAULT_SERVICES } from './context.ts';
import { AppError } from './errors.ts';
import { audit } from './companies-core.ts';
import { getSetting } from './settings-core.ts';
import { ARES_BATCH, AresError, aresData, aresVerdict, fetchAres } from './ares.ts';
import { CHECKMOBI_SECRET, CheckMobiError, isCzechMobile, lookupMnp } from './checkmobi.ts';
import type { LookupResult } from './checkmobi.ts';
import { REGIONS } from '../regions.ts';

/** States an IČO leaves for "Neaktivní IČO" when ARES says it is not active. */
const INACTIVATABLE = ['v_poolu', 'robot_ne', 'vraceno', 'neni_v_siebelu'];

const REGION_NAMES = new Map(REGIONS.map((r) => [r.code, r.name]));
const DISTRICT_NAMES = new Map(REGIONS.flatMap((r) => r.districts.map((d) => [d.code, d.name] as const)));

export interface AresSummary {
	checked: number;
	active: number;
	inactive: number;
	notFound: number;
	/** IČO moved to / back from "Neaktivní IČO". */
	deactivated: number;
	reactivated: number;
}

interface CompanyForAres {
	ico: string;
	name: string | null;
	subject_type: string | null;
	legal_form_code: string | null;
	founded_on: string | null;
	nace_codes: string[];
	region_code: string | null;
	district_code: string | null;
	ico_valid: boolean | null;
	state: string;
	cohort_id: number | null;
}

async function numberSetting(ctx: Ctx, key: string, fallback: number): Promise<number> {
	const n = Number(await getSetting(ctx.db, key).catch(() => fallback));
	return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/**
 * Asks ARES about at most ARES_BATCH companies and writes the result: active or not (with the
 * reason), the day of the check, missing data filled in (never overwritten) and the state
 * "Neaktivní IČO" for an inactive IČO that is not in the middle of a protection.
 */
export async function verifyInAres(ctx: Ctx, icos: string[]): Promise<AresSummary> {
	const summary: AresSummary = { checked: 0, active: 0, inactive: 0, notFound: 0, deactivated: 0, reactivated: 0 };
	if (!icos.length) return summary;
	if (icos.length > ARES_BATCH) throw new Error('verifyInAres: too many IČO');
	const services = ctx.services ?? DEFAULT_SERVICES;
	let results;
	try {
		results = await fetchAres(services, icos);
	} catch (e) {
		if (e instanceof AresError) throw new AppError('ares_unavailable', e.message, 503);
		throw e;
	}
	const foLegalForms = new Set(((await getSetting<unknown>(ctx.db, 'ares.fo_legal_forms').catch(() => [])) as string[]) ?? []);
	const now = ctx.now();
	// One read and one insert of the changes for the whole batch: a round trip per row is what makes a long run slow.
	const loaded = await ctx.db.query<CompanyForAres>(
		`select ico, name, subject_type, legal_form_code, founded_on::text as founded_on, nace_codes, region_code, district_code,
			ico_valid, state, cohort_id
		 from companies where ico = any($1::char(8)[]) order by ico for update`,
		[icos]
	);
	const companies = new Map(loaded.map((c) => [c.ico, c]));
	const allChanges: { ico: string; field: string; old: string | null; value: string | null }[] = [];
	for (const ico of icos) {
		const result = results.get(ico) ?? { subject: null, trades: null };
		const verdict = aresVerdict(result);
		const company = companies.get(ico);
		if (!company) continue;
		summary.checked++;
		if (!result.subject) summary.notFound++;
		if (verdict.active) summary.active++;
		else summary.inactive++;

		const data = result.subject ? aresData(result.subject) : null;
		const changes: { field: string; old: string | null; value: string | null }[] = [];
		const set: Record<string, unknown> = {
			ico_valid: verdict.active,
			ico_verified_at: now,
			ares_note: verdict.note,
			dissolved_on: data?.dissolvedOn ?? null
		};
		if (company.ico_valid !== verdict.active) {
			changes.push({ field: 'ico_valid', old: yesNo(company.ico_valid), value: yesNo(verdict.active) });
		}
		if (data) {
			if (!company.name?.trim() && data.name) {
				set.name = data.name;
				changes.push({ field: 'name', old: null, value: data.name });
			}
			if (!company.legal_form_code && data.legalForm) {
				set.legal_form_code = data.legalForm;
				changes.push({ field: 'legal_form_code', old: null, value: data.legalForm });
			}
			if (!company.subject_type && data.legalForm) {
				const type = foLegalForms.has(data.legalForm) ? 'FO' : 'PO';
				set.subject_type = type;
				changes.push({ field: 'subject_type', old: null, value: type });
			}
			if (!company.founded_on && data.foundedOn) {
				set.founded_on = data.foundedOn;
				changes.push({ field: 'founded_on', old: null, value: data.foundedOn });
			}
			if (!company.nace_codes?.length && data.nace.length) {
				set.nace_codes = data.nace;
				changes.push({ field: 'nace', old: null, value: data.nace.join(', ') });
			}
			// Region and district come as a pair, only when the company has neither.
			if (!company.region_code && !company.district_code && data.regionCode && REGION_NAMES.has(data.regionCode)) {
				set.region_code = data.regionCode;
				set.region_name = REGION_NAMES.get(data.regionCode);
				changes.push({ field: 'region', old: null, value: REGION_NAMES.get(data.regionCode)! });
				if (data.districtCode && DISTRICT_NAMES.has(data.districtCode)) {
					set.district_code = data.districtCode;
					set.district_name = DISTRICT_NAMES.get(data.districtCode);
					changes.push({ field: 'district', old: null, value: DISTRICT_NAMES.get(data.districtCode)! });
				}
			}
		}
		const columns = Object.keys(set);
		await ctx.db.run(
			`update companies set ${columns.map((column, i) => `${column} = $${i + 2}`).join(', ')} where ico = $1`,
			[ico, ...columns.map((column) => set[column])]
		);
		for (const change of changes) allChanges.push({ ico, ...change });

		let toState: string | null = null;
		if (!verdict.active && INACTIVATABLE.includes(company.state)) toState = 'neaktivni_ico';
		if (verdict.active && company.state === 'neaktivni_ico') toState = 'v_poolu';
		if (toState) {
			await ctx.db.run(`update companies set state = $2, state_verified_at = $3 where ico = $1`, [ico, toState, now]);
			await ctx.db.run(
				`insert into company_state_history (ico, at, from_state, to_state, reason_code, note, cohort_id, source, actor_id, actor_name)
				 values ($1, $2, $3, $4, $5, $6, $7, 'ares', $8, $9)`,
				[ico, now, company.state, toState, toState === 'neaktivni_ico' ? 'ares_inactive' : 'ares_active', verdict.note, company.cohort_id, ctx.actor.id, ctx.actor.name]
			);
			if (toState === 'neaktivni_ico') summary.deactivated++;
			else summary.reactivated++;
		}
	}
	if (allChanges.length) {
		await ctx.db.run(
			`insert into company_changes (ico, at, field, old_value, new_value, source, source_ref, actor_name)
			 select t.ico, $1, t.field, t.old_value, t.new_value, 'ares', null, $2
			 from unnest($3::char(8)[], $4::text[], $5::text[], $6::text[]) as t(ico, field, old_value, new_value)`,
			[now, ctx.actor.name, allChanges.map((c) => c.ico), allChanges.map((c) => c.field), allChanges.map((c) => c.old), allChanges.map((c) => c.value)]
		);
	}
	return summary;
}

const yesNo = (value: boolean | null) => (value === null ? null : value ? 'ano' : 'ne');

// ---------- operator ----------

export interface OperatorSummary {
	checked: number;
	failed: number;
	vodafone: number;
	other: number;
	/** First error text, when some lookups failed. */
	error: string | null;
	/** CheckMobi refused further lookups (key, credit): the rest was not asked. */
	stopped: boolean;
}

/**
 * Condition over company_phones p: a mobile number whose operator was never checked or was checked
 * longer ago than the setting checkmobi.max_age_days. Landlines are never sent to CheckMobi.
 */
export async function phonesToCheckSql(ctx: Ctx): Promise<{ condition: string; maxAgeDays: number }> {
	const maxAgeDays = Math.floor(await numberSetting(ctx, 'checkmobi.max_age_days', 180));
	// Generated here from the clock, never from input: safe to put in the SQL text.
	const cutoff = new Date(ctx.now().getTime() - maxAgeDays * 86_400_000).toISOString();
	return {
		maxAgeDays,
		condition: `p.phone ~ '^\\+420[67][0-9]{8}$' and (p.operator_verified_at is null or p.operator_verified_at < '${cutoff}'::timestamptz)`
	};
}

/** Numbers asked at the same time. The pace itself is the setting checkmobi.requests_per_minute. */
const PARALLEL_LOOKUPS = 10;

/** Looks up the given phone rows (ids) in CheckMobi and stores the operator. */
export async function verifyOperators(ctx: Ctx, phoneIds: number[]): Promise<OperatorSummary> {
	const summary: OperatorSummary = { checked: 0, failed: 0, vodafone: 0, other: 0, error: null, stopped: false };
	if (!phoneIds.length) return summary;
	const services = ctx.services ?? DEFAULT_SERVICES;
	const key = services.secret(CHECKMOBI_SECRET);
	if (!key) {
		throw new AppError(
			'checkmobi_not_configured',
			'Ověření operátora není nastavené: v Supabase chybí tajný údaj CHECKMOBI_API_KEY (Edge Functions → Secrets).',
			503
		);
	}
	const mapSetting = await getSetting<unknown>(ctx.db, 'checkmobi.operator_map').catch(() => null);
	const operatorMap =
		mapSetting && typeof mapSetting === 'object' && !Array.isArray(mapSetting)
			? (mapSetting as Record<string, string>)
			: { '23001': 'TM', '23002': 'O2', '23003': 'VF', default: 'jiny' };
	const perMinute = await numberSetting(ctx, 'checkmobi.requests_per_minute', 600);
	const phones = await ctx.db.query<{ id: number; ico: string; phone: string }>(
		`select id::int as id, ico, phone from company_phones where id = any($1::bigint[]) order by id`,
		[phoneIds]
	);
	const due = phones.filter((row) => isCzechMobile(row.phone));
	for (let start = 0; start < due.length; start += PARALLEL_LOOKUPS) {
		const group = due.slice(start, start + PARALLEL_LOOKUPS);
		const startedAt = Date.now();
		const answers = await Promise.allSettled(group.map((row) => lookupMnp(services, key, row.phone, operatorMap)));
		const found: { id: number; result: LookupResult }[] = [];
		let refused: CheckMobiError | null = null;
		for (const [index, answer] of answers.entries()) {
			if (answer.status === 'rejected') {
				if (!(answer.reason instanceof CheckMobiError)) throw answer.reason;
				refused = answer.reason;
			} else if (answer.value.error || !answer.value.operator) {
				summary.failed++;
				summary.error ??= answer.value.error;
			} else {
				found.push({ id: group[index].id, result: answer.value });
				summary.checked++;
				if (answer.value.operator === 'VF') summary.vodafone++;
				else summary.other++;
			}
		}
		// Every paid answer is stored, also when the rest of the group was refused.
		if (found.length) {
			await ctx.db.run(
				`with a as (
					select * from unnest($1::bigint[], $2::text[], $3::text[], $4::text[]) as t (id, operator, mccmnc, name)
				), old as (
					select p.id, p.ico, p.phone, p.operator from company_phones p join a on a.id = p.id
				), u as (
					update company_phones p set operator = a.operator, operator_mccmnc = a.mccmnc,
						operator_name = nullif(a.name, ''), operator_verified_at = $5
					from a where p.id = a.id
				)
				insert into company_changes (ico, at, field, old_value, new_value, source, source_ref, subject, actor_name)
				select old.ico, $5, 'operator', old.operator, a.operator, 'checkmobi', null, old.phone, $6
				from old join a on a.id = old.id`,
				[
					found.map((f) => f.id),
					found.map((f) => f.result.operator),
					found.map((f) => f.result.mccmnc),
					found.map((f) => f.result.networkName ?? ''),
					ctx.now(),
					ctx.actor.name
				]
			);
		}
		if (refused) {
			if (!summary.checked && !summary.failed) throw new AppError('checkmobi_failed', refused.message, 502);
			summary.error = refused.message;
			summary.stopped = true;
			break;
		}
		if (perMinute > 0 && start + PARALLEL_LOOKUPS < due.length) {
			const wait = (group.length * 60_000) / perMinute - (Date.now() - startedAt);
			if (wait > 0) await services.sleep(Math.ceil(wait));
		}
	}
	await audit(ctx, 'operator.checked', {
		entity: 'companies',
		description: `Ověření operátora: ${summary.checked} čísel (Vodafone ${summary.vodafone}, jiný ${summary.other}), nepovedlo se ${summary.failed}`,
		details: { checked: summary.checked, vodafone: summary.vodafone, other: summary.other, failed: summary.failed }
	});
	return summary;
}
