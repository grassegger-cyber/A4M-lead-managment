// Home screen numbers. In-memory database, fictional IČO.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openDb } from '../db.ts';
import type { Db } from '../db.ts';
import { systemCtx } from '../context.ts';
import type { Ctx } from '../context.ts';
import { icoFromPrefix } from '../../ico.ts';
import { methods } from './dashboard.ts';

let db: Db;
let ctx: Ctx;
const ico = (n: number) => icoFromPrefix(9970000 + n);

beforeAll(async () => {
	db = await openDb({ dir: 'memory' });
	ctx = systemCtx(db, { now: () => new Date('2026-12-21T10:00:00Z'), actor: { id: null, name: 'Test' } });
	// 1: ready and never contacted; 2: ready, contacted; 3: Vodafone; 4: excluded by Raynet (ends in 10 days);
	// 5: inactive; 6: on the protective user, protection ends in 12 days; 7: missing in Siebel.
	for (let n = 1; n <= 7; n++) {
		await db.run(
			`insert into companies (ico, name, state, holder_type, ico_valid, ico_verified_at, ownership_ends_on)
			 values ($1, $2, $3, $4, $5, $6, $7)`,
			[
				ico(n),
				`Firma ${n}`,
				n === 6 ? 'superuser' : n === 7 ? 'neni_v_siebelu' : 'v_poolu',
				n === 6 ? 'superuser' : 'neznamo',
				n !== 5,
				n === 7 ? null : '2026-12-20T08:00:00Z',
				n === 6 ? '2027-01-02' : null
			]
		);
	}
	for (const [n, op] of [[1, 'TM'], [2, 'O2'], [3, 'VF'], [4, 'TM'], [5, null]] as const) {
		await db.run(
			`insert into company_phones (ico, phone, is_primary, operator, operator_verified_at) values ($1, $2, true, $3, $4)`,
			[ico(n), `+42060300001${n}`, op, op ? '2026-12-01T08:00:00Z' : null]
		);
	}
	await db.run(
		`insert into raynet_ico (ico, contacted, excluded, excluded_reason, excluded_on, synced_at) values
		 ($1, true, false, null, null, '2026-12-21T05:10:00Z'), ($2, true, true, 'Dovoláno - nezájem', '2026-07-04', '2026-12-21T05:10:00Z')`,
		[ico(2), ico(4)]
	);
});
afterAll(async () => {
	await db.close();
});

describe('dashboard.home', () => {
	it('counts the database, the tasks and what is coming', async () => {
		const h = (await methods['dashboard.home'](ctx, {})) as any;
		expect(h.today).toBe('2026-12-21');
		expect(h.db).toMatchObject({ total: 7, active: 6, withPhone: 5, held: 1, missingInSiebel: 1, ready: 2, readyFresh: 1 });
		expect(h.leads).toEqual({ handed: 0, called: 0 });
		expect(h.ares.due).toBe(1);
		expect(h.operator.due).toBe(1);
		expect(h.raynet).toMatchObject({ contacted: 2, excluded: 1, validDays: 180 });
		expect(h.raynet.ending).toEqual([{ day: '2026-12-31', count: 1 }]);
		expect(h.protectionEnds).toEqual([{ day: '2027-01-02', cohortId: null, cohortName: null, count: 1 }]);
	});
});
