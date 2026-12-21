// raynet.* methods: reading from Raynet CRM (REST API v2). Nothing is written to Raynet here.
// Secrets (Supabase → Edge Functions → Secrets): RAYNET_API_KEY, RAYNET_USERNAME, RAYNET_INSTANCE.
import type { Ctx, MethodMap } from '../context.ts';
import { DEFAULT_SERVICES } from '../context.ts';
import { AppError } from '../errors.ts';

const BASE = 'https://app.raynet.cz/api/v2';
const SECRETS = ['RAYNET_API_KEY', 'RAYNET_USERNAME', 'RAYNET_INSTANCE'] as const;

/** The lists the connection test asks for: one record each. */
const PROBES: { key: string; label: string; path: string }[] = [
	{ key: 'company', label: 'Firmy', path: 'company/' },
	{ key: 'companyWithIco', label: 'Firmy s IČO', path: 'company/?regNumber[NE]=' },
	{ key: 'lead', label: 'Leady', path: 'lead/' },
	{ key: 'businessCase', label: 'Obchodní případy', path: 'businessCase/' },
	{ key: 'phoneCall', label: 'Telefonáty', path: 'phoneCall/' },
	{ key: 'meeting', label: 'Schůzky', path: 'meeting/' },
	{ key: 'email', label: 'E-maily', path: 'email/' },
	{ key: 'task', label: 'Úkoly', path: 'task/' },
	{ key: 'event', label: 'Události', path: 'event/' }
];

function credentials(ctx: Ctx) {
	const services = ctx.services ?? DEFAULT_SERVICES;
	const values = SECRETS.map((name) => services.secret(name)?.trim());
	const missing = SECRETS.filter((_, i) => !values[i]);
	if (missing.length) {
		throw new AppError(
			'raynet_not_configured',
			`Napojení na Raynet není nastavené: v Supabase chybí ${missing.join(', ')} (Edge Functions → Secrets).`,
			503
		);
	}
	const [key, username, instance] = values as string[];
	return {
		services,
		headers: { accept: 'application/json', authorization: `Basic ${btoa(`${username}:${key}`)}`, 'X-Instance-Name': instance }
	};
}

/** Names of the fields of a record, two levels deep; never a value. */
function fieldNames(record: unknown): string[] {
	if (!record || typeof record !== 'object') return [];
	const out: string[] = [];
	for (const [name, value] of Object.entries(record as Record<string, unknown>)) {
		if (value && typeof value === 'object' && !Array.isArray(value)) {
			for (const inner of Object.keys(value as Record<string, unknown>)) out.push(`${name}.${inner}`);
		} else out.push(name);
	}
	return out.sort();
}

export const methods: MethodMap = {
	/**
	 * Connection test: asks every list for one record and reports the HTTP status, the number of
	 * records and the names of the fields. No value of any record leaves the function.
	 * → { lists: [{ key, label, status, total, fields, error }], remaining }
	 */
	'raynet.probe': async (ctx) => {
		const { services, headers } = credentials(ctx);
		const lists: { key: string; label: string; status: number; total: number | null; fields: string[]; error: string | null }[] = [];
		let remaining: string | null = null;
		for (const probe of PROBES) {
			const separator = probe.path.includes('?') ? '&' : '?';
			try {
				const response = await services.fetch(`${BASE}/${probe.path}${separator}offset=0&limit=1`, { headers });
				remaining = response.headers.get('X-Ratelimit-Remaining') ?? remaining;
				const body = (await response.json().catch(() => null)) as { totalCount?: number; data?: unknown[]; message?: string } | null;
				lists.push({
					key: probe.key,
					label: probe.label,
					status: response.status,
					total: typeof body?.totalCount === 'number' ? body.totalCount : null,
					fields: fieldNames(body?.data?.[0]),
					// The name of the error only (e.g. AttributeAccessDeniedException), no text of a record.
					error: response.ok ? null : String(body?.message ?? '').slice(0, 80) || null
				});
			} catch {
				lists.push({ key: probe.key, label: probe.label, status: 0, total: null, fields: [], error: 'Raynet neodpověděl' });
			}
			if (lists[lists.length - 1].status === 401) break;
		}
		return { lists, remaining };
	}
};
