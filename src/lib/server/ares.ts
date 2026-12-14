// ARES (public register of the Czech Ministry of Finance): is an IČO active, and its basic data.
// Same rules as Thomas's skill "ares-platne-ico" (14. 12. 2026). Public REST API without a key.
// Bulk search takes at most 100 IČO per request; the trade register (RŽP) is asked separately,
// because a business with all trades suspended still shows RŽP "AKTIVNI".
import type { Services } from './context.ts';

const BASE = 'https://ares.gov.cz/ekonomicke-subjekty-v-be/rest/ekonomicke-subjekty';
export const ARES_BATCH = 100;

export interface AresSubject {
	ico: string;
	obchodniJmeno?: string;
	pravniForma?: string;
	datumVzniku?: string;
	datumZaniku?: string | null;
	czNace?: string[];
	sidlo?: { kodKraje?: number | string; kodOkresu?: number | string };
	seznamRegistraci?: Record<string, string>;
}

export interface TradeState {
	pocetAktivnich?: number;
	pocetPrerusenych?: number;
	pocetPozastavenych?: number;
}

export interface AresResult {
	/** null when the IČO is not in ARES at all. */
	subject: AresSubject | null;
	trades: TradeState | null;
}

export interface AresVerdict {
	active: boolean;
	/** Reason when not active (Czech, shown in the detail). */
	note: string | null;
}

/** Praha has no district in ARES; the database keeps it as the one district 3100. */
const PRAGUE_REGION = '19';
const PRAGUE_DISTRICT = '3100';

async function call(services: Services, url: string, body?: unknown): Promise<unknown | null> {
	for (let attempt = 0; attempt < 4; attempt++) {
		try {
			const response = await services.fetch(url, {
				method: body === undefined ? 'GET' : 'POST',
				headers: { accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
				body: body === undefined ? undefined : JSON.stringify(body)
			});
			if (response.status === 404) return null;
			if (response.status === 400) throw new AresError(`ARES odmítl dotaz (HTTP 400).`);
			if (response.ok) return await response.json();
		} catch (e) {
			if (e instanceof AresError) throw e;
		}
		await services.sleep(1500 * (attempt + 1));
	}
	throw new AresError('ARES teď neodpovídá. Zkuste to za chvíli znovu.');
}

export class AresError extends Error {}

/** Looks up at most ARES_BATCH IČO (8 digits each). */
export async function fetchAres(services: Services, icos: string[]): Promise<Map<string, AresResult>> {
	if (icos.length > ARES_BATCH) throw new Error(`fetchAres: at most ${ARES_BATCH} IČO`);
	const out = new Map<string, AresResult>(icos.map((ico) => [ico, { subject: null, trades: null }]));
	if (!icos.length) return out;
	const found = (await call(services, `${BASE}/vyhledat`, { ico: icos, pocet: ARES_BATCH, start: 0 })) as {
		ekonomickeSubjekty?: AresSubject[];
	} | null;
	for (const subject of found?.ekonomickeSubjekty ?? []) {
		if (out.has(subject.ico)) out.get(subject.ico)!.subject = subject;
	}
	// The bulk search sometimes leaves out an IČO that exists: ask for those one by one.
	for (const ico of icos) {
		if (out.get(ico)!.subject) continue;
		await services.sleep(200);
		const subject = (await call(services, `${BASE}/${ico}`)) as AresSubject | null;
		if (subject?.ico) out.get(ico)!.subject = subject;
	}
	await services.sleep(300);
	const trades = (await call(services, `${BASE}-rzp/vyhledat`, { ico: icos, pocet: ARES_BATCH, start: 0 })) as {
		ekonomickeSubjekty?: { zaznamy?: { ico?: string; primarniZaznam?: boolean; zivnostiStav?: TradeState }[] }[];
	} | null;
	for (const entry of trades?.ekonomickeSubjekty ?? []) {
		for (const record of entry.zaznamy ?? []) {
			if (record.primarniZaznam && record.ico && out.has(record.ico)) out.get(record.ico)!.trades = record.zivnostiStav ?? {};
		}
	}
	return out;
}

/** Is the IČO active: the rules of the skill "ares-platne-ico". */
export function aresVerdict(result: AresResult): AresVerdict {
	const { subject, trades } = result;
	if (!subject) return { active: false, note: 'Nenalezeno v ARES' };
	if (subject.datumZaniku) return { active: false, note: `Zaniklo ${czechDate(subject.datumZaniku)}` };
	if (trades && !trades.pocetAktivnich && (trades.pocetPrerusenych || trades.pocetPozastavenych)) {
		return { active: false, note: 'Živnost přerušená nebo pozastavená' };
	}
	const registry = subject.seznamRegistraci ?? {};
	const state = (source: string) => registry[`stavZdroje${source}`];
	if (state('Vr') === 'AKTIVNI' || state('Rzp') === 'AKTIVNI') return { active: true, note: null };
	if (state('Rzp') === 'ZANIKLY' || state('Ros') === 'ZANIKLY') return { active: false, note: 'Živnost zanikla' };
	if (state('Ros') === 'AKTIVNI' || state('Res') === 'AKTIVNI') return { active: true, note: null };
	return { active: false, note: 'Žádný aktivní rejstřík' };
}

/** The data of a subject in the shape of the companies table. */
export function aresData(subject: AresSubject) {
	const region = subject.sidlo?.kodKraje !== undefined && subject.sidlo?.kodKraje !== null ? String(subject.sidlo.kodKraje) : null;
	let district = subject.sidlo?.kodOkresu !== undefined && subject.sidlo?.kodOkresu !== null ? String(subject.sidlo.kodOkresu) : null;
	if (!district && region === PRAGUE_REGION) district = PRAGUE_DISTRICT;
	const date = (value: string | null | undefined) => (value && /^\d{4}-\d{2}-\d{2}/.test(value) ? value.slice(0, 10) : null);
	return {
		name: subject.obchodniJmeno?.trim() || null,
		legalForm: subject.pravniForma ? String(subject.pravniForma) : null,
		foundedOn: date(subject.datumVzniku),
		dissolvedOn: date(subject.datumZaniku),
		nace: Array.isArray(subject.czNace) ? subject.czNace.map(String) : [],
		regionCode: region,
		districtCode: district
	};
}

function czechDate(iso: string): string {
	const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
	return m ? `${m[3]}. ${m[2]}. ${m[1]}` : iso;
}
