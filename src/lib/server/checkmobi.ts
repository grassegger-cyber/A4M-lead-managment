// CheckMobi MNP lookup: the current network of a mobile number, ported numbers included.
// Same call as Thomas's CheckMobi extension and skill "overeni-operatora" (14. 12. 2026):
// GET /v1/lookup/mnp/{+420…} with the secret key in the Authorization header. The network is read
// from current_network (mcc + mnc); the top-level fields of the answer are not reliable.
// Every lookup costs credit, so callers only ask for numbers they decided to pay for.
import type { Services } from './context.ts';

const BASE = 'https://api.checkmobi.com/v1';
export const CHECKMOBI_SECRET = 'CHECKMOBI_API_KEY';

export interface LookupResult {
	phone: string;
	/** 'VF' | 'O2' | 'TM' | 'jiny', or null when the lookup failed. */
	operator: string | null;
	/** '23003' etc. */
	mccmnc: string | null;
	networkName: string | null;
	error: string | null;
}

/** Czech networks by MCC+MNC, for the name shown next to the operator. */
const NETWORK_NAMES: Record<string, string> = {
	'23001': 'T-Mobile',
	'23002': 'O2',
	'23003': 'Vodafone',
	'23004': 'Nordic Telecom',
	'23005': 'PODA',
	'23008': 'Nordic Telecom'
};

/** A Czech mobile number (+420 6xx / 7xx …). Landlines are never sent to CheckMobi. */
export function isCzechMobile(phone: string): boolean {
	return /^\+420[67]\d{8}$/.test(phone);
}

/** Error code of the CheckMobi API: insufficient funds. */
const INSUFFICIENT_FUNDS = 5;

export class CheckMobiError extends Error {}

export async function lookupMnp(
	services: Services,
	key: string,
	phone: string,
	operatorMap: Record<string, string>
): Promise<LookupResult> {
	const ask = () =>
		services.fetch(`${BASE}/lookup/mnp/${encodeURIComponent(phone)}`, {
			headers: { authorization: key, accept: 'application/json' }
		});
	let response: Response;
	try {
		response = await ask();
		// Too many requests at once: wait and ask again, the number was not looked up.
		for (let attempt = 1; response.status === 429 && attempt <= 3; attempt++) {
			await services.sleep(attempt * 2000);
			response = await ask();
		}
	} catch {
		return { phone, operator: null, mccmnc: null, networkName: null, error: 'CheckMobi neodpověděl' };
	}
	let body: any = null;
	try {
		body = await response.json();
	} catch {
		body = null;
	}
	// No credit or a wrong key stops the whole run: nothing else would succeed either.
	// CheckMobi reports missing credit by its own error code; the documentation does not say with which HTTP status.
	if (response.status === 402 || (!response.ok && Number(body?.code) === INSUFFICIENT_FUNDS)) {
		throw new CheckMobiError('Na účtu CheckMobi došel kredit.');
	}
	if (response.status === 401 || response.status === 403) {
		throw new CheckMobiError('CheckMobi odmítl klíč. Zkontrolujte CHECKMOBI_API_KEY v Supabase (Edge Functions → Secrets).');
	}
	if (!response.ok) return { phone, operator: null, mccmnc: null, networkName: null, error: `HTTP ${response.status}` };
	const network = body?.current_network ?? body?.network ?? body ?? {};
	const mcc = String(network?.mcc ?? '').trim();
	const mncRaw = String(network?.mnc ?? '').trim();
	if (!mcc || !mncRaw) return { phone, operator: null, mccmnc: null, networkName: null, error: 'Odpověď bez sítě' };
	const mccmnc = mcc + mncRaw.padStart(2, '0');
	const operator = operatorMap[mccmnc] ?? operatorMap.default ?? 'jiny';
	const networkName = NETWORK_NAMES[mccmnc] ?? (typeof network?.network_name === 'string' ? network.network_name : null);
	return { phone, operator, mccmnc, networkName, error: null };
}
