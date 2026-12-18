// company.* methods: changes of one IČO from its detail – phone numbers with the person and its
// role, a manual change of the state with a note, and the ARES / operator check of this one IČO.
import type { Ctx, MethodMap } from '../context.ts';
import { inTransaction } from '../context.ts';
import { AppError } from '../errors.ts';
import { audit } from '../companies-core.ts';
import { parseIco } from '../../ico.ts';
import { stateLabel } from '../../states.ts';
import type { CompanyState } from '../../states.ts';
import { verifyInAres, verifyOperators } from '../verify.ts';
import { isCzechMobile } from '../checkmobi.ts';

/**
 * States Thomas may set by hand. "Ve várce" and "Na ochranném userovi" come only from a batch
 * (sending it, the answer of the robot), so their dates stay right.
 */
import { MANUAL_STATES } from '../../states.ts';
export { MANUAL_STATES };
/** Holder a manual change sets: another partner for "NE" and "Odebráno", unknown otherwise. */
const MANUAL_HOLDER: Record<(typeof MANUAL_STATES)[number], string> = {
	v_poolu: 'neznamo',
	robot_ne: 'jiny_partner',
	neni_v_siebelu: 'neznamo',
	odebrano: 'jiny_partner',
	vraceno: 'neznamo',
	neaktivni_ico: 'neznamo'
};

function requireIco(input: unknown): string {
	const parsed = parseIco(typeof input === 'string' ? input : String(input ?? ''));
	if (!parsed.ok) throw new AppError('ico_invalid', 'Neplatné IČO.');
	return parsed.ico;
}

function text(value: unknown, max: number): string | null {
	if (value === undefined || value === null) return null;
	const t = String(value).trim().slice(0, max);
	return t || null;
}

/** Czech number in the stored form '+420…'; foreign numbers must start with + or 00. */
export function normalizePhone(input: unknown): string | null {
	let digits = String(input ?? '').replace(/[\s\-/().]/g, '');
	if (digits.startsWith('00')) digits = `+${digits.slice(2)}`;
	if (/^\d{9}$/.test(digits)) digits = `+420${digits}`;
	if (/^420\d{9}$/.test(digits)) digits = `+${digits}`;
	return /^\+[0-9]{8,15}$/.test(digits) ? digits : null;
}

async function phoneRow(ctx: Ctx, id: unknown) {
	const phoneId = Math.floor(Number(id));
	if (!Number.isInteger(phoneId) || phoneId < 1) throw new AppError('phone_invalid', 'Chybí telefonní číslo.');
	const row = await ctx.db.one<{ id: number; ico: string; phone: string; contact_name: string | null; contact_role: string | null }>(
		'select id::int as id, ico, phone, contact_name, contact_role from company_phones where id = $1',
		[phoneId]
	);
	if (!row) throw new AppError('phone_not_found', 'Telefonní číslo už neexistuje.', 404);
	return row;
}

async function logChange(ctx: Ctx, ico: string, field: string, oldValue: string | null, newValue: string | null, subject: string | null) {
	await ctx.db.run(
		`insert into company_changes (ico, at, field, old_value, new_value, source, source_ref, subject, actor_name)
		 values ($1, $2, $3, $4, $5, 'manual', null, $6, $7)`,
		[ico, ctx.now(), field, oldValue, newValue, subject, ctx.actor.name]
	);
}

/**
 * Manual state with a note, inside a transaction; also used by the bulk change of the IČO list.
 * Returns true when the IČO already was in that state (nothing written).
 */
export async function applyManualState(
	tx: Ctx,
	ico: string,
	target: (typeof MANUAL_STATES)[number],
	note: string | null,
	expectedFromState?: unknown
): Promise<boolean> {
	const company = await tx.db.one<{ state: CompanyState; holder_type: string | null; holder_login: string | null; cohort_id: number | null }>(
		'select state, holder_type, holder_login, cohort_id from companies where ico = $1 for update',
		[ico]
	);
	if (!company) throw new AppError('company_not_found', `IČO ${ico} v databázi není.`, 404);
	if (expectedFromState && expectedFromState !== company.state) {
		throw new AppError('state_changed', `IČO ${ico} už je ve stavu „${stateLabel(company.state)}“.`, 409);
	}
	if (company.state === target) return true;
	const holder = MANUAL_HOLDER[target];
	await tx.db.run(
		`update companies set state = $2, holder_type = $3, holder_login = null, state_verified_at = $4 where ico = $1`,
		[ico, target, holder, tx.now()]
	);
	await tx.db.run(
		`insert into company_state_history
			(ico, at, from_state, to_state, from_holder, to_holder, reason_code, note, cohort_id, source, actor_id, actor_name)
		 values ($1, $2, $3, $4, $5, $6, 'manual_state', $7, $8, 'manual', $9, $10)`,
		[
			ico,
			tx.now(),
			company.state,
			target,
			company.holder_login ? `${company.holder_type}:${company.holder_login}` : company.holder_type,
			holder,
			note,
			company.cohort_id,
			tx.actor.id,
			tx.actor.name
		]
	);
	await audit(tx, 'company.state_set', {
		entity: 'company',
		entityId: ico,
		description: `IČO ${ico}: stav „${stateLabel(company.state)}“ → „${stateLabel(target)}“ ručně`,
		details: { from: company.state, to: target, note }
	});
	return false;
}

export const methods: MethodMap = {
	/** Person and role at a phone number, main number. args: { id, contactName?, contactRole?, primary? } */
	'company.savePhone': async (ctx, args) => {
		return inTransaction(ctx, async (tx) => {
			const row = await phoneRow(tx, args?.id);
			const name = args?.contactName === undefined ? row.contact_name : text(args.contactName, 120);
			const role = args?.contactRole === undefined ? row.contact_role : text(args.contactRole, 120);
			await tx.db.run('update company_phones set contact_name = $2, contact_role = $3 where id = $1', [row.id, name, role]);
			if (name !== row.contact_name) await logChange(tx, row.ico, 'contact_name', row.contact_name, name, row.phone);
			if (role !== row.contact_role) await logChange(tx, row.ico, 'contact_role', row.contact_role, role, row.phone);
			if (args?.primary === true) {
				await tx.db.run('update company_phones set is_primary = (id = $2) where ico = $1', [row.ico, row.id]);
			}
			await audit(tx, 'company.phone_saved', {
				entity: 'company',
				entityId: row.ico,
				description: `IČO ${row.ico}: upraven kontakt u telefonu`,
				details: { phone_id: row.id, primary: args?.primary === true }
			});
			return { ok: true };
		});
	},

	/** New phone number of a company. args: { ico, phone, contactName?, contactRole? } → { id } */
	'company.addPhone': async (ctx, args) => {
		const ico = requireIco(args?.ico);
		const phone = normalizePhone(args?.phone);
		if (!phone) throw new AppError('phone_invalid', 'Telefonní číslo nemá platný tvar (např. 603 123 456 nebo +420603123456).');
		const name = text(args?.contactName, 120);
		const role = text(args?.contactRole, 120);
		return inTransaction(ctx, async (tx) => {
			if (!(await tx.db.one('select 1 from companies where ico = $1', [ico]))) {
				throw new AppError('company_not_found', `IČO ${ico} v databázi není.`, 404);
			}
			if (await tx.db.one('select 1 from company_phones where ico = $1 and phone = $2', [ico, phone])) {
				throw new AppError('phone_exists', 'Toto číslo už u IČO je.', 409);
			}
			const first = !(await tx.db.one('select 1 from company_phones where ico = $1', [ico]));
			const row = (await tx.db.one<{ id: number }>(
				`insert into company_phones (ico, phone, is_primary, contact_name, contact_role, number_type, source, created_at)
				 values ($1, $2, $3, $4, $5, $6, 'manual', $7) returning id::int as id`,
				[ico, phone, first, name, role, isCzechMobile(phone) ? 'mobile' : null, tx.now()]
			))!;
			await logChange(tx, ico, 'phone_added', null, phone, phone);
			await audit(tx, 'company.phone_added', {
				entity: 'company',
				entityId: ico,
				description: `IČO ${ico}: přidáno telefonní číslo`,
				details: { phone_id: row.id }
			});
			return { id: row.id };
		});
	},

	/**
	 * Manual state with a note (e.g. NE found out by phone, data from Siebel).
	 * args: { ico, toState, note?, expectedFromState? }
	 */
	'company.setState': async (ctx, args) => {
		const ico = requireIco(args?.ico);
		const toState = args?.toState;
		if (!(MANUAL_STATES as readonly unknown[]).includes(toState)) {
			throw new AppError('state_not_manual', 'Tento stav nejde nastavit ručně (vzniká jen ve várce).');
		}
		const target = toState as (typeof MANUAL_STATES)[number];
		const note = text(args?.note, 1000);
		return inTransaction(ctx, async (tx) => {
			const unchanged = await applyManualState(tx, ico, target, note, args?.expectedFromState);
			return { ok: true, unchanged };
		});
	},

	/** ARES for this one IČO. args: { ico } → AresSummary */
	'company.checkAres': async (ctx, args) => {
		const ico = requireIco(args?.ico);
		const summary = await inTransaction(ctx, (tx) => verifyInAres(tx, [ico]));
		await audit(ctx, 'ares.checked', {
			entity: 'company',
			entityId: ico,
			description: `ARES u IČO ${ico}: ${summary.active ? 'aktivní' : summary.notFound ? 'nenalezeno' : 'neaktivní'}`,
			details: { ...summary }
		});
		return summary;
	},

	/** Operator of the mobile numbers of this one IČO (paid, confirmed in the browser). args: { ico } */
	'company.checkOperator': async (ctx, args) => {
		const ico = requireIco(args?.ico);
		const phones = await ctx.db.query<{ id: number }>(
			`select id::int as id from company_phones where ico = $1 and phone ~ '^\\+420[67][0-9]{8}$' order by id limit 20`,
			[ico]
		);
		if (!phones.length) throw new AppError('no_mobile', 'IČO nemá žádné české mobilní číslo, operátora nejde ověřit.');
		return verifyOperators(ctx, phones.map((p) => p.id));
	}
};
