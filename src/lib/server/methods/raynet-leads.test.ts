// Leads of a batch created in Raynet and the statistics of calling. In-memory database, fictional
// IČO and numbers, Raynet replaced by a stub.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openDb } from '../db.ts';
import type { Db } from '../db.ts';
import { systemCtx } from '../context.ts';
import type { Ctx, Services } from '../context.ts';
import { icoFromPrefix } from '../../ico.ts';
import { methods } from './raynet.ts';

let db: Db;
let ctx: Ctx;
let cohortId: number;
const call = (name: string, args: unknown = {}) => methods[name](ctx, args) as Promise<any>;
const ico = (n: number) => icoFromPrefix(9990000 + n);

const sent: Record<string, any>[] = [];
let nextId = 500;
const codelists: Record<string, unknown[]> = {
	userAccount: [{ id: 1, username: 'U', person: { id: 77 } }, { id: 2, username: 'x', person: { id: 78 } }],
	leadCategory: [{ id: 202, code01: 'PO' }, { id: 203, code01: 'FOP' }],
	contactSource: [{ id: 61, code01: 'ACQ VLASTNI' }],
	territory: [{ id: 1, code01: 'O2' }, { id: 2, code01: 'TM' }, { id: 4, code01: 'Jiné' }]
};
const services: Services = {
	secret: (name) => ({ RAYNET_API_KEY: 'k', RAYNET_USERNAME: 'u', RAYNET_INSTANCE: 'i' })[name],
	sleep: async () => {},
	fetch: (async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(String(input));
		if (init?.method === 'PUT') {
			sent.push(JSON.parse(String(init.body)));
			return new Response(JSON.stringify({ success: true, data: { id: nextId++ } }), { status: 201 });
		}
		return new Response(JSON.stringify({ success: true, data: codelists[url.pathname.split('/')[3]] ?? [] }), { status: 200 });
	}) as typeof fetch
};

beforeAll(async () => {
	db = await openDb({ dir: 'memory' });
	ctx = systemCtx(db, { now: () => new Date('2026-12-21T10:00:00Z'), actor: { id: null, name: 'Test' }, services });
	cohortId = (await db.one<{ id: number }>(`insert into cohorts (code, status, result_on) values ('Várka test', 'on_superuser', '2026-12-10') returning id`))!.id;
	// 1 PO with T-Mobile, 2 FO with O2: ready. 3 Vodafone, 4 operator unknown, 5 robot said NE,
	// 6 inactive, 7 only a landline, 8 already in Raynet, 9 taken from the protection.
	const rows: [number, string, string | null, string, string | null, boolean][] = [
		[1, 'PO', 'owned', '+420603000001', 'TM', true],
		[2, 'FO', 'missing_in_siebel', '+420603000002', 'O2', true],
		[3, 'PO', 'owned', '+420603000003', 'VF', true],
		[4, 'PO', 'owned', '+420603000004', null, true],
		[5, 'PO', 'other_owner', '+420603000005', 'TM', true],
		[6, 'PO', 'owned', '+420603000006', 'TM', false],
		[7, 'PO', 'owned', '+420555000007', null, true],
		[8, 'PO', 'owned', '+420603000008', 'TM', true],
		[9, 'PO', 'owned', '+420603000009', 'TM', true]
	];
	for (const [n, type, outcome, phone, operator, valid] of rows) {
		await db.run(`insert into companies (ico, name, state, holder_type, subject_type, ico_valid) values ($1, $2, 'v_poolu', 'neznamo', $3, $4)`, [ico(n), `Firma ${n}`, type, valid]);
		await db.run(`insert into company_phones (ico, phone, is_primary, operator) values ($1, $2, true, $3)`, [ico(n), phone, operator]);
		await db.run(`insert into cohort_members (cohort_id, ico, robot_outcome, removed_on) values ($1, $2, $3, $4)`, [cohortId, ico(n), outcome, n === 9 ? '2026-12-15' : null]);
	}
	await db.run(`insert into raynet_ico (ico, contacted, synced_at) values ($1, false, '2026-12-21T05:00:00Z')`, [ico(8)]);
});
afterAll(async () => {
	await db.close();
});

describe('leads of a batch in Raynet', () => {
	it('previews who goes and why the others do not', async () => {
		const p = await call('raynet.leadsPreview', { cohortId });
		expect(p.counts).toEqual({ candidates: 7, created: 0, inactive: 1, noMobile: 1, vodafone: 1, operatorUnknown: 1, inRaynet: 1, ready: 2 });
		expect(p.sample.map((r: any) => r.ico)).toEqual([ico(1), ico(2)]);
		expect(p).toMatchObject({ contactSources: ['ACQ VLASTNI'], defaultSource: null, ownerFound: true });
		expect(sent).toEqual([]);
	});

	it('creates the leads with the allowed fields only and keeps their ids', async () => {
		await expect(call('raynet.leadsCreateNext', { cohortId, contactSource: 'Neznámý' })).rejects.toMatchObject({ code: 'raynet_source_missing' });
		const first = await call('raynet.leadsCreateNext', { cohortId, contactSource: 'ACQ VLASTNI', limit: 1 });
		expect(first).toMatchObject({ created: 1, failed: 0, remaining: 1, error: null });
		const second = await call('raynet.leadsCreateNext', { cohortId, contactSource: 'ACQ VLASTNI' });
		expect(second).toMatchObject({ created: 1, remaining: 0 });
		expect(sent).toEqual([
			{ topic: 'Várka test', priority: 'DEFAULT', companyName: 'Firma 1', regNumber: ico(1), contactInfo: { tel1: '+420603000001' }, owner: 77, contactSource: 61, category: 202, territory: 2 },
			{ topic: 'Várka test', priority: 'DEFAULT', companyName: 'Firma 2', regNumber: ico(2), contactInfo: { tel1: '+420603000002' }, owner: 77, contactSource: 61, category: 203, territory: 1 }
		]);
		// Nothing is sent twice.
		expect(await call('raynet.leadsCreateNext', { cohortId, contactSource: 'ACQ VLASTNI' })).toMatchObject({ created: 0, remaining: 0 });
		expect(sent.length).toBe(2);
		const p = await call('raynet.leadsPreview', { cohortId });
		expect(p.counts).toMatchObject({ created: 2, ready: 0 });
		expect(p.defaultSource).toBe('ACQ VLASTNI');
	});

	it('counts how far the calling got', async () => {
		let o = await call('raynet.cohortOutreach', { cohortId });
		expect(o).toMatchObject({ handed: 2, waitingForSync: 2, called: 0, notCalled: 0 });
		// After the next reading of Raynet: one lead called, one still new; plus a lead imported by hand.
		await db.run(
			`insert into raynet_leads (raynet_id, ico, status, phase, lead_date, run_id) values
			 (500, $1, 'B_ACTIVE', 'Dovoláno - nezájem', '2026-12-21', now()), (501, $2, 'A_NEW', 'Nový', '2026-12-21', now()),
			 (900, $3, 'B_ACTIVE', 'Nedovoláno 1x', '2026-12-12', now()), (901, $4, 'B_ACTIVE', 'Odložený', '2026-01-01', now())`,
			[ico(1), ico(2), ico(8), ico(3)]
		);
		o = await call('raynet.cohortOutreach', { cohortId });
		expect(o).toMatchObject({ handed: 3, waitingForSync: 0, called: 2, notCalled: 1 });
		expect(o.phases).toEqual([
			{ phase: 'Dovoláno - nezájem', count: 1, called: true },
			{ phase: 'Nedovoláno 1x', count: 1, called: true },
			{ phase: 'Nový', count: 1, called: false }
		]);
	});
});
