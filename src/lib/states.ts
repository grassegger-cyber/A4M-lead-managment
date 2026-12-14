// IČO states: values exactly as in the specification, Czech labels and dot styles for the UI.

export const STATES = [
	'v_poolu',
	'u_robota_ocisteni',
	'superuser',
	'robot_ne',
	'neni_v_siebelu',
	'odebrano',
	'vraceno',
	'neaktivni_ico',
	// States of the first design (before 14. 12. 2026). Old rows may still have them; nothing sets them.
	've_filtru',
	'login_oz',
	'odvlastneno',
	'plovak',
	'karantena',
	'ztraceno',
	'zakaznik'
] as const;

export type CompanyState = (typeof STATES)[number];

/** The states of the simple model (14. 12. 2026), in the order of the way of an IČO. */
/** States a person may set by hand on one IČO (the others come only from a batch). */
export const MANUAL_STATES = ['v_poolu', 'robot_ne', 'neni_v_siebelu', 'odebrano', 'vraceno', 'neaktivni_ico'] as const;

export const CURRENT_STATES = [
	'v_poolu',
	'u_robota_ocisteni',
	'superuser',
	'robot_ne',
	'neni_v_siebelu',
	'odebrano',
	'vraceno',
	'neaktivni_ico'
] as const satisfies readonly CompanyState[];

export const STATE_LABELS: Record<CompanyState, string> = {
	v_poolu: 'V databázi',
	u_robota_ocisteni: 'Ve várce – čeká na robota',
	superuser: 'Na ochranném userovi',
	robot_ne: 'Robot – NE',
	neni_v_siebelu: 'Doplnit do Siebelu',
	odebrano: 'Odebráno z ochrany',
	vraceno: 'Vráceno se statusem',
	neaktivni_ico: 'Neaktivní IČO',
	ve_filtru: 'Ve filtru (dříve)',
	login_oz: 'Login OZ (dříve)',
	odvlastneno: 'Odvlastněno (dříve)',
	plovak: 'Plovák (dříve)',
	karantena: 'Karanténa (dříve)',
	ztraceno: 'Ztraceno (dříve)',
	zakaznik: 'Zákazník (dříve)'
};

/**
 * Dot look: colour (CSS variable name without --: a palette colour or `state-<state>`), fill style,
 * and `rim`, a hairline ink edge that keeps a light dot visible on white.
 */
export interface DotStyle {
	color: 'ink' | 'accent' | 'grey' | 'fan' | 'muted' | `state-${CompanyState}`;
	variant: 'solid' | 'ring' | 'double';
	rim?: boolean;
}

export const STATE_DOTS: Record<CompanyState, DotStyle> = {
	v_poolu: { color: 'state-v_poolu', variant: 'solid', rim: true },
	u_robota_ocisteni: { color: 'state-u_robota_ocisteni', variant: 'solid', rim: true },
	superuser: { color: 'state-superuser', variant: 'solid', rim: true },
	robot_ne: { color: 'state-robot_ne', variant: 'solid' },
	neni_v_siebelu: { color: 'state-neni_v_siebelu', variant: 'ring' },
	odebrano: { color: 'state-odebrano', variant: 'ring' },
	vraceno: { color: 'state-vraceno', variant: 'solid' },
	neaktivni_ico: { color: 'state-neaktivni_ico', variant: 'solid' },
	ve_filtru: { color: 'state-ve_filtru', variant: 'solid', rim: true },
	login_oz: { color: 'state-login_oz', variant: 'solid' },
	odvlastneno: { color: 'state-odvlastneno', variant: 'solid' },
	plovak: { color: 'state-plovak', variant: 'solid', rim: true },
	karantena: { color: 'state-karantena', variant: 'solid' },
	ztraceno: { color: 'state-ztraceno', variant: 'solid', rim: true },
	zakaznik: { color: 'state-zakaznik', variant: 'solid' }
};

/** Statuses an IČO gets back to the operator after the protection (file of returned statuses). */
export const FINAL_STATUSES = ['interest', 'no_interest', 'isolation', 'unreachable'] as const;
export type FinalStatus = (typeof FINAL_STATUSES)[number];
export const FINAL_STATUS_LABELS: Record<FinalStatus, string> = {
	interest: 'Dovoláno – zájem',
	no_interest: 'Dovoláno – nezájem',
	isolation: 'Dovoláno – izolace',
	unreachable: 'Nedovoláno'
};
export function isFinalStatus(value: unknown): value is FinalStatus {
	return typeof value === 'string' && (FINAL_STATUSES as readonly string[]).includes(value);
}

/** What the robot answered for an IČO of a batch. */
export const ROBOT_OUTCOMES = ['owned', 'other_owner', 'missing_in_siebel'] as const;
export type RobotOutcome = (typeof ROBOT_OUTCOMES)[number];
export const ROBOT_OUTCOME_LABELS: Record<RobotOutcome, string> = {
	owned: 'ANO',
	other_owner: 'NE',
	missing_in_siebel: 'Doplnit do Siebelu'
};

export function isCompanyState(value: unknown): value is CompanyState {
	return typeof value === 'string' && (STATES as readonly string[]).includes(value);
}

export function stateLabel(value: string | null | undefined): string {
	if (!value) return '—';
	return isCompanyState(value) ? STATE_LABELS[value] : value;
}

export const HOLDER_TYPES = ['superuser', 'login_oz', 'pool', 'jiny_partner', 'neznamo'] as const;
export type HolderType = (typeof HOLDER_TYPES)[number];

export const HOLDER_LABELS: Record<HolderType, string> = {
	superuser: 'Superuser',
	login_oz: 'Login OZ',
	pool: 'Pool',
	jiny_partner: 'Jiný partner',
	neznamo: 'Neznámo'
};

export const CHANNELS = ['operatorka', 'cold_call'] as const;
export type Channel = (typeof CHANNELS)[number];
export const CHANNEL_LABELS: Record<Channel, string> = {
	operatorka: 'Operátorka',
	cold_call: 'Cold call OZ'
};

export const SUBJECT_TYPES = ['FO', 'PO'] as const;
export type SubjectType = (typeof SUBJECT_TYPES)[number];
export const SUBJECT_TYPE_LABELS: Record<SubjectType, string> = {
	FO: 'Fyzická osoba',
	PO: 'Právnická osoba'
};

export const OPERATORS = ['VF', 'O2', 'TM', 'jiny'] as const;
export type Operator = (typeof OPERATORS)[number];
export const OPERATOR_LABELS: Record<Operator, string> = {
	VF: 'Vodafone',
	O2: 'O2',
	TM: 'T-Mobile',
	jiny: 'Jiný'
};

export const HISTORY_SOURCES = [
	'import',
	'robot',
	'siebel',
	'semaphore',
	'loss_rule',
	'allocation',
	'manual',
	'system',
	'ares',
	'batch'
] as const;
export type HistorySource = (typeof HISTORY_SOURCES)[number];
export const HISTORY_SOURCE_LABELS: Record<HistorySource, string> = {
	import: 'Import',
	robot: 'Robot',
	siebel: 'Siebel',
	semaphore: 'Semafor',
	loss_rule: 'Důvod prohry',
	allocation: 'Přidělení',
	manual: 'Ručně',
	system: 'Systém',
	ares: 'ARES',
	batch: 'Várka'
};

/**
 * Text shown beside the holder type: the login, or for another partner whose name is not known
 * yet (robot result "NE") the word "nerozpoznáno".
 */
export function holderDetail(type: string | null | undefined, login: string | null | undefined): string {
	if (login) return login;
	return type === 'jiny_partner' ? 'nerozpoznáno' : '';
}
