// Reading from Raynet: one run over stubbed lists, the match by IČO, the filter and the statistics.
// In-memory database, fictional IČO, Raynet replaced by a stub.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openDb } from '../db.ts';
import type { Db } from '../db.ts';
import { systemCtx } from '../context.ts';
import type { Ctx, Services } from '../context.ts';
import { icoFromPrefix } from '../../ico.ts';
import { methods as companies } from './companies.ts';
import { methods as raynet } from './raynet.ts';
import { methods as stats } from './stats.ts';

let db: Db;
let ctx: Ctx;
const all = { ...companies, ...raynet, ...stats };
const call = (name: string, args: unknown = {}) => all[name](ctx, args) as Promise<any>;
const ico = (n: number) => icoFromPrefix(9980000 + n);

const lists: Record<string, unknown[]> = {
	company: [
		{ id: 1, regNumber: ico(1), state: 'B_ACTUAL', role: 'A_SUBSCRIBER', owner: { id: 1, fullName: 'Obchodník Test' } },
		// The IČO written with spaces; no activity, no business case.
		{ id: 2, regNumber: `${ico(2).slice(0, 3)} ${ico(2).slice(3)}`, state: 'A_POTENTIAL' },
		{ id: 3, regNumber: null },
		{ id: 4, regNumber: ico(4) }
	],
	lead: [
		{ id: 10, regNumber: ico(3), leadPhase: { status: 'B_ACTIVE', code01: 'V řešení' }, leadDate: '2026-11-01' },
		// A phase that excludes, marked a month ago; and the same phase marked long ago (no longer excludes).
		{ id: 11, regNumber: ico(5), leadPhase: { status: 'B_ACTIVE', code01: 'Dovoláno - VF' }, leadDate: '2026-10-01', 'rowInfo.updatedAt': '2026-11-20 09:00', owner: { fullName: 'Operátorka Test' } },
		{ id: 12, regNumber: ico(2), leadPhase: { status: 'B_ACTIVE', code01: 'Dovoláno - VF' }, leadDate: '2025-01-01', 'rowInfo.updatedAt': '2025-02-01 09:00' }
	],
	businessCase: [
		{ id: 20, company: { id: 4 }, status: 'F_LOST', losingCategory: { id: 121, value: 'Signál' }, validTill: '2026-12-10' },
		{ id: 21, company: { id: 4 }, status: 'E_WIN' }
	],
	activity: [
		{ id: 30, status: 'COMPLETED', completed: '2026-12-01 10:00', company: { id: 1 } },
		{ id: 31, status: 'SCHEDULED', scheduledFrom: '2026-12-30 10:00', company: { id: 2 } },
		{ id: 32, status: 'COMPLETED', completed: '2026-12-05 09:00', company: null, lead: { id: 10 } }
	]
};
const asked: string[] = [];
// A moving clock: every run gets its own id.
let clock = 0;
const services: Services = {
	secret: (name) => ({ RAYNET_API_KEY: 'k', RAYNET_USERNAME: 'u', RAYNET_INSTANCE: 'i' })[name],
	sleep: async () => {},
	fetch: (async (input: string | URL | Request) => {
		const url = new URL(String(input));
		asked.push(url.pathname);
		const rows = lists[url.pathname.split('/')[3]] ?? [];
		return new Response(JSON.stringify({ success: true, totalCount: rows.length, data: rows }), { status: 200 });
	}) as typeof fetch
};

beforeAll(async () => {
	db = await openDb({ dir: 'memory' });
	ctx = systemCtx(db, { now: () => new Date(Date.parse('2026-12-21T10:00:00Z') + clock++ * 1000), actor: { id: null, name: 'Test' }, services });
	for (let n = 1; n <= 5; n++) {
		await db.run(`insert into companies (ico, name, state, holder_type) values ($1, null, 'v_poolu', 'neznamo')`, [ico(n)]);
	}
});
afterAll(async () => {
	await db.close();
});

describe('raynet: where we have already dealt', () => {
	it('reads the lists in a loop and matches them by IČO', async () => {
		let state = await call('raynet.syncNext');
		for (let i = 0; i < 10 && !state.done; i++) state = await call('raynet.syncNext', { runId: state.runId, step: state.step, offset: state.offset });
		expect(state.done).toBe(true);
		expect(asked).toEqual(['/api/v2/company/', '/api/v2/lead/', '/api/v2/businessCase/', '/api/v2/activity/']);
		expect(state.summary).toEqual({ raynet: 5, matched: 5, contacted: 5, excluded: 2 });
		const rows = await db.query<{ ico: string; contacted: boolean; bc_won: number; bc_lost: number; as_lead: boolean }>(
			`select ico, contacted, bc_won, bc_lost, as_lead from raynet_ico order by ico`
		);
		expect(rows.map((r) => [r.ico, r.contacted])).toEqual([[ico(1), true], [ico(2), true], [ico(3), true], [ico(4), true], [ico(5), true]]);
		expect(rows[3]).toMatchObject({ bc_won: 1, bc_lost: 1 });
		expect(rows[2].as_lead).toBe(true);
		const out = await db.query<{ ico: string; excluded_reason: string; excluded_on: string }>(
			`select ico, excluded_reason, excluded_on::text as excluded_on from raynet_ico where excluded order by ico`
		);
		expect(out).toEqual([
			{ ico: ico(4), excluded_reason: 'Signál', excluded_on: '2026-12-10' },
			{ ico: ico(5), excluded_reason: 'Dovoláno - VF', excluded_on: '2026-11-20' }
		]);
		// The old mark is kept with its day, it only no longer excludes.
		const old = await db.one<{ status_text: string; excluded: boolean }>(`select status_text, excluded from raynet_ico where ico = $1`, [ico(2)]);
		expect(old).toEqual({ status_text: 'Dovoláno - VF', excluded: false });
	});

	it('filters the list and counts in the statistics', async () => {
		const fresh = await call('companies.list', { filter: { raynet: 'not_contacted' } });
		expect(fresh.total).toBe(0);
		const kept = await call('companies.list', { filter: { raynet: 'not_excluded' } });
		expect(kept.total).toBe(3);
		const row = (await call('companies.list', { filter: { raynet: 'excluded' } })).rows.find((r: any) => r.ico === ico(5));
		expect(row).toMatchObject({ raynet_status: 'Dovoláno - VF', raynet_excluded: true });
		const s = await call('stats.overview');
		expect(s.raynet).toMatchObject({ inRaynet: 5, contacted: 5, withCase: 1, won: 1, excluded: 2 });
		const detail = await call('companies.get', { ico: ico(5) });
		expect(detail.raynet).toMatchObject({ excluded: true, excluded_reason: 'Dovoláno - VF', owners: ['Operátorka Test'] });
		expect(detail.raynet.marks).toHaveLength(1);
		expect((await call('companies.get', { ico: ico(1) })).raynet.marks).toEqual([]);
		expect(s.raynet.syncedAt).toBeTruthy();
	});

	it('a second run forgets what Raynet no longer has', async () => {
		lists.company = lists.company.slice(0, 1);
		lists.businessCase = [];
		let state = await call('raynet.syncNext');
		for (let i = 0; i < 10 && !state.done; i++) state = await call('raynet.syncNext', { runId: state.runId, step: state.step, offset: state.offset });
		expect(state.summary).toMatchObject({ raynet: 4, matched: 4 });
	});
});
