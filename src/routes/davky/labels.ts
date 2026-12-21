// Shapes and Czech names shared by the list of batches (várky) and the detail of one.

export type Phase = 'draft' | 'waiting' | 'protection' | 'done';

export interface CohortRow {
	id: number;
	name: string;
	status: string;
	origin: 'import' | 'filter';
	note: string | null;
	sent_on: string | null;
	result_on: string | null;
	created_at: string;
	sent: number;
	owned: number;
	other_owner: number;
	missing: number;
	no_answer: number;
	removed: number;
	returned: number;
	held: number;
	extendable: number;
	with_status: number;
	first_end_on: string | null;
	phase: Phase;
}

export const PHASE_LABELS: Record<Phase, string> = {
	draft: 'Sestavuje se',
	waiting: 'Čeká na robota',
	protection: 'Na ochranném userovi',
	done: 'Uzavřená'
};

/** Dot of a phase, in the colours of the states its IČO are in. */
export const PHASE_STATES: Record<Phase, string> = {
	draft: 'v_poolu',
	waiting: 'u_robota_ocisteni',
	protection: 'superuser',
	done: 'vraceno'
};

/** The robot usually answers within this many days (Thomas, 14. 12. 2026). */
export const ROBOT_ANSWER_DAYS = 4;

/** 'YYYY-MM-DD' plus days. */
export function addDays(date: string, days: number): string {
	const d = new Date(`${date}T00:00:00Z`);
	d.setUTCDate(d.getUTCDate() + days);
	return d.toISOString().slice(0, 10);
}

/** Whole days from a to b ('YYYY-MM-DD'); negative when b is earlier. */
export function daysBetween(a: string, b: string): number {
	return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
}

/** Last day to send the file of statuses: the earliest end of the protection minus the reserve. */
export function sendBy(row: Pick<CohortRow, 'first_end_on' | 'held'>, reserveDays: number): string | null {
	return row.first_end_on && row.held > 0 ? addDays(row.first_end_on, -reserveDays) : null;
}

/** "dnes", "zítra", "za 3 dny", "před 5 dny" */
export function relativeDays(days: number): string {
	if (days === 0) return 'dnes';
	if (days === 1) return 'zítra';
	if (days === -1) return 'včera';
	const n = Math.abs(days);
	if (days > 0) return `za ${n} ${n <= 4 ? 'dny' : 'dní'}`;
	return `před ${n} dny`;
}

/** Where the batch is, in words. */
export function cohortStatusLabel(c: Pick<CohortRow, 'phase'>): string {
	return PHASE_LABELS[c.phase] ?? '';
}

export interface CohortAlert {
	id: number;
	name: string;
	text: string;
	when: string;
	urgent: boolean;
	order: number;
}

/**
 * What needs attention in the batches, nearest first: the file of statuses due within 7 days,
 * the robot late with its answer, batches not sent yet. Numbers and dates come already formatted
 * by the caller's functions.
 */
export function cohortAlerts(
	rows: CohortRow[],
	reserveDays: number,
	today: string,
	fmt: { date: (d: string) => string; number: (n: number) => string }
): CohortAlert[] {
	const out: CohortAlert[] = [];
	for (const r of rows) {
		const by = sendBy(r, reserveDays);
		if (r.phase === 'protection' && by) {
			const days = daysBetween(today, by);
			if (days <= 7) {
				out.push({
					id: r.id,
					name: r.name,
					text: `Odeslat soubor statusů (${fmt.number(r.held)} IČO na ochraně)`,
					when: days < 0 ? `po termínu ${fmt.date(by)}` : `do ${fmt.date(by)}, ${relativeDays(days)}`,
					urgent: days <= 2,
					order: days
				});
			}
		}
		if (r.phase === 'waiting' && r.sent_on) {
			const waited = daysBetween(r.sent_on, today);
			if (waited > ROBOT_ANSWER_DAYS) {
				out.push({
					id: r.id,
					name: r.name,
					text: 'Robot zatím neodpověděl, zkontrolujte výsledek',
					when: `odesláno ${fmt.date(r.sent_on)}, ${relativeDays(-waited)}`,
					urgent: false,
					order: 100 - waited
				});
			}
		}
		if (r.phase === 'draft') {
			out.push({
				id: r.id,
				name: r.name,
				text: `Rozpracovaná várka (${fmt.number(r.sent)} IČO), ještě neodeslaná robotovi`,
				when: `založena ${fmt.date(r.created_at)}`,
				urgent: false,
				order: 1000
			});
		}
	}
	return out.sort((a, b) => a.order - b.order);
}
