// Bulk actions over the IČO chosen in the list and the statistics over a filter. In-memory
// database, fictional IČO and numbers (700 000 … stands for a mobile, 000 … for a landline),
// ARES replaced by a stub.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openDb } from '../db.ts';
import type { Db } from '../db.ts';
import { systemCtx } from '../context.ts';
import type { Ctx, Services } from '../context.ts';
import { icoFromPrefix } from '../../ico.ts';
import { methods as bulk } from './bulk.ts';
import { methods as companies } from './companies.ts';
import { methods as stats } from './stats.ts';

let db: Db;
let ctx: Ctx;
const all = { ...bulk, ...companies, ...stats };
const call = (name: string, args: unknown = {}) => all[name](ctx, args) as Promise<any>;
const ico = (n: number) => icoFromPrefix(9970000 + n);

const services: Services = {
	secret: () => undefined,
	sleep: async () => {},
	fetch: (async (input: string | URL | Request, init?: RequestInit) => {
		const url = String(input);
		const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
		const subject = (value: string) => ({ ico: value, obchodniJmeno: `ARES firma ${value}`, pravniForma: '112', seznamRegistraci: { stavZdrojeVr: 'AKTIVNI' } });
		if (url.endsWith('/vyhledat') && url.includes('-rzp')) return json({ ekonomickeSubjekty: [] });
		if (url.endsWith('/vyhledat')) return json({ ekonomickeSubjekty: (JSON.parse(String(init?.body ?? '{}')) as { ico: string[] }).ico.map(subject) });
		return json(subject(url.split('/').pop()!));
	}) as typeof fetch
};

beforeAll(async () => {
	db = await openDb({ dir: 'memory' });
	ctx = systemCtx(db, { now: () => new Date('2026-12-18T10:00:00Z'), actor: { id: null, name: 'Test' }, services });
	for (let n = 1; n <= 6; n++) {
		await db.run(
			`insert into companies (ico, name, state, holder_type, district_code, district_name, region_code, region_name, ico_valid)
			 values ($1, null, 'v_poolu', 'neznamo', $2, $3, $4, $5, $6)`,
			[ico(n), n <= 4 ? '3100' : '3702', n <= 4 ? 'Praha' : 'Brno-město', n <= 4 ? '19' : '116', n <= 4 ? 'Hlavní město Praha' : 'Jihomoravský kraj', n <= 3 ? true : null]
		);
	}
	// 1: landline (main) + mobile; 2: mobile (main) + mobile; 3: mobile with an operator; 4–6: no number.
	await db.run(
		`insert into company_phones (ico, phone, is_primary, operator, operator_verified_at) values
			($1, '+420000810001', true, null, null), ($1, '+420700000011', false, null, null),
			($2, '+420700000021', true, null, null), ($2, '+420700000022', false, null, null),
			($3, '+420700000031', true, 'O2', '2026-12-17T10:00:00Z')`,
		[ico(1), ico(2), ico(3)]
	);
});
afterAll(async () => {
	await db.close();
});

describe('bulk actions over a selection', () => {
	it('the list takes ticked IČO as a filter', async () => {
		const res = await call('companies.list', { filter: { icos: [ico(2), ico(5)] } });
		expect(res.rows.map((r: any) => r.ico)).toEqual([ico(2), ico(5)]);
		await expect(call('companies.list', { filter: { icos: ['123'] } })).rejects.toMatchObject({ code: 'filter_invalid' });
	});

	it('sets a manual state for the ticked IČO only, with history', async () => {
		const res = await call('bulk.setState', { filter: { icos: [ico(5), ico(6)] }, toState: 'vraceno', note: 'zkouška' });
		expect(res).toMatchObject({ changed: 2, unchanged: 0, remaining: 0 });
		const states = await db.query<{ ico: string; state: string }>('select ico, state from companies order by ico');
		expect(states.map((s) => s.state)).toEqual(['v_poolu', 'v_poolu', 'v_poolu', 'v_poolu', 'vraceno', 'vraceno']);
		expect((await db.one<{ n: number }>(`select count(*)::int as n from company_state_history where note = 'zkouška'`))!.n).toBe(2);
		// Again: nothing changes.
		expect(await call('bulk.setState', { filter: { icos: [ico(5), ico(6)] }, toState: 'vraceno' })).toMatchObject({ changed: 0, unchanged: 2 });
		await expect(call('bulk.setState', { filter: { icos: [ico(5)] }, toState: 'superuser' })).rejects.toMatchObject({ code: 'state_not_manual' });
	});

	it('checks the selection in ARES', async () => {
		const res = await call('bulk.aresNext', { filter: { state: ['vraceno'] } });
		expect(res).toMatchObject({ checked: 2, active: 2, remaining: 0, last: ico(6) });
		const named = await db.query<{ ico: string }>('select ico from companies where name is not null order by ico');
		expect(named.map((r) => r.ico)).toEqual([ico(5), ico(6)]);
	});

	it('counts the numbers the operator check would look up: main numbers or all mobile ones', async () => {
		// Main numbers: 1 is a landline (skipped), 2 is due, 3 was verified yesterday.
		expect(await call('bulk.operatorCount', { filter: {}, scope: 'primary' })).toMatchObject({ due: 1 });
		expect(await call('bulk.operatorCount', { filter: {}, scope: 'all' })).toMatchObject({ due: 3 });
		expect(await call('bulk.operatorCount', { filter: { icos: [ico(1)] }, scope: 'all' })).toMatchObject({ due: 1 });
	});
});

describe('statistics over a filter', () => {
	it('narrows the sample and counts districts', async () => {
		const whole = await call('stats.overview');
		expect(whole).toMatchObject({ all: 6, total: 6, withPhone: 3 });
		expect(whole.districts).toEqual(
			expect.arrayContaining([
				{ code: '3100', name: 'Praha', regionCode: '19', count: 4 },
				{ code: '3702', name: 'Brno-město', regionCode: '116', count: 2 }
			])
		);
		const narrowed = await call('stats.overview', { filter: { hasPhone: 'yes', icoValid: 'yes', operator: ['O2', 'TM', 'jiny'] } });
		expect(narrowed).toMatchObject({ all: 6, total: 1, withPhone: 1, operators: { VF: 0, O2: 1, TM: 0, jiny: 0 } });
		expect(narrowed.districts).toEqual([{ code: '3100', name: 'Praha', regionCode: '19', count: 1 }]);
	});
});
