// A batch for cleaning from the list sent to the robot to the extension file. In-memory database,
// fictional IČO.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openDb } from '../db.ts';
import type { Db } from '../db.ts';
import { systemCtx } from '../context.ts';
import type { Ctx } from '../context.ts';
import { icoFromPrefix } from '../../ico.ts';
import { methods as importMethods } from './imports.ts';
import { methods as cohortMethods } from './cohorts.ts';
import { methods as companyMethods } from './companies.ts';
import { methods as returnMethods } from './returns.ts';

let db: Db;
let ctx: Ctx;
const all = { ...importMethods, ...cohortMethods, ...companyMethods, ...returnMethods };
const call = (name: string, args: unknown = {}) => all[name](ctx, args) as Promise<any>;
const ico = (n: number) => icoFromPrefix(9930000 + n);
let cohortId: number;

async function runImport(start: Record<string, unknown>, rows: { rowNo: number; data: Record<string, unknown> }[]) {
	const imp = await call('imports.start', { filename: 'davka.xlsx', sheetName: 'A', declaredRows: rows.length, emptyRows: 0, ...start });
	await call('imports.appendRows', { id: imp.id, rows });
	let state = await call('imports.validate', { id: imp.id });
	while (!state.done) state = await call('imports.validate', { id: imp.id });
	let applied = await call('imports.apply', { id: imp.id, confirm: true });
	while (!applied.done) applied = await call('imports.apply', { id: imp.id });
	return applied.import;
}

beforeAll(async () => {
	db = await openDb({ dir: 'memory' });
	ctx = systemCtx(db, { now: () => new Date('2026-11-30T10:00:00Z'), actor: { id: null, name: 'Test' } });
	// IČO 5 already has an owner: it may be listed in a batch, but the batch must not move it.
	await db.run(`insert into companies (ico, name, state, holder_type, holder_login) values ($1, 'U obchodníka', 'login_oz', 'login_oz', 'TEST_OZ')`, [ico(5)]);
});
afterAll(async () => {
	await db.close();
});

describe('a batch sent to the robot', () => {
	it('is created by an import with the purpose "cleaning" and sends its IČO to the robot', async () => {
		await expect(call('imports.start', { filename: 'a.xlsx', declaredRows: 1, mapping: { ico: ['IČO'] }, purpose: 'cleaning' })).rejects.toMatchObject({
			code: 'cohort_name_missing'
		});
		const imp = await runImport(
			{ mapping: { ico: ['IČO'], name: ['Název'] }, purpose: 'cleaning', cohortName: 'Očištění 30. 11. 2026' },
			[1, 2, 3, 4, 5].map((n) => ({ rowNo: n + 1, data: { ico: ico(n), name: `Testovací ${n}` } }))
		);
		expect(imp).toMatchObject({ purpose: 'cleaning', cohortName: 'Očištění 30. 11. 2026' });
		cohortId = imp.cohortId;
		expect(cohortId).toBeGreaterThan(0);
		const { rows } = await call('cohorts.list');
		expect(rows[0]).toMatchObject({ name: 'Očištění 30. 11. 2026', status: 'at_robot', sent_on: '2026-11-30', sent: 5, owned: 0, no_answer: 5 });
		const states = await db.query<{ ico: string; state: string }>(`select ico, state from companies where ico = any($1::char(8)[]) order by ico`, [[1, 2, 3, 4, 5].map(ico)]);
		expect(states.map((s) => s.state)).toEqual(['u_robota_ocisteni', 'u_robota_ocisteni', 'u_robota_ocisteni', 'u_robota_ocisteni', 'login_oz']);
		const history = await db.one<{ n: number }>(`select count(*)::int as n from company_state_history where reason_code = 'robot_uploaded' and cohort_id = $1`, [cohortId]);
		expect(history!.n).toBe(4);
		// The same name cannot be used twice.
		await expect(
			call('imports.start', { filename: 'a.xlsx', declaredRows: 1, mapping: { ico: ['IČO'] }, purpose: 'cleaning', cohortName: 'Očištění 30. 11. 2026' })
		).rejects.toMatchObject({ code: 'cohort_name_taken' });
	});

	it('takes the answer of the robot: ours, another owner, missing in Siebel, no answer', async () => {
		await expect(
			call('imports.start', { filename: 'r.xlsx', declaredRows: 1, mapping: { ico: ['IČO'] }, purpose: 'robot_result', cohortId })
		).rejects.toMatchObject({ code: 'robot_column_missing' });
		await runImport({ mapping: { ico: ['IČO'], robot_status: ['Stav z robota'] }, purpose: 'robot_result', cohortId }, [
			{ rowNo: 2, data: { ico: ico(1), robot_status: 'ANO' } },
			{ rowNo: 3, data: { ico: ico(2), robot_status: 'NE' } },
			{ rowNo: 4, data: { ico: ico(3), robot_status: 'ANO - doplň do Siebelu' } }
		]);
		const { cohort, imports } = await call('cohorts.get', { id: cohortId });
		expect(cohort).toMatchObject({ status: 'on_superuser', result_on: '2026-11-30', sent: 5, owned: 1, other_owner: 1, missing: 1, no_answer: 2, held: 1, extendable: 1 });
		expect(cohort.first_end_on).toBe('2026-12-30');
		expect(imports.map((i: any) => i.purpose)).toEqual(['cleaning', 'robot_result']);
		const rows = await db.query<Record<string, any>>(`select ico, state, holder_type from companies where ico = any($1::char(8)[]) order by ico`, [[1, 2, 3, 4].map(ico)]);
		expect(rows).toEqual([
			{ ico: ico(1), state: 'superuser', holder_type: 'superuser' },
			{ ico: ico(2), state: 'robot_ne', holder_type: 'jiny_partner' }, // another partner holds it: Robot – NE
			{ ico: ico(3), state: 'neni_v_siebelu', holder_type: 'neznamo' },
			{ ico: ico(4), state: 'u_robota_ocisteni', holder_type: 'neznamo' } // no answer yet
		]);
	});

	it('can be filtered in the list of IČO by batch and by what the robot answered', async () => {
		const list = (filter: Record<string, unknown>) => call('companies.list', { filter }).then((r: any) => r.rows.map((x: any) => x.ico));
		expect(await list({ cohortId: [String(cohortId)] })).toEqual([1, 2, 3, 4, 5].map(ico));
		expect(await list({ cohortId: [String(cohortId)], robotOutcome: ['other_owner'] })).toEqual([ico(2)]);
		expect(await list({ cohortId: [String(cohortId)], robotOutcome: ['-'] })).toEqual([ico(4), ico(5)]);
		expect(await list({ robotOutcome: ['owned', 'missing_in_siebel'] })).toEqual([ico(1), ico(3)]);
	});

	it('gives the extension file for the batch only', async () => {
		// Another IČO of ours outside the batch must not get into the file.
		await db.run(
			`insert into companies (ico, name, state, holder_type, holder_login, owned_from, ownership_ends_on) values ($1, 'Mimo dávku', 'superuser', 'superuser', 'KAJZAR2', '2026-11-30', '2026-12-30')`,
			[ico(9)]
		);
		const file = await call('returns.file', { cohortId });
		expect(file.rows).toEqual([[ico(1), 'Prodloužit o 30 dnů']]);
		expect(await call('returns.confirm', { id: file.id })).toEqual({ extended: 1, returned: 0 });
		const { cohort, files } = await call('cohorts.get', { id: cohortId });
		expect(cohort).toMatchObject({ held: 1, extendable: 0, first_end_on: '2027-01-29' });
		expect(files).toHaveLength(1);
		expect(files[0]).toMatchObject({ total: 1, extended_count: 1 });
	});
});

describe('a batch cleaned outside the application', () => {
	it('takes a list that already carries the answer, with the day it came back', async () => {
		const start = { mapping: { ico: ['ICO'], robot_status: ['RESULT'] }, purpose: 'cleaning', cohortName: 'Hotová várka' };
		await expect(
			call('imports.start', { ...start, filename: 'a.xlsx', declaredRows: 1, resultOn: '2026-12-01' })
		).rejects.toMatchObject({ code: 'result_on_future' });
		const imp = await runImport({ ...start, resultOn: '2026-11-20' }, [
			{ rowNo: 2, data: { ico: ico(21), robot_status: 'Ano' } },
			{ rowNo: 3, data: { ico: ico(22), robot_status: 'Ne' } },
			{ rowNo: 4, data: { ico: ico(23), robot_status: 'Ano - Doplň do Siebelu' } }
		]);
		const { cohort } = await call('cohorts.get', { id: imp.cohortId });
		expect(cohort).toMatchObject({
			status: 'on_superuser', phase: 'protection', sent_on: '2026-11-20', result_on: '2026-11-20', first_end_on: '2026-12-20',
			sent: 3, owned: 1, other_owner: 1, missing: 1, no_answer: 0, held: 1
		});
	});
});
