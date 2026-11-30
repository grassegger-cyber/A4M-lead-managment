// Shapes and Czech names shared by the list of batches and the detail of one.

export interface CohortRow {
	id: number;
	name: string;
	status: string;
	sent_on: string | null;
	result_on: string | null;
	created_at: string;
	sent: number;
	owned: number;
	other_owner: number;
	missing: number;
	no_answer: number;
	held: number;
	extendable: number;
	first_end_on: string | null;
}

/** Where the batch is in its life, in words. */
export function cohortStatusLabel(c: CohortRow): string {
	if (c.status === 'cancelled') return 'Zrušena';
	if (c.status === 'closed') return 'Uzavřena';
	if (!c.result_on) return 'U robota, čeká na výstup';
	if (c.held === 0) return 'Výstup nahrán, nic nedržíme';
	if (c.extendable === 0) return 'Prodlouženo o 30 dnů';
	return 'Výstup nahrán, běží první lhůta';
}
