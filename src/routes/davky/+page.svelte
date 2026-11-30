<script lang="ts">
	/** Batches sent to the robot for cleaning: what went out, what came back. */
	import { onMount } from 'svelte';
	import { call } from '$lib/api';
	import { formatDate, formatNumber, formatPercent } from '$lib/format';
	import Button from '$lib/components/Button.svelte';
	import EmptyState from '$lib/components/EmptyState.svelte';
	import { cohortStatusLabel } from './labels';
	import type { CohortRow } from './labels';

	let rows = $state<CohortRow[] | null>(null);
	let error = $state<string | null>(null);

	async function load() {
		error = null;
		try {
			rows = (await call<{ rows: CohortRow[] }>('cohorts.list')).rows;
		} catch (e) {
			error = e instanceof Error ? e.message : 'Dávky se nepodařilo načíst.';
		}
	}
	onMount(load);

	const share = (part: number, of: number) => (of > 0 ? formatPercent((part / of) * 100, 0) : '—');
</script>

<svelte:head><title>Dávky · Lead management A4M</title></svelte:head>

<div class="page">
	<div class="page-head">
		<h1>Dávky <strong>na očištění</strong></h1>
		<Button href="/import">Nová dávka</Button>
	</div>

	{#if error}
		<div class="panel">
			<EmptyState title="Dávky se nepodařilo načíst" text={error}><Button variant="secondary" onclick={load}>Zkusit znovu</Button></EmptyState>
		</div>
	{:else if !rows}
		<p class="text-muted">Načítám…</p>
	{:else if rows.length === 0}
		<div class="panel">
			<EmptyState
				title="Zatím žádná dávka"
				text="Dávka vznikne, když na stránce Import nahrajete seznam IČO a zvolíte „Na očištění“. Výstup z robota pak nahrajete přímo k ní."
			>
				<Button href="/import">Přejít na import</Button>
			</EmptyState>
		</div>
	{:else}
		<div class="panel">
			<table class="plain">
				<thead>
					<tr>
						<th>Dávka</th>
						<th>Odesláno</th>
						<th>Stav</th>
						<th class="right">IČO</th>
						<th class="right">Převzato</th>
						<th class="right">Nepuštěno</th>
						<th class="right">Není v Siebelu</th>
						<th class="right">Bez odpovědi</th>
						<th>Nejbližší konec vlastnictví</th>
					</tr>
				</thead>
				<tbody>
					{#each rows as r (r.id)}
						<tr>
							<th scope="row"><a href="/davky/{r.id}">{r.name}</a></th>
							<td class="num">{formatDate(r.sent_on)}</td>
							<td>{cohortStatusLabel(r)}</td>
							<td class="right num">{formatNumber(r.sent)}</td>
							<td class="right num">{formatNumber(r.owned)} <span class="text-muted">{share(r.owned, r.sent)}</span></td>
							<td class="right num">{formatNumber(r.other_owner)} <span class="text-muted">{share(r.other_owner, r.sent)}</span></td>
							<td class="right num">{formatNumber(r.missing)} <span class="text-muted">{share(r.missing, r.sent)}</span></td>
							<td class="right num">{formatNumber(r.no_answer)}</td>
							<td class="num" class:none={!r.first_end_on}>{formatDate(r.first_end_on)}</td>
						</tr>
					{/each}
				</tbody>
			</table>
		</div>
	{/if}
</div>

<style>
	.page {
		display: grid;
		gap: var(--space-4);
		padding: var(--space-4);
		align-content: start;
	}
	.page-head {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: var(--space-3);
	}
	table.plain {
		width: 100%;
		border-collapse: collapse;
	}
	table.plain th,
	table.plain td {
		padding: 14px 16px;
		text-align: left;
		border-bottom: 1px solid var(--line, rgba(11, 27, 51, 0.08));
		vertical-align: middle;
	}
	table.plain thead th {
		font-size: var(--text-small);
		color: var(--text-2);
		font-weight: 600;
	}
	table.plain tbody tr:last-child th,
	table.plain tbody tr:last-child td {
		border-bottom: 0;
	}
	table.plain tbody th a {
		font-weight: 600;
		color: var(--ink);
	}
	.right {
		text-align: right !important;
	}
</style>
