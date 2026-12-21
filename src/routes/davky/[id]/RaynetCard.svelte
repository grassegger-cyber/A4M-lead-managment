<script lang="ts">
	/**
	 * Batch → Raynet: how many IČO can become leads (and why the others cannot), creating the leads
	 * after one confirmation, and how far the calling got.
	 */
	import { onMount } from 'svelte';
	import { call } from '$lib/api';
	import { formatDateTime, formatNumber, formatPercent, formatPhone, plural } from '$lib/format';
	import Button from '$lib/components/Button.svelte';
	import Dialog from '$lib/components/Dialog.svelte';
	import Select from '$lib/components/Select.svelte';
	import { toast } from '$lib/components/toasts.svelte';

	let { cohortId, refresh = 0 }: { cohortId: number; refresh?: number } = $props();

	interface Preview {
		cohort: { id: number; name: string };
		counts: { candidates: number; created: number; inactive: number; noMobile: number; vodafone: number; operatorUnknown: number; inRaynet: number; ready: number };
		sample: { ico: string; name: string | null; phone: string; subject_type: string | null; operator: string }[];
		contactSources: string[];
		defaultSource: string | null;
		ownerFound: boolean;
	}
	interface Outreach {
		handed: number;
		waitingForSync: number;
		called: number;
		notCalled: number;
		converted: number;
		withCase: number;
		won: number;
		phases: { phase: string; count: number; called: boolean }[];
		syncedAt: string | null;
	}

	let preview = $state<Preview | null>(null);
	let outreach = $state<Outreach | null>(null);
	let error = $state<string | null>(null);
	let open = $state(false);
	let source = $state('');
	let busy = $state(false);
	let progress = $state<string | null>(null);

	async function load() {
		error = null;
		try {
			outreach = await call<Outreach>('raynet.cohortOutreach', { cohortId });
			preview = await call<Preview>('raynet.leadsPreview', { cohortId });
			if (!source) source = preview.defaultSource ?? '';
		} catch (e) {
			error = e instanceof Error ? e.message : 'Údaje z Raynetu se nepodařilo načíst.';
		}
	}
	onMount(load);
	// The page reloads after the operator check: the counts change with it.
	let seen = 0;
	$effect(() => {
		if (refresh !== seen) {
			seen = refresh;
			void load();
		}
	});

	async function create() {
		if (!preview) return;
		busy = true;
		let done = 0;
		const total = preview.counts.ready;
		try {
			for (;;) {
				const r = await call<{ created: number; failed: number; remaining: number; left: number; error: string | null }>('raynet.leadsCreateNext', {
					cohortId,
					contactSource: source
				});
				done += r.created;
				progress = `Založeno ${formatNumber(done)} z ${formatNumber(total)}…`;
				if (r.error) {
					toast.error(`Zakládání se zastavilo: ${r.error}. Založeno ${formatNumber(done)}, zbývá ${formatNumber(r.left)}.`);
					break;
				}
				if (!r.remaining) {
					toast.success(`V Raynetu založeno ${formatNumber(done)} ${plural(done, 'lead', 'leady', 'leadů')}.`);
					break;
				}
			}
			open = false;
		} catch (e) {
			toast.error(e instanceof Error ? e.message : 'Zakládání leadů se přerušilo.');
		} finally {
			busy = false;
			progress = null;
			await load();
		}
	}

	const skipped = $derived(
		preview
			? [
					{ label: 'už mají lead z této várky', count: preview.counts.created },
					{ label: 'už jsou v Raynetu', count: preview.counts.inRaynet },
					{ label: 'mají číslo u Vodafonu', count: preview.counts.vodafone },
					{ label: 'operátor není ověřený', count: preview.counts.operatorUnknown },
					{ label: 'bez mobilního čísla', count: preview.counts.noMobile },
					{ label: 'neaktivní IČO', count: preview.counts.inactive }
				].filter((s) => s.count > 0)
			: []
	);
	const share = (part: number, of: number) => (of > 0 ? formatPercent((part / of) * 100, 0) : '—');
	const known = $derived(outreach ? outreach.handed - outreach.waitingForSync : 0);
</script>

<section class="panel panel-pad card" aria-labelledby="raynet-predani">
	<h2 id="raynet-predani">Předat do Raynetu</h2>
	{#if error}
		<p class="warn" role="alert">{error}</p>
		<div><Button variant="secondary" onclick={load}>Zkusit znovu</Button></div>
	{:else if !preview}
		<p class="text-muted">Počítám…</p>
	{:else}
		<p>
			Z <strong class="num">{formatNumber(preview.counts.candidates)}</strong> IČO s výsledkem ANO nebo „Doplnit do Siebelu“ jde založit
			<strong class="num">{formatNumber(preview.counts.ready)}</strong>
			{plural(preview.counts.ready, 'lead', 'leady', 'leadů')}: aktivní IČO, mobil s ověřeným operátorem mimo Vodafone, zatím bez záznamu v Raynetu.
		</p>
		{#if skipped.length}
			<p class="text-muted">
				Nezakládá se: {#each skipped as s, i (s.label)}{i ? ' · ' : ''}<strong class="num">{formatNumber(s.count)}</strong> {s.label}{/each}.
			</p>
		{/if}
		{#if preview.counts.ready}
			<div><Button onclick={() => (open = true)} disabled={busy}>Zkontrolovat a založit leady</Button></div>
		{/if}
	{/if}
</section>

{#if outreach && outreach.handed > 0}
	<section class="panel panel-pad card" aria-labelledby="raynet-osloveni">
		<h2 id="raynet-osloveni">Oslovení v Raynetu</h2>
		<div class="tiles">
			<div class="tile"><span>Předáno do Raynetu</span><strong class="num">{formatNumber(outreach.handed)}</strong></div>
			<div class="tile"><span>Voláno</span><strong class="num">{formatNumber(outreach.called)} <small>{share(outreach.called, known)}</small></strong></div>
			<div class="tile"><span>Ještě nevoláno</span><strong class="num">{formatNumber(outreach.notCalled)} <small>{share(outreach.notCalled, known)}</small></strong></div>
			<div class="tile"><span>Převedeno</span><strong class="num">{formatNumber(outreach.converted)}</strong></div>
			<div class="tile"><span>Obchodní případ</span><strong class="num">{formatNumber(outreach.withCase)}</strong></div>
			<div class="tile"><span>Vyhráno</span><strong class="num">{formatNumber(outreach.won)}</strong></div>
		</div>
		{#if outreach.phases.length}
			<table class="phases">
				<thead>
					<tr><th>Status leadu</th><th class="right">Leadů</th><th class="right">Podíl</th><th></th></tr>
				</thead>
				<tbody>
					{#each outreach.phases as p (p.phase)}
						<tr>
							<th scope="row">{p.phase}{#if !p.called}&nbsp;<span class="text-muted">(nevoláno)</span>{/if}</th>
							<td class="right num">{formatNumber(p.count)}</td>
							<td class="right num">{share(p.count, known)}</td>
							<td class="bar"><span style:width="{known ? (p.count / known) * 100 : 0}%" class:quiet={!p.called}></span></td>
						</tr>
					{/each}
				</tbody>
			</table>
		{/if}
		<p class="text-muted">
			{#if outreach.waitingForSync}<strong class="num">{formatNumber(outreach.waitingForSync)}</strong>
				{plural(outreach.waitingForSync, 'lead čeká', 'leady čekají', 'leadů čeká')} na příští načtení Raynetu (jednou denně ráno).
			{/if}
			Stav podle Raynetu z {formatDateTime(outreach.syncedAt, 'zatím nenačteno')}.
		</p>
	</section>
{/if}

<Dialog bind:open title="Založit leady v Raynetu" width="lg" {busy}>
	{#if preview}
		<div class="form">
			<p>
				V Raynetu vznikne <strong class="num">{formatNumber(preview.counts.ready)}</strong>
				{plural(preview.counts.ready, 'nový lead', 'nové leady', 'nových leadů')} s tématem „{preview.cohort.name}“, vlastníkem budete vy. Zapisuje se
				jen IČO, název, telefon, kategorie, teritorium (operátor), zdroj kontaktu, vlastník a téma. Existující záznamy se nemění.
			</p>
			{#if !preview.ownerFound}
				<p class="warn" role="alert">V Raynetu se nenašel uživatel, kterému patří API klíč. Leady nejde založit.</p>
			{/if}
			<Select label="Zdroj kontaktu" placeholder="Vyberte…" options={preview.contactSources.map((s) => ({ value: s, label: s }))} bind:value={source} />
			<table class="phases">
				<thead>
					<tr><th>IČO</th><th>Název</th><th>Telefon</th><th>Kategorie</th><th>Operátor</th></tr>
				</thead>
				<tbody>
					{#each preview.sample as r (r.ico)}
						<tr>
							<td class="num">{r.ico}</td>
							<td>{r.name ?? '—'}</td>
							<td class="num">{formatPhone(r.phone)}</td>
							<td>{r.subject_type === 'FO' ? 'FOP' : (r.subject_type ?? '—')}</td>
							<td>{r.operator === 'jiny' ? 'Jiné' : r.operator}</td>
						</tr>
					{/each}
				</tbody>
			</table>
			{#if preview.counts.ready > preview.sample.length}
				<p class="text-muted">Ukázka prvních {preview.sample.length} z {formatNumber(preview.counts.ready)}.</p>
			{/if}
			{#if progress}<p class="progress" aria-live="polite">{progress}</p>{/if}
		</div>
	{/if}
	{#snippet footer()}
		<Button variant="secondary" onclick={() => (open = false)} disabled={busy}>Zrušit</Button>
		<Button onclick={create} loading={busy} disabled={!source || !preview?.ownerFound || !preview?.counts.ready}>
			{busy ? 'Zakládám…' : `Založit ${formatNumber(preview?.counts.ready ?? 0)} leadů`}
		</Button>
	{/snippet}
</Dialog>

<style>
	.card,
	.form {
		display: grid;
		gap: var(--space-3);
		align-content: start;
	}
	.warn {
		padding: 8px 12px;
		border-radius: var(--radius);
		background: var(--accent-50);
	}
	.progress {
		font-weight: 600;
	}
	.tiles {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(130px, 1fr));
		gap: var(--space-2);
	}
	.tile {
		display: grid;
		gap: 2px;
		padding: 12px 14px;
		border-radius: var(--radius);
		background: rgb(11 27 51 / 0.04);
	}
	.tile span {
		color: var(--text-2);
		font-size: var(--text-small);
	}
	.tile strong {
		font-size: var(--text-figure);
	}
	.tile small {
		font-size: var(--text-small);
		font-weight: 400;
		color: var(--text-2);
	}
	table.phases {
		width: 100%;
		border-collapse: collapse;
	}
	table.phases th,
	table.phases td {
		padding: 10px 10px;
		text-align: left;
		border-bottom: 1px solid var(--line, rgba(11, 27, 51, 0.08));
	}
	table.phases thead th {
		font-size: var(--text-small);
		color: var(--text-2);
		font-weight: 600;
	}
	table.phases tbody th {
		font-weight: 600;
	}
	table.phases tbody tr:last-child > * {
		border-bottom: 0;
	}
	.right {
		text-align: right !important;
	}
	.bar {
		width: 40%;
	}
	.bar span {
		display: block;
		height: 10px;
		min-width: 2px;
		border-radius: var(--radius-pill);
		background: var(--accent);
	}
	.bar span.quiet {
		background: rgb(11 27 51 / 0.18);
	}
</style>
