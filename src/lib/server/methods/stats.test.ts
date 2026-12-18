// Statistics screen and the ARES run over the whole database. In-memory database, fictional IČO,
// ARES replaced by a stub.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openDb } from '../db.ts';
import type { Db } from '../db.ts';
import { systemCtx } from '../context.ts';
import type { Ctx, Services } from '../context.ts';
import { icoFromPrefix } from '../../ico.ts';
import { methods } from './stats.ts';

let db: Db;
let ctx: Ctx;
const call = (name: string, args: unknown = {}) => methods[name](ctx, args) as Promise<any>;
const ico = (n: number) => icoFromPrefix(9960000 + n);

/** 105 IČO: all found and active, except 3 (dissolved). Founded 1990 + n. */
function aresSubject(icoValue: string) {
	const n = Number(icoValue.slice(0, 7)) - 9960000;
	return {
		ico: icoValue,
		obchodniJmeno: `ARES firma ${n}`,
		pravniForma: n % 2 ? '101' : '112',
		datumVzniku: `${1990 + (n % 30)}-01-15`,
		datumZaniku: n === 3 ? '2025-06-30' : undefined,
		czNace: ['47110'],
		sidlo: { kodKraje: n % 2 ? 19 : 132, kodOkresu: n % 2 ? undefined : 3807 },
		seznamRegistraci: { stavZdrojeVr: 'AKTIVNI' }
	};
}
const services: Services = {
	secret: () => undefined,
	sleep: async () => {},
	fetch: (async (input: string | URL | Request, init?: RequestInit) => {
		const url = String(input);
		const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
		if (url.endsWith('/vyhledat') && url.includes('-rzp')) return json({ ekonomickeSubjekty: [] });
		if (url.endsWith('/vyhledat')) {
			const body = JSON.parse(String(init?.body ?? '{}')) as { ico: string[] };
			return json({ ekonomickeSubjekty: body.ico.map(aresSubject) });
		}
		return json(aresSubject(url.split('/').pop()!));
	}) as typeof fetch
};

beforeAll(async () => {
	db = await openDb({ dir: 'memory' });
	ctx = systemCtx(db, { now: () => new Date('2026-12-18T10:00:00Z'), actor: { id: null, name: 'Test' }, services });
	for (let n = 1; n <= 105; n++) {
		await db.run(`insert into companies (ico, name, state, holder_type) values ($1, $2, 'v_poolu', 'neznamo')`, [ico(n), n === 2 ? 'Vlastní název' : null]);
	}
	await db.run(`insert into company_phones (ico, phone, is_primary, operator) values ($1, '+420603000011', true, 'VF'), ($2, '+420604000021', true, null)`, [ico(1), ico(2)]);
	await db.run(`insert into company_phones (ico, phone, is_primary, operator) values ($1, '+420605000031', false, 'TM')`, [ico(2)]);
});
afterAll(async () => {
	await db.close();
});

describe('statistics', () => {
	it('counts what we know before ARES', async () => {
		const s = await call('stats.overview');
		expect(s).toMatchObject({ total: 105, named: 1, active: 0, inactive: 0, po: 0, fo: 0, foundedKnown: 0, regionKnown: 0, aresDue: 105 });
		// IČO 2 has two numbers: the one with a known operator counts.
		expect(s).toMatchObject({ withPhone: 2, withOperator: 2, operators: { VF: 1, O2: 0, TM: 1, jiny: 0 } });
		expect(s.years).toEqual([]);
	});

	it('fills missing data of the whole database from ARES, 100 IČO per call', async () => {
		const first = await call('stats.aresNext');
		expect(first).toMatchObject({ checked: 100, remaining: 5 });
		const second = await call('stats.aresNext');
		expect(second).toMatchObject({ checked: 5, remaining: 0 });
		expect(await call('stats.aresNext')).toMatchObject({ checked: 0, remaining: 0 });

		const s = await call('stats.overview');
		expect(s).toMatchObject({ total: 105, named: 105, active: 104, inactive: 1, foundedKnown: 105, regionKnown: 105, aresDue: 0 });
		expect(s.po + s.fo).toBe(105);
		expect(s.regions).toEqual(expect.arrayContaining([{ code: '19', count: 53 }, { code: '132', count: 52 }]));
		expect(s.years[0]).toEqual({ year: 1990, count: 3 });
		const own = await db.one<{ name: string; state: string }>(`select name, state from companies where ico = $1`, [ico(2)]);
		expect(own!.name).toBe('Vlastní název'); // never overwritten
		const dissolved = await db.one<{ state: string }>(`select state from companies where ico = $1`, [ico(3)]);
		expect(dissolved!.state).toBe('neaktivni_ico');
	});
});
