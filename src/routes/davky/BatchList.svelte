<script lang="ts">
	/**
	 * Home screen: what needs attention now (deadlines of the file of statuses, robot late,
	 * batches being assembled) and all batches with their results.
	 */
	import { onMount } from 'svelte';
	import Layers from '@lucide/svelte/icons/layers';
	import Upload from '@lucide/svelte/icons/upload';
	import { call } from '$lib/api';
	import { formatDate, formatNumber, formatPercent } from '$lib/format';
	import Button from '$lib/components/Button.svelte';
	import EmptyState from '$lib/components/EmptyState.svelte';
	import StateDot from '$lib/components/StateDot.svelte';
	import { PHASE_LABELS, PHASE_STATES, ROBOT_ANSWER_DAYS, daysBetween, relativeDays, sendBy } from './labels';
	import type { CohortRow } from './labels';

	let rows = $state<CohortRow[] | null>(null);
	let reserveDays = $state(5);
	let today = $state(new Date().toISOString().slice(0, 10));
	let error = $state<string | null>(null);

	async function load() {
		error = null;
		try {
			const data = await call<{ rows: CohortRow[]; reserveDays: number; today: string }>('cohorts.list');
			rows = data.rows;
			reserveDays = data.reserveDays;
			today = data.today;
		} catch (e) {
			error = e instanceof Error ? e.message : 'Várky se nepodařilo načíst.';
		}
	}
	onMount(load);

	interface Alert {
		id: number;
		name: string;
		text: string;
		when: string;
		urgent: boolean;
		order: number;
	}

	/** What needs attention: nearest first. */
	const alerts = $derived.by(() => {
		const out: Alert[] = [];
		for (const r of rows ?? []) {
			const by = sendBy(r, reserveDays);
			if (r.phase === 'protection' && by) {
				const days = daysBetween(today, by);
				if (days <= 7) {
					out.push({
						id: r.id,
						name: r.name,
						text: `Odeslat soubor statusů (${formatNumber(r.held)} IČO na ochraně)`,
						when: days < 0 ? `po termínu ${formatDate(by)}` : `do ${formatDate(by)}, ${relativeDays(days)}`,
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
						when: `odesláno ${formatDate(r.sent_on)}, ${relativeDays(-waited)}`,
						urgent: false,
						order: 100 - waited
					});
				}
			}
			if (r.phase === 'draft') {
				out.push({
					id: r.id,
					name: r.name,
					text: `Rozpracovaná várka (${formatNumber(r.sent)} IČO), ještě neodeslaná robotovi`,
					when: `založena ${formatDate(r.created_at)}`,
					urgent: false,
					order: 1000
				});
			}
		}
		return out.sort((a, b) => a.order - b.order);
	});

	const share = (part: number, of: number) => (of > 0 ? formatPercent((part / of) * 100, 0) : '—');
</script>

<div class="page">
	<div class="page-head">
		<h1><strong>Várky</strong></h1>
		<div class="actions">
			<Button variant="secondary" href="/import"><Upload size={18} /> Nahrát soubor</Button>
			<Button href="/ico"><Layers size={18} /> Nová várka z IČO</Button>
		</div>
	</div>

	{#if error}
		<div class="panel">
			<EmptyState title="Várky se nepodařilo načíst" text={error}><Button variant="secondary" onclick={load}>Zkusit znovu</Button></EmptyState>
		</div>
	{:else if !rows}
		<p class="text-muted">Načítám…</p>
	{:else}
		<section class="panel panel-pad" aria-labelledby="hori">
			<h2 id="hori">Co je potřeba udělat</h2>
			{#if alerts.length === 0}
				<p class="text-muted">Nic nehoří. Žádná lhůta v příštích 7 dnech, robot odpověděl na všechny várky.</p>
			{:else}
				<ul class="alerts">
					{#each alerts as a (a.id + a.text)}
						<li class:urgent={a.urgent}>
							<a href="/davky/{a.id}">{a.name}</a>
							<span>{a.text}</span>
							<span class="when num">{a.when}</span>
						</li>
					{/each}
				</ul>
			{/if}
		</section>

		{#if rows.length === 0}
			<div class="panel">
				<EmptyState
					title="Zatím žádná várka"
					text="Várku sestavíte v seznamu IČO: vyfiltrujte, co chcete poslat robotovi, a zvolte „Vytvořit várku z výběru“. Hotový seznam, který už u robota je, nahrajete na stránce Import."
				>
					<Button href="/ico">Přejít na seznam IČO</Button>
				</EmptyState>
			</div>
		{:else}
			<div class="panel table-wrap">
				<table class="plain">
					<thead>
						<tr>
							<th>Várka</th>
							<th>Kde je</th>
							<th>Odesláno</th>
							<th class="right">IČO</th>
							<th class="right">ANO</th>
							<th class="right">NE</th>
							<th class="right">Doplnit do Siebelu</th>
							<th class="right">Na ochraně</th>
							<th>Statusy odeslat do</th>
						</tr>
					</thead>
					<tbody>
						{#each rows as r (r.id)}
							{@const by = sendBy(r, reserveDays)}
							<tr>
								<th scope="row"><a href="/davky/{r.id}">{r.name}</a></th>
								<td><StateDot state={PHASE_STATES[r.phase]} label={PHASE_LABELS[r.phase]} /></td>
								<td class="num" class:none={!r.sent_on}>{formatDate(r.sent_on)}</td>
								<td class="right num">{formatNumber(r.sent)}</td>
								<td class="right num">{formatNumber(r.owned)} <span class="text-muted">{share(r.owned, r.sent)}</span></td>
								<td class="right num">{formatNumber(r.other_owner)} <span class="text-muted">{share(r.other_owner, r.sent)}</span></td>
								<td class="right num">{formatNumber(r.missing)}</td>
								<td class="right num">{formatNumber(r.held)}</td>
								<td class="num" class:none={!by} class:late={by && by < today}>{formatDate(by)}</td>
							</tr>
						{/each}
					</tbody>
				</table>
			</div>
		{/if}
	{/if}
</div>

<style>
	.page {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: var(--space-4);
		padding: var(--space-4);
		align-content: start;
	}
	.page-head {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: var(--space-3);
		flex-wrap: wrap;
	}
	.actions {
		display: flex;
		gap: var(--space-2);
		flex-wrap: wrap;
	}
	h2 {
		margin-bottom: var(--space-3);
	}
	.table-wrap {
		overflow-x: auto;
	}
	.table-wrap td:first-child {
		white-space: nowrap;
	}
	.alerts {
		list-style: none;
		margin: 0;
		padding: 0;
		display: grid;
		gap: var(--space-2);
	}
	.alerts li {
		display: grid;
		grid-template-columns: minmax(140px, 1fr) minmax(0, 2fr) auto;
		gap: var(--space-3);
		align-items: baseline;
		padding: 10px 14px;
		border-radius: var(--radius);
		background: rgb(11 27 51 / 0.04);
		background: var(--surface-2, rgba(11, 27, 51, 0.03));
	}
	.alerts li.urgent {
		background: var(--accent-50);
	}
	.alerts a {
		font-weight: 600;
		color: var(--ink);
	}
	.when {
		color: var(--text-2);
		white-space: nowrap;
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
	.late {
		font-weight: 700;
	}
	@media (max-width: 720px) {
		.alerts li {
			grid-template-columns: 1fr;
		}
	}
</style>
