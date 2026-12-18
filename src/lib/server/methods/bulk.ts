// bulk.* methods: actions over the IČO chosen in the list – ticked rows or everything that matches
// the filter (args { search, filter } as in companies.list, ticked rows in filter.icos). Each call
// does one step and says where to go on (keyset over the IČO or the phone id), the browser loops.
import type { Ctx, MethodMap } from '../context.ts';
import { inTransaction } from '../context.ts';
import { AppError } from '../errors.ts';
import { audit } from '../companies-core.ts';
import { getSetting } from '../settings-core.ts';
import { ARES_BATCH } from '../ares.ts';
import { phonesToCheckSql, verifyInAres, verifyOperators } from '../verify.ts';
import { MANUAL_STATES, stateLabel } from '../../states.ts';
import { buildWhere, parseFilter } from './companies.ts';
import { applyManualState } from './company-edit.ts';

/** IČO changed in one call of bulk.setState (each one locked and logged on its own). */
const STATE_STEP = 200;
/** Phone numbers looked up in one call of bulk.operatorNext (the lookups are paced). */
const OPERATOR_STEP = 30;

function afterIco(args: any): string {
	const after = typeof args?.after === 'string' ? args.after : '';
	if (after && !/^\d{8}$/.test(after)) throw new AppError('after_invalid', 'Neplatné pokračování.');
	return after;
}

/** Next IČO of the selection after the given one, ordered by IČO. */
async function nextIcos(ctx: Ctx, args: any, limit: number): Promise<{ icos: string[]; remainingAfter: (last: string) => Promise<number> }> {
	const where = buildWhere(parseFilter(args));
	const n = where.params.length;
	const keyset = `${where.sql ? `${where.sql} and` : 'where'} c.ico > $${n + 1}::char(8)`;
	const rows = await ctx.db.query<{ ico: string }>(
		`select c.ico from companies c ${keyset} order by c.ico limit ${limit}`,
		[...where.params, afterIco(args)]
	);
	return {
		icos: rows.map((r) => r.ico),
		remainingAfter: async (last) =>
			(await ctx.db.one<{ n: number }>(`select count(*)::int as n from companies c ${keyset}`, [...where.params, last]))!.n
	};
}

/** Which numbers of a company the operator check takes: only the main one, or every mobile number. */
function phoneScope(args: any): 'primary' | 'all' {
	return args?.scope === 'all' ? 'all' : 'primary';
}

async function operatorWhere(ctx: Ctx, args: any) {
	const where = buildWhere(parseFilter(args));
	const check = await phonesToCheckSql(ctx);
	const n = where.params.length;
	const scope = phoneScope(args);
	// The main number: the one marked, or the first one when none is marked.
	const primary = `p.id = (select p2.id from company_phones p2 where p2.ico = p.ico order by p2.is_primary desc, p2.id limit 1)`;
	const sql = `from company_phones p join companies c on c.ico = p.ico
		${where.sql ? `${where.sql} and` : 'where'} ${check.condition}${scope === 'primary' ? ` and ${primary}` : ''}`;
	return { sql, params: where.params, n, maxAgeDays: check.maxAgeDays };
}

async function numberSetting(ctx: Ctx, key: string, fallback: number): Promise<number> {
	try {
		const n = Number(await getSetting(ctx.db, key));
		return Number.isFinite(n) ? n : fallback;
	} catch {
		return fallback;
	}
}

export const methods: MethodMap = {
	/**
	 * Manual state for the selection. args: { search, filter, toState, note?, after? }
	 * → { changed, unchanged, last, remaining }
	 */
	'bulk.setState': async (ctx, args) => {
		const toState = args?.toState;
		if (!(MANUAL_STATES as readonly unknown[]).includes(toState)) {
			throw new AppError('state_not_manual', 'Tento stav nejde nastavit ručně (vzniká jen ve várce).');
		}
		const target = toState as (typeof MANUAL_STATES)[number];
		const note = typeof args?.note === 'string' ? args.note.trim().slice(0, 1000) || null : null;
		const { icos, remainingAfter } = await nextIcos(ctx, args, STATE_STEP);
		let changed = 0;
		await inTransaction(ctx, async (tx) => {
			for (const ico of icos) if (!(await applyManualState(tx, ico, target, note))) changed++;
		});
		const last = icos.length ? icos[icos.length - 1] : afterIco(args);
		if (changed) {
			await audit(ctx, 'bulk.state_set', {
				entity: 'companies',
				description: `Hromadná změna stavu na „${stateLabel(target)}“: ${changed} IČO`,
				details: { to: target, changed, note }
			});
		}
		return { changed, unchanged: icos.length - changed, last, remaining: icos.length ? await remainingAfter(last) : 0 };
	},

	/**
	 * ARES for the selection, also IČO checked recently (the user asked for exactly these).
	 * args: { search, filter, after? } → AresSummary & { last, remaining }
	 */
	'bulk.aresNext': async (ctx, args) => {
		const { icos, remainingAfter } = await nextIcos(ctx, args, ARES_BATCH);
		const summary = await inTransaction(ctx, (tx) => verifyInAres(tx, icos));
		const last = icos.length ? icos[icos.length - 1] : afterIco(args);
		if (summary.checked) {
			await audit(ctx, 'ares.checked', {
				entity: 'companies',
				description: `ARES u vybraných IČO: ověřeno ${summary.checked}, aktivních ${summary.active}, neaktivních ${summary.inactive}`,
				details: { ...summary }
			});
		}
		// Nothing could be checked although IČO were given: stop the loop in the browser.
		return { ...summary, last, remaining: summary.checked && icos.length ? await remainingAfter(last) : 0 };
	},

	/**
	 * How many numbers of the selection the operator check would look up, and the estimated price.
	 * args: { search, filter, scope: 'primary' | 'all' } → { due, maxAgeDays, pricePerLookup, currency }
	 */
	'bulk.operatorCount': async (ctx, args) => {
		const w = await operatorWhere(ctx, args);
		const due = (await ctx.db.one<{ n: number }>(`select count(*)::int as n ${w.sql}`, w.params))!.n;
		let currency = '';
		try {
			currency = String((await getSetting(ctx.db, 'checkmobi.currency')) ?? '');
		} catch {
			// no currency set: the price is shown without it
		}
		return { due, maxAgeDays: w.maxAgeDays, pricePerLookup: await numberSetting(ctx, 'checkmobi.price_per_lookup', 0), currency };
	},

	/**
	 * Operator (paid CheckMobi lookups, confirmed in the browser) of the next numbers of the selection.
	 * args: { search, filter, scope, afterId? } → OperatorSummary & { lastId, remaining }
	 */
	'bulk.operatorNext': async (ctx, args) => {
		const w = await operatorWhere(ctx, args);
		const afterId = Math.max(0, Math.floor(Number(args?.afterId ?? 0)) || 0);
		const next = await ctx.db.query<{ id: number }>(
			`select p.id::int as id ${w.sql} and p.id > $${w.n + 1} order by p.id limit ${OPERATOR_STEP}`,
			[...w.params, afterId]
		);
		// No transaction: the lookups are paced, every stored answer stands on its own.
		const summary = await verifyOperators(ctx, next.map((r) => r.id));
		const lastId = summary.stopped ? afterId : next.length ? next[next.length - 1].id : afterId;
		const remaining = next.length
			? (await ctx.db.one<{ n: number }>(`select count(*)::int as n ${w.sql} and p.id > $${w.n + 1}`, [...w.params, lastId]))!.n
			: 0;
		if (summary.checked || summary.failed) {
			await audit(ctx, 'bulk.operator_checked', {
				entity: 'companies',
				description: `Operátor u vybraných IČO: ověřeno ${summary.checked} čísel, Vodafone ${summary.vodafone}`,
				details: { checked: summary.checked, failed: summary.failed, vodafone: summary.vodafone }
			});
		}
		return { ...summary, lastId, remaining: summary.stopped ? 0 : remaining };
	}
};
