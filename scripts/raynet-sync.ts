// The daily read of Raynet, run from the workflow "Raynet – načtení" (GitHub Actions). The Raynet
// key lives only in the api function, so this script does not read Raynet itself: it writes the
// hash of a random short-lived token to the database (table job_tokens) and calls the method
// raynet.syncNext of the function with it, page by page, the same loop as the button on the
// Statistiky screen. Prints only counts (the log may be public).
//
// Usage: DATABASE_URL=… API_URL=https://<ref>.supabase.co/functions/v1/api ANON_KEY=… node scripts/raynet-sync.ts
import { createHash, randomBytes } from 'node:crypto';
import postgres from 'postgres';

const { DATABASE_URL, API_URL, ANON_KEY } = process.env;
if (!DATABASE_URL || !API_URL || !ANON_KEY) throw new Error('DATABASE_URL, API_URL and ANON_KEY are needed');

const sql = postgres(DATABASE_URL, { max: 1, prepare: false });
const token = randomBytes(32).toString('hex');
const hash = createHash('sha256').update(token).digest('hex');

type Step = { runId: string; step: string; offset: number; total: number; done: boolean; summary?: Record<string, number> };

async function call(args: unknown): Promise<Step> {
	for (let attempt = 0; ; attempt++) {
		const response = await fetch(API_URL!, {
			method: 'POST',
			headers: { 'content-type': 'application/json', authorization: `Bearer ${ANON_KEY}`, apikey: ANON_KEY!, 'x-job-token': token },
			body: JSON.stringify({ method: 'raynet.syncNext', args })
		});
		const body = (await response.json().catch(() => null)) as { ok?: boolean; data?: Step; error?: string; code?: string; detail?: string } | null;
		if (response.ok && body?.ok && body.data) return body.data;
		// Only the kind of the error, never a body.
		const reason = `${response.status} ${body?.code ?? ''} ${body?.error ?? ''}`.trim();
		if (attempt >= 3 || response.status === 401 || response.status === 404) throw new Error(`Načtení z Raynetu se nepovedlo: ${reason}`);
		console.log(`Krok se nepovedl (${reason}), zkouším znovu.`);
		await new Promise((r) => setTimeout(r, 5000 * (attempt + 1)));
	}
}

try {
	await sql`delete from job_tokens where expires_at < now()`;
	await sql`insert into job_tokens (token_hash, expires_at) values (${hash}, now() + interval '2 hours')`;
	let state: Step | null = null;
	let pages = 0;
	let lastStep = '';
	for (;;) {
		const next: Step = await call(state ? { runId: state.runId, step: state.step, offset: state.offset } : {});
		pages++;
		if (next.step !== lastStep || pages % 20 === 0) console.log(`${next.step}: ${next.offset} z ${next.total || '?'} (dotazů ${pages})`);
		lastStep = next.step;
		state = next;
		if (next.done) break;
	}
	console.log(`Hotovo, dotazů ${pages}: ${JSON.stringify(state.summary ?? {})}`);
	const detail = await sql`
		select (select count(*)::int from raynet_companies) as firmy_s_ico,
			(select count(*)::int from raynet_companies where last_activity_at is not null) as firmy_s_aktivitou,
			(select count(*)::int from raynet_companies where bc_open + bc_won + bc_lost > 0) as firmy_s_op,
			(select count(*)::int from raynet_leads) as leady_s_ico,
			(select count(*)::int from raynet_leads where last_activity_at is not null) as leady_s_aktivitou`;
	console.log(`Kontrola: ${JSON.stringify(detail[0])}`);
	// Phases of the leads as Raynet names them (names of phases only, with counts).
	const phases = await sql`select coalesce(phase, '(bez fáze)') as phase, coalesce(status, '?') as status, count(*)::int as n,
		min(lead_date)::text as od, max(lead_date)::text as "do" from raynet_leads group by 1, 2 order by 3 desc limit 60`;
	const marks = await sql`select m.kind, m.value, count(*)::int as n, (count(*) filter (where m.excluding))::int as vyrazuje,
		(count(*) filter (where exists (select 1 from companies c where c.ico = m.ico)))::int as v_databazi,
		min(m.marked_on)::text as od, max(m.marked_on)::text as "do" from raynet_marks m group by 1, 2 order by 1, 3 desc`;
	console.log('Statusy (druh | hodnota | počet | z toho vyřazuje | v databázi | označeno od až do):');
	for (const r of marks) console.log(`  ${r.kind} | ${r.value} | ${r.n} | ${r.vyrazuje} | ${r.v_databazi} | ${r.od ?? '-'} až ${r.do ?? '-'}`);
	console.log('Fáze leadů (fáze | stav | počet | první až poslední datum leadu):');
	for (const r of phases) console.log(`  ${r.phase} | ${r.status} | ${r.n} | ${r.od ?? '-'} až ${r.do ?? '-'}`);
} finally {
	await sql`delete from job_tokens where token_hash = ${hash}`.catch(() => {});
	await sql.end();
}
