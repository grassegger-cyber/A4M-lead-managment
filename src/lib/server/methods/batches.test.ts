// The simple model of 14. 12. 2026: a batch assembled from a filter, checked in ARES and with the
// operator, sent to the robot, its answer, IČO taken from the protection, final statuses and the
// file of statuses. In-memory database, fictional IČO, ARES and CheckMobi replaced by stubs.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openDb } from '../db.ts';
import type { Db } from '../db.ts';
import { systemCtx } from '../context.ts';
import type { Ctx, Services } from '../context.ts';
import { icoFromPrefix } from '../../ico.ts';
import { methods as importMethods } from './imports.ts';
import { methods as cohortMethods } from './cohorts.ts';
import { methods as companyMethods } from './companies.ts';
import { methods as editMethods, normalizePhone } from './company-edit.ts';
import { methods as returnMethods } from './returns.ts';

let db: Db;
let ctx: Ctx;
const all = { ...importMethods, ...cohortMethods, ...companyMethods, ...editMethods, ...returnMethods };
const call = (name: string, args: unknown = {}) => all[name](ctx, args) as Promise<any>;
const ico = (n: number) => icoFromPrefix(9950000 + n);
const today = '2026-12-14';

// ---------- stubs of ARES and CheckMobi ----------
/** IČO 1–6 are active, 7 dissolved, 8 not found. */
function aresSubject(icoValue: string) {
	const n = Number(icoValue.slice(0, 7)) - 9950000;
	if (n === 8) return null;
	return {
		ico: icoValue,
		obchodniJmeno: `ARES firma ${n}`,
		pravniForma: n % 2 ? '101' : '112',
		datumVzniku: `20${10 + n}-03-01`,
		datumZaniku: n === 7 ? '2025-06-30' : undefined,
		czNace: ['47110', '62010'],
		sidlo: { kodKraje: 132, kodOkresu: 3807 },
		seznamRegistraci: { stavZdrojeVr: n % 2 ? 'NEEXISTUJICI' : 'AKTIVNI', stavZdrojeRzp: 'AKTIVNI' }
	};
}
const lookups: string[] = [];
let creditLeft = Infinity;
/** HTTP status of the answer without credit; its own code 5 decides, not the status. */
let creditStatus = 400;
/** How many of the next lookups CheckMobi refuses as too many at once. */
let busyAnswers = 0;
const services: Services = {
	secret: (name) => (name === 'CHECKMOBI_API_KEY' ? 'test-key' : undefined),
	sleep: async () => {},
	fetch: (async (input: string | URL | Request, init?: RequestInit) => {
		const url = String(input);
		const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
		if (url.includes('checkmobi')) {
			const phone = decodeURIComponent(url.split('/').pop()!);
			if (creditLeft <= 0) return json({ code: 5, error: 'Insufficient funds' }, creditStatus);
			if (busyAnswers > 0) {
				busyAnswers--;
				return json({ error: 'Too many requests' }, 429);
			}
			creditLeft--;
			lookups.push(phone);
			// Numbers ending in 3 are Vodafone, the rest T-Mobile.
			return json({ current_network: { mcc: '230', mnc: phone.endsWith('3') ? '03' : '01' } });
		}
		if (url.endsWith('/vyhledat') && url.includes('-rzp')) return json({ ekonomickeSubjekty: [] });
		if (url.endsWith('/vyhledat')) {
			const body = JSON.parse(String(init?.body ?? '{}')) as { ico: string[] };
			return json({ ekonomickeSubjekty: body.ico.map(aresSubject).filter(Boolean) });
		}
		const single = aresSubject(url.split('/').pop()!);
		return single ? json(single) : json({ kod: 'NENALEZENO' }, 404);
	}) as typeof fetch
};

beforeAll(async () => {
	db = await openDb({ dir: 'memory' });
	ctx = systemCtx(db, { now: () => new Date(`${today}T10:00:00Z`), actor: { id: null, name: 'Test' }, services });
	for (let n = 1; n <= 8; n++) {
		await db.run(`insert into companies (ico, name, state, holder_type) values ($1, $2, 'v_poolu', 'neznamo')`, [ico(n), n === 2 ? 'Vlastní název' : null]);
	}
	// 9: another partner holds it (may go again), 10: waits at the robot in another batch (may not).
	await db.run(`insert into companies (ico, state, holder_type) values ($1, 'robot_ne', 'jiny_partner'), ($2, 'u_robota_ocisteni', 'neznamo')`, [ico(9), ico(10)]);
	const phones: [number, string][] = [
		[1, '+420603000011'],
		[1, '+420585000000'], // landline: never sent to CheckMobi
		[2, '+420604000021'],
		[3, '+420605000033'],
		[4, '+420606000041']
	];
	for (const [n, phone] of phones) await db.run(`insert into company_phones (ico, phone, is_primary) values ($1, $2, true) on conflict do nothing`, [ico(n), phone]);
});
afterAll(async () => {
	await db.close();
});

let id: number;

describe('a batch assembled from a filter', () => {
	it('takes only IČO that may go to the robot and starts as a draft', async () => {
		const created = await call('cohorts.createFromFilter', { name: 'Várka 1', search: '995' });
		expect(created).toMatchObject({ added: 9, skipped: 1 });
		id = created.id;
		const { cohort } = await call('cohorts.get', { id });
		expect(cohort).toMatchObject({ status: 'draft', origin: 'filter', phase: 'draft', sent: 9 });
		// Nothing moved yet.
		const moved = await db.one<{ n: number }>(`select count(*)::int as n from companies where state = 'u_robota_ocisteni'`);
		expect(moved!.n).toBe(1);
		await expect(call('cohorts.createFromFilter', { name: 'Várka 1', search: '995' })).rejects.toMatchObject({ code: 'cohort_name_taken' });
	});

	it('checks the IČO in ARES: fills missing data, marks inactive ones', async () => {
		const result = await call('cohorts.aresNext', { id });
		expect(result).toMatchObject({ checked: 9, inactive: 2, notFound: 1, deactivated: 2, remaining: 0 });
		const rows = await db.query<Record<string, any>>(
			`select ico, name, state, ico_valid, ares_note, subject_type, region_code, district_code, founded_on, nace_codes
			 from companies where ico = any($1::char(8)[]) order by ico`,
			[[1, 2, 7, 8, 9].map(ico)]
		);
		expect(rows[0]).toMatchObject({ name: 'ARES firma 1', state: 'v_poolu', ico_valid: true, ares_note: null, subject_type: 'FO', region_code: '132', district_code: '3807', founded_on: '2011-03-01' });
		expect(rows[0].nace_codes).toEqual(['47110', '62010']);
		expect(rows[1]).toMatchObject({ name: 'Vlastní název', subject_type: 'PO' }); // never overwritten
		expect(rows[2]).toMatchObject({ state: 'neaktivni_ico', ico_valid: false, ares_note: 'Zaniklo 30. 06. 2025' });
		expect(rows[3]).toMatchObject({ state: 'neaktivni_ico', ico_valid: false, ares_note: 'Nenalezeno v ARES' });
		// 9 is held by another partner: active in ARES (odd IČO without VR, RŽP active).
		expect(rows[4]).toMatchObject({ state: 'robot_ne', ico_valid: true });
		const changes = await db.one<{ n: number }>(`select count(*)::int as n from company_changes where source = 'ares' and ico = $1`, [ico(1)]);
		expect(changes!.n).toBeGreaterThan(3);
		// Checked again within the setting ares.max_age_days: nothing to do.
		expect(await call('cohorts.aresNext', { id })).toMatchObject({ checked: 0, remaining: 0 });
	});

	it('checks the operator of mobile numbers only, without asking twice', async () => {
		const { checks } = await call('cohorts.get', { id });
		expect(checks).toMatchObject({ operator_due: 4, inactive: 2, no_phone: 5 });
		let result = await call('cohorts.operatorNext', { id, limit: 3 });
		expect(result).toMatchObject({ checked: 3, vodafone: 1, remaining: 1 });
		result = await call('cohorts.operatorNext', { id, afterId: result.lastId, limit: 3 });
		expect(result).toMatchObject({ checked: 1, remaining: 0 });
		expect(lookups).toHaveLength(4);
		expect(lookups).not.toContain('+420585000000');
		expect((await call('cohorts.get', { id })).checks).toMatchObject({ operator_due: 0, vodafone: 1 });
		const phone = await db.one<Record<string, any>>(`select operator, operator_mccmnc, operator_name from company_phones where phone = '+420605000033'`);
		expect(phone).toEqual({ operator: 'VF', operator_mccmnc: '23003', operator_name: 'Vodafone' });
	});

	it('stops when CheckMobi runs out of credit and goes on later', async () => {
		await db.run(`update company_phones set operator_verified_at = null`);
		lookups.length = 0;
		creditLeft = 2;
		const result = await call('cohorts.operatorNext', { id, limit: 10 });
		expect(result).toMatchObject({ checked: 2, stopped: true, remaining: 0, lastId: 0, failed: 0, error: 'Na účtu CheckMobi došel kredit.' });
		for (creditStatus of [400, 402, 403]) {
			await expect(call('cohorts.operatorNext', { id, limit: 30 })).rejects.toMatchObject({ message: 'Na účtu CheckMobi došel kredit.' });
		}
		expect(result.error).toContain('kredit');
		creditLeft = Infinity;
		busyAnswers = 2; // asked again after a while, nothing is lost or marked as failed
		expect(await call('cohorts.operatorNext', { id, afterId: result.lastId, limit: 10 })).toMatchObject({ checked: 2, failed: 0, remaining: 0 });
		expect(lookups).toHaveLength(4);
	});

	it('removes IČO from the draft: one by one and whole groups', async () => {
		expect(await call('cohorts.removeMembers', { id, view: 'inactive' })).toEqual({ removed: 2 });
		expect(await call('cohorts.removeMembers', { id, view: 'vodafone' })).toEqual({ removed: 1 });
		expect(await call('cohorts.removeMembers', { id, icos: [ico(6)] })).toEqual({ removed: 1 });
		const members = await call('cohorts.members', { id });
		expect(members.rows.map((r: any) => r.ico)).toEqual([1, 2, 4, 5, 9].map(ico));
		expect(members.rows[0]).toMatchObject({ phone: '+420603000011', operator: 'TM', phone_count: 2 });
	});

	it('gives the request file for the robot and moves the IČO when the batch is sent', async () => {
		const file = await call('cohorts.requestFile', { id });
		expect(file).toMatchObject({ filename: 'newRequests_Potencial_nerozpoznane.xlsx', sheet: 'requests', icoHeader: 'ICO', loginHeader: 'LOGIN', login: 'KAJZARJ2' });
		expect(file.icos).toEqual([1, 2, 4, 5, 9].map(ico));
		await expect(call('cohorts.markSent', { id, sentOn: '2026-12-20' })).rejects.toMatchObject({ code: 'date_future' });
		expect(await call('cohorts.markSent', { id, sentOn: today })).toEqual({ sent: 5, left: 0 });
		const states = await db.query<{ state: string; cohort_id: number }>(
			`select state, cohort_id from companies where ico = any($1::char(8)[]) order by ico`,
			[[1, 9].map(ico)]
		);
		expect(states).toEqual([
			{ state: 'u_robota_ocisteni', cohort_id: id },
			{ state: 'u_robota_ocisteni', cohort_id: id }
		]);
		const before = await db.one<{ state_before: string }>(`select state_before from cohort_members where cohort_id = $1 and ico = $2`, [id, ico(9)]);
		expect(before!.state_before).toBe('robot_ne');
		expect((await call('cohorts.get', { id })).cohort).toMatchObject({ status: 'at_robot', sent_on: today, phase: 'waiting' });
		await expect(call('cohorts.removeMembers', { id, icos: [ico(1)] })).rejects.toMatchObject({ code: 'cohort_not_draft' });
	});

	it('takes the answer of the robot with the day it came back', async () => {
		const imp = await call('imports.start', {
			filename: 'vysledek.xlsx',
			declaredRows: 4,
			mapping: { ico: ['ICO'], robot_status: ['RESULT'] },
			purpose: 'robot_result',
			cohortId: id,
			resultOn: '2026-12-12'
		});
		await call('imports.appendRows', {
			id: imp.id,
			rows: [
				{ rowNo: 2, data: { ico: ico(1), robot_status: 'ANO' } },
				{ rowNo: 3, data: { ico: ico(2), robot_status: 'ANO' } },
				{ rowNo: 4, data: { ico: ico(4), robot_status: 'NE' } },
				{ rowNo: 5, data: { ico: ico(5), robot_status: 'ANO - doplň do Siebelu' } }
			]
		});
		let state = await call('imports.validate', { id: imp.id });
		while (!state.done) state = await call('imports.validate', { id: imp.id });
		let applied = await call('imports.apply', { id: imp.id, confirm: true });
		while (!applied.done) applied = await call('imports.apply', { id: imp.id });
		const rows = await db.query<Record<string, any>>(
			`select ico, state, holder_type, owned_from, ownership_ends_on from companies where ico = any($1::char(8)[]) order by ico`,
			[[1, 4, 5].map(ico)]
		);
		expect(rows).toEqual([
			{ ico: ico(1), state: 'superuser', holder_type: 'superuser', owned_from: '2026-12-12', ownership_ends_on: '2027-01-11' },
			{ ico: ico(4), state: 'robot_ne', holder_type: 'jiny_partner', owned_from: null, ownership_ends_on: null },
			{ ico: ico(5), state: 'neni_v_siebelu', holder_type: 'neznamo', owned_from: null, ownership_ends_on: null }
		]);
		const { cohort } = await call('cohorts.get', { id });
		expect(cohort).toMatchObject({ result_on: '2026-12-12', owned: 2, other_owner: 1, missing: 1, no_answer: 1, held: 2, phase: 'protection' });
		await expect(
			call('imports.start', { filename: 'r.xlsx', declaredRows: 1, mapping: { ico: ['ICO'], robot_status: ['RESULT'] }, purpose: 'robot_result', cohortId: id, resultOn: '2026-12-31' })
		).rejects.toMatchObject({ code: 'result_on_future' });
	});

	it('corrects the day the answer came back and moves the protection with it', async () => {
		await expect(call('cohorts.update', { id, resultOn: '2026-12-31' })).rejects.toMatchObject({ code: 'result_on_future' });
		await db.run(`update cohorts set sent_on = '2026-12-10' where id = $1`, [id]);
		await expect(call('cohorts.update', { id, resultOn: '2026-12-09' })).rejects.toMatchObject({ code: 'result_before_sent' });
		expect(await call('cohorts.update', { id, resultOn: '2026-12-11' })).toEqual({ ok: true, moved: 2 });
		const row = () => db.one(`select owned_from, ownership_ends_on from companies where ico = $1`, [ico(1)]);
		expect(await row()).toEqual({ owned_from: '2026-12-11', ownership_ends_on: '2027-01-10' });
		expect((await call('cohorts.get', { id })).cohort).toMatchObject({ result_on: '2026-12-11', first_end_on: '2027-01-10' });
		expect(await call('cohorts.update', { id, resultOn: '2026-12-12' })).toEqual({ ok: true, moved: 2 });
		expect(await row()).toEqual({ owned_from: '2026-12-12', ownership_ends_on: '2027-01-11' });
		await db.run(`update cohorts set sent_on = $2 where id = $1`, [id, today]);
	});

	it('after the answer of the robot checks the operator only where the answer was not NE', async () => {
		const before = (await call('cohorts.get', { id })).checks.operator_due;
		// A new unverified mobile number of an IČO with ANO and of one with NE.
		await db.run(`insert into company_phones (ico, phone) values ($1, '+420608111001'), ($2, '+420608111004')`, [ico(1), ico(4)]);
		expect((await call('cohorts.get', { id })).checks.operator_due).toBe(before + 1);
		lookups.length = 0;
		let result = await call('cohorts.operatorNext', { id, limit: 30 });
		while (result.remaining) result = await call('cohorts.operatorNext', { id, afterId: result.lastId, limit: 30 });
		expect(lookups).toContain('+420608111001');
		expect(lookups).not.toContain('+420608111004');
		expect((await call('cohorts.get', { id })).checks.operator_due).toBe(0);
		// "Nothing due" alone would also be true without any number: the IČO without a mobile are counted.
		const { checks, cohort } = await call('cohorts.get', { id });
		expect(checks.operator_icos).toBe(cohort.owned + cohort.missing);
		await db.run(`update company_phones set phone = '+420212000001' where phone = '+420608111001'`);
		const mobiles = await db.one<{ n: number }>(
			`select count(distinct p.ico)::int as n from company_phones p join cohort_members m on m.ico = p.ico
			 where m.cohort_id = $1 and m.robot_outcome <> 'other_owner' and p.phone ~ '^[+]420[67][0-9]{8}$'`,
			[id]
		);
		expect((await call('cohorts.get', { id })).checks.operator_no_mobile).toBe(checks.operator_icos - mobiles!.n);
		await db.run(`update company_phones set phone = '+420608111001' where phone = '+420212000001'`);
	});

	it('marks an IČO taken from the protective user and can undo it', async () => {
		expect(await call('cohorts.markRemoved', { id, icos: [ico(2), ico(4)], removedOn: '2026-12-13', note: 'E-mail z Vodafonu' })).toEqual({ marked: 1 });
		const removed = await db.one<Record<string, any>>(`select state, holder_type from companies where ico = $1`, [ico(2)]);
		expect(removed).toEqual({ state: 'odebrano', holder_type: 'jiny_partner' });
		expect((await call('cohorts.members', { id, view: 'removed' })).rows).toMatchObject([{ ico: ico(2), removed_on: '2026-12-13', removed_note: 'E-mail z Vodafonu' }]);
		await call('cohorts.undoRemoved', { id, ico: ico(2) });
		expect(await db.one(`select state, holder_type, holder_login from companies where ico = $1`, [ico(2)])).toEqual({
			state: 'superuser',
			holder_type: 'superuser',
			holder_login: 'KAJZARJ2'
		});
		await call('cohorts.markRemoved', { id, icos: [ico(2)], removedOn: '2026-12-13' });
		expect((await call('cohorts.get', { id })).cohort).toMatchObject({ held: 1, removed: 1 });
	});

	it('puts the final status into the file of statuses and returns the IČO', async () => {
		await expect(call('cohorts.setStatus', { id, icos: [ico(4)], status: 'interest' })).rejects.toMatchObject({ code: 'nothing_updated' });
		await expect(call('cohorts.setStatus', { id, icos: [ico(1)], status: 'bad' })).rejects.toMatchObject({ code: 'status_invalid' });
		// An IČO with NE is never extended, not even when we still hold it from an earlier batch.
		const before = await db.one<Record<string, any>>(`select state, holder_type, ownership_ends_on from companies where ico = $1`, [ico(4)]);
		await db.run(`update companies set state = 'superuser', holder_type = 'superuser', ownership_ends_on = '2027-01-10' where ico = $1`, [ico(4)]);
		// Without a status the file extends the IČO.
		let file = await call('returns.file', { cohortId: id });
		expect(file.rows).toEqual([[ico(1), 'Prodloužit o 30 dnů']]);
		await call('returns.cancel', { id: file.id });
		await db.run(`update companies set state = $2, holder_type = $3, ownership_ends_on = $4 where ico = $1`, [ico(4), before!.state, before!.holder_type, before!.ownership_ends_on]);
		expect(await call('cohorts.setStatus', { id, icos: [ico(1)], status: 'interest' })).toEqual({ updated: 1 });
		file = await call('returns.file', { cohortId: id });
		expect(file).toMatchObject({ extendCount: 0, statusCount: 1, blankCount: 0 });
		expect(file.rows).toEqual([[ico(1), 'Dovoláno – zájem']]);
		expect(await call('returns.confirm', { id: file.id })).toEqual({ extended: 0, returned: 1 });
		expect(await db.one(`select state, holder_type from companies where ico = $1`, [ico(1)])).toEqual({ state: 'vraceno', holder_type: 'neznamo' });
		const member = await db.one<Record<string, any>>(`select planned_status, status_sent_on from cohort_members where cohort_id = $1 and ico = $2`, [id, ico(1)]);
		expect(member).toEqual({ planned_status: 'interest', status_sent_on: today });
		expect((await call('cohorts.get', { id })).cohort).toMatchObject({ held: 0, returned: 1, phase: 'done' });
		// A returned IČO may go to a new batch.
		expect(await call('cohorts.createFromFilter', { name: 'Várka 2', search: ico(1) })).toMatchObject({ added: 1 });
	});

	it('lists the history of batches in the detail of an IČO', async () => {
		const detail = await call('companies.get', { ico: ico(1) });
		expect(detail.batches.map((b: any) => [b.name, b.robot_outcome, b.planned_status])).toEqual([
			['Várka 2', null, null],
			['Várka 1', 'owned', 'interest']
		]);
		expect(detail.company.ares_note).toBeNull();
	});

	it('a draft can be deleted, a sent batch cannot', async () => {
		const { rows } = await call('cohorts.list');
		const draft = rows.find((r: any) => r.name === 'Várka 2');
		await call('cohorts.delete', { id: draft.id });
		await expect(call('cohorts.delete', { id })).rejects.toMatchObject({ code: 'cohort_not_draft' });
	});
});

describe('filters for a new batch', () => {
	const list = async (filter: Record<string, unknown>) =>
		(await call('companies.list', { search: '995', filter, pageSize: 100 })).rows.map((r: any) => r.ico);

	it('filters by year founded, field of business and the last batch', async () => {
		expect(await list({ foundedFrom: 2014, foundedTo: 2015 })).toEqual([4, 5].map(ico));
		expect(await list({ nace: ['4711'] })).toHaveLength(8); // 8 not in ARES, 10 never checked
		expect(await list({ nace: ['01'] })).toEqual([]);
		// Never sent to the robot: the draft does not count, the inactive and removed ones were not sent.
		expect(await list({ lastBatch: 'never' })).toEqual([3, 6, 7, 8, 10].map(ico));
		expect(await list({ lastBatch: 'older', lastBatchDays: 30 })).toEqual([3, 6, 7, 8, 10].map(ico));
		await expect(call('companies.list', { filter: { lastBatch: 'yesterday' } })).rejects.toMatchObject({ code: 'filter_invalid' });
	});
});

describe('the detail of one IČO', () => {
	it('adds a phone with a person and its role and edits them', async () => {
		expect(normalizePhone('603 123 456')).toBe('+420603123456');
		expect(normalizePhone('00420 603 123 456')).toBe('+420603123456');
		expect(normalizePhone('12')).toBeNull();
		const { id: phoneId } = await call('company.addPhone', { ico: ico(6), phone: '777 111 222', contactName: 'Jana Testová', contactRole: 'jednatelka' });
		await expect(call('company.addPhone', { ico: ico(6), phone: '+420777111222' })).rejects.toMatchObject({ code: 'phone_exists' });
		await call('company.savePhone', { id: phoneId, contactRole: 'majitelka' });
		const detail = await call('companies.get', { ico: ico(6) });
		expect(detail.phones).toMatchObject([{ phone: '+420777111222', is_primary: true, contact_name: 'Jana Testová', contact_role: 'majitelka' }]);
		expect(detail.changes.map((c: any) => c.field)).toEqual(expect.arrayContaining(['phone_added', 'contact_role']));
	});

	it('sets a state by hand with a note, but not the states of a batch', async () => {
		await expect(call('company.setState', { ico: ico(6), toState: 'superuser' })).rejects.toMatchObject({ code: 'state_not_manual' });
		await call('company.setState', { ico: ico(6), toState: 'robot_ne', note: 'Zjištěno telefonicky' });
		const history = await db.one<Record<string, any>>(
			`select from_state, to_state, to_holder, note, reason_code from company_state_history where ico = $1 order by id desc limit 1`,
			[ico(6)]
		);
		expect(history).toEqual({ from_state: 'v_poolu', to_state: 'robot_ne', to_holder: 'jiny_partner', note: 'Zjištěno telefonicky', reason_code: 'manual_state' });
		await expect(call('company.setState', { ico: ico(6), toState: 'v_poolu', expectedFromState: 'v_poolu' })).rejects.toMatchObject({ code: 'state_changed' });
	});

	it('checks ARES and the operator of one IČO', async () => {
		await db.run(`update companies set ico_verified_at = null where ico = $1`, [ico(7)]);
		expect(await call('company.checkAres', { ico: ico(7) })).toMatchObject({ checked: 1, inactive: 1 });
		lookups.length = 0;
		expect(await call('company.checkOperator', { ico: ico(6) })).toMatchObject({ checked: 1, vodafone: 0 });
		expect(lookups).toEqual(['+420777111222']);
		await expect(call('company.checkOperator', { ico: ico(7) })).rejects.toMatchObject({ code: 'no_mobile' });
	});
});
