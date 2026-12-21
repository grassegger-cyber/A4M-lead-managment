// One trial lead in Raynet (method raynet.testLead of the api function), run by hand from the
// workflow "Raynet – načtení" with the input zkusebni_lead. Same short-lived token as
// scripts/raynet-sync.ts. Prints ids, booleans and names of code lists only.
//
// Usage: DATABASE_URL=… API_URL=https://<ref>.supabase.co/functions/v1/api ANON_KEY=… node scripts/raynet-test-lead.ts
import { createHash, randomBytes } from 'node:crypto';
import postgres from 'postgres';

const { DATABASE_URL, API_URL, ANON_KEY } = process.env;
if (!DATABASE_URL || !API_URL || !ANON_KEY) throw new Error('DATABASE_URL, API_URL and ANON_KEY are needed');

const sql = postgres(DATABASE_URL, { max: 1, prepare: false });
const token = randomBytes(32).toString('hex');
const hash = createHash('sha256').update(token).digest('hex');

try {
	await sql`delete from job_tokens where expires_at < now()`;
	await sql`insert into job_tokens (token_hash, expires_at) values (${hash}, now() + interval '10 minutes')`;
	const response = await fetch(API_URL, {
		method: 'POST',
		headers: { 'content-type': 'application/json', authorization: `Bearer ${ANON_KEY}`, apikey: ANON_KEY, 'x-job-token': token },
		body: JSON.stringify({ method: 'raynet.testLead', args: {} })
	});
	const body = (await response.json().catch(() => null)) as { ok?: boolean; data?: unknown; code?: string; error?: string } | null;
	if (!response.ok || !body?.ok) throw new Error(`Zkouška se nepovedla: ${response.status} ${body?.code ?? ''} ${body?.error ?? ''}`.trim());
	console.log(JSON.stringify(body.data, null, 1));
} finally {
	await sql`delete from job_tokens where token_hash = ${hash}`.catch(() => {});
	await sql.end();
}
