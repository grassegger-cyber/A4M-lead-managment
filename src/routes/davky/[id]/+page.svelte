<script lang="ts">
	/**
	 * One batch sent to the robot: what went out and what came back, the answer of the robot, the
	 * extension by 30 days and the files returned to the operator.
	 */
	import { onMount } from 'svelte';
	import { page } from '$app/state';
	import ArrowLeft from '@lucide/svelte/icons/arrow-left';
	import Download from '@lucide/svelte/icons/download';
	import Upload from '@lucide/svelte/icons/upload';
	import { call } from '$lib/api';
	import { buildWorkbook, saveBlob } from '$lib/excel/write';
	import { formatDate, formatDateTime, formatNumber, formatPercent } from '$lib/format';
	import Button from '$lib/components/Button.svelte';
	import Confirm from '$lib/components/Confirm.svelte';
	import EmptyState from '$lib/components/EmptyState.svelte';
	import { toast } from '$lib/components/toasts.svelte';
	import { cohortStatusLabel } from '../labels';
	import type { CohortRow } from '../labels';

	interface ImportRow {
		id: number;
		filename: string;
		purpose: string;
		status: string;
		created_at: string;
		applied_at: string | null;
		created_by_name: string | null;
		rows: number;
	}
	interface FileRow {
		id: number;
		created_at: string;
		created_by_name: string | null;
		total: number;
		extend_count: number;
		blank_count: number;
		confirmed_at: string | null;
		extended_count: number | null;
		cancelled_at: string | null;
	}
	interface Detail {
		cohort: CohortRow;
		imports: ImportRow[];
		files: FileRow[];
		reserveDays: number;
	}

	const id = $derived(Number(page.params.id));
	let detail = $state<Detail | null>(null);
	let error = $state<string | null>(null);
	let busy = $state(false);
	let confirmFile = $state<FileRow | null>(null);
	let confirmOpen = $state(false);

	const c = $derived(detail?.cohort ?? null);
	const openFile = $derived(detail?.files.find((f) => !f.confirmed_at && !f.cancelled_at) ?? null);
	const share = (part: number, of: number) => (of > 0 ? formatPercent((part / of) * 100, 0) : '—');
	const listHref = (outcome: string) => `/ico?cohort=${id}&robot=${outcome}`;
	const resultHref = $derived(c ? `/import?davka=${id}&nazev=${encodeURIComponent(c.name)}` : '/import');

	/** Day by which the extension file has to go out: the earliest end of ownership minus the reserve. */
	const sendBy = $derived.by(() => {
		if (!c?.first_end_on || !detail) return null;
		const d = new Date(`${c.first_end_on}T00:00:00Z`);
		d.setUTCDate(d.getUTCDate() - detail.reserveDays);
		return d.toISOString().slice(0, 10);
	});

	async function load() {
		error = null;
		try {
			detail = await call<Detail>('cohorts.get', { id });
		} catch (e) {
			error = e instanceof Error ? e.message : 'Dávku se nepodařilo načíst.';
		}
	}
	onMount(load);

	async function makeFile() {
		busy = true;
		try {
			const file = await call<{
				id: number;
				filename: string;
				sheet: string;
				headers: [string, string];
				rows: [string, string][];
				extendCount: number;
				blankCount: number;
			}>('returns.file', { cohortId: id });
			saveBlob(
				await buildWorkbook([
					{ name: file.sheet, columns: [{ header: file.headers[0], width: 16 }, { header: file.headers[1], width: 24 }], rows: file.rows, textOnly: true }
				]),
				file.filename
			);
			toast.success(
				file.blankCount
					? `Soubor č. ${file.id} je stažený. ${formatNumber(file.blankCount)} IČO už prodloužení využilo, status u nich doplňte ručně.`
					: `Soubor č. ${file.id} je stažený: ${formatNumber(file.extendCount)} IČO k prodloužení.`
			);
			await load();
		} catch (e) {
			toast.error(e instanceof Error ? e.message : 'Soubor se nepodařilo připravit.');
		} finally {
			busy = false;
		}
	}

	async function confirmSent() {
		if (!confirmFile) return;
		const res = await call<{ extended: number }>('returns.confirm', { id: confirmFile.id });
		toast.success(`Potvrzeno. Konec vlastnictví posunut u ${formatNumber(res.extended)} IČO.`);
		await load();
	}

	async function discard(file: FileRow) {
		try {
			await call('returns.cancel', { id: file.id });
			await load();
		} catch (e) {
			toast.error(e instanceof Error ? e.message : 'Soubor se nepodařilo zahodit.');
		}
	}

	const PURPOSE: Record<string, string> = { cleaning: 'Seznam pro robota', robot_result: 'Výstup z robota', database: 'Import do databáze' };
	function fileState(f: FileRow): string {
		if (f.cancelled_at) return 'Zahozen';
		if (f.confirmed_at) return `Odeslán ${formatDate(f.confirmed_at)} · prodlouženo ${formatNumber(f.extended_count ?? 0)}`;
		return 'Čeká na potvrzení odeslání';
	}
</script>

<svelte:head><title>{c ? c.name : 'Dávka'} · Lead management A4M</title></svelte:head>

<div class="page">
	<div><Button href="/davky" variant="ghost"><ArrowLeft size={18} /> Dávky</Button></div>

	{#if error}
		<div class="panel">
			<EmptyState title="Dávku se nepodařilo načíst" text={error}><Button variant="secondary" onclick={load}>Zkusit znovu</Button></EmptyState>
		</div>
	{:else if !c || !detail}
		<p class="text-muted">Načítám…</p>
	{:else}
		<div class="page-head">
			<div>
				<h1>{c.name}</h1>
				<p class="text-muted">
					Odesláno robotovi {formatDate(c.sent_on)} · {cohortStatusLabel(c)}{#if c.result_on}&nbsp;· výstup z {formatDate(c.result_on)}{/if}
				</p>
			</div>
			<Button href={resultHref} variant={c.result_on ? 'secondary' : 'primary'}>
				<Upload size={18} /> {c.result_on ? 'Nahrát další výstup z robota' : 'Nahrát výstup z robota'}
			</Button>
		</div>

		<div class="panel">
			<table class="plain">
				<thead><tr><th>Výsledek</th><th class="right">IČO</th><th class="right">Podíl</th><th>Co s nimi</th><th></th></tr></thead>
				<tbody>
					<tr>
						<th scope="row">Odesláno robotovi</th>
						<td class="right num">{formatNumber(c.sent)}</td>
						<td></td>
						<td class="text-muted">Všechna IČO této dávky.</td>
						<td class="right"><Button href="/ico?cohort={id}" variant="ghost">Zobrazit</Button></td>
					</tr>
					<tr>
						<th scope="row">Převzato, jsme vlastníkem</th>
						<td class="right num">{formatNumber(c.owned)}</td>
						<td class="right num">{share(c.owned, c.sent)}</td>
						<td class="text-muted">Na ochranném useru, běží lhůta 30 + 30 dní.</td>
						<td class="right"><Button href={listHref('owned')} variant="ghost" disabled={!c.owned}>Zobrazit</Button></td>
					</tr>
					<tr>
						<th scope="row">Nepuštěno, jiný vlastník</th>
						<td class="right num">{formatNumber(c.other_owner)}</td>
						<td class="right num">{share(c.other_owner, c.sent)}</td>
						<td class="text-muted">K hledání vlastníka v Siebelu a žádosti o uvolnění. Export uděláte v seznamu.</td>
						<td class="right"><Button href={listHref('other_owner')} variant="ghost" disabled={!c.other_owner}>Zobrazit</Button></td>
					</tr>
					<tr>
						<th scope="row">Není v Siebelu</th>
						<td class="right num">{formatNumber(c.missing)}</td>
						<td class="right num">{share(c.missing, c.sent)}</td>
						<td class="text-muted">Ručně založit v Siebelu, pak znovu na robota.</td>
						<td class="right"><Button href={listHref('missing_in_siebel')} variant="ghost" disabled={!c.missing}>Zobrazit</Button></td>
					</tr>
					<tr>
						<th scope="row">Bez odpovědi</th>
						<td class="right num">{formatNumber(c.no_answer)}</td>
						<td class="right num">{share(c.no_answer, c.sent)}</td>
						<td class="text-muted">Bylo v seznamu, ve výstupu z robota zatím chybí.</td>
						<td class="right"><Button href={listHref('-')} variant="ghost" disabled={!c.no_answer}>Zobrazit</Button></td>
					</tr>
				</tbody>
			</table>
		</div>

		<h2>Prodloužení o 30 dnů</h2>
		<div class="panel panel-pad steps">
			{#if !c.result_on}
				<p class="text-muted">Prodloužení půjde připravit, až k dávce nahrajete výstup z robota.</p>
			{:else if c.held === 0}
				<p class="text-muted">Z této dávky teď nedržíme žádné IČO na ochranném useru, není co prodlužovat.</p>
			{:else}
				<p>
					Na ochranném useru držíme <strong class="num">{formatNumber(c.held)}</strong> IČO, z toho
					<strong class="num">{formatNumber(c.extendable)}</strong> lze ještě prodloužit.
					{#if c.first_end_on}Nejbližší konec vlastnictví je <strong class="num">{formatDate(c.first_end_on)}</strong>{#if sendBy && c.extendable > 0}, soubor má
						odejít nejpozději <strong class="num">{formatDate(sendBy)}</strong>{/if}.{/if}
				</p>
				<div class="row">
					<Button onclick={makeFile} loading={busy} disabled={c.extendable === 0 || !!openFile}>
						<Download size={18} /> Soubor „Prodloužit o 30 dnů“
					</Button>
					{#if openFile}
						<span class="text-muted">Soubor č. {openFile.id} čeká na potvrzení odeslání.</span>
					{:else if c.extendable === 0}
						<span class="text-muted">Prodloužení je u této dávky využité, podruhé ho operátor nepřijme.</span>
					{/if}
				</div>
			{/if}
		</div>

		{#if detail.files.length}
			<div class="panel">
				<table class="plain">
					<thead><tr><th>Soubor č.</th><th>Vytvořen</th><th class="right">IČO</th><th class="right">K prodloužení</th><th>Stav</th><th></th></tr></thead>
					<tbody>
						{#each detail.files as f (f.id)}
							<tr>
								<td class="num">{f.id}</td>
								<td>{formatDateTime(f.created_at)} <span class="text-muted">· {f.created_by_name ?? '—'}</span></td>
								<td class="right num">{formatNumber(f.total)}</td>
								<td class="right num">{formatNumber(f.extend_count)}</td>
								<td>{fileState(f)}</td>
								<td class="right actions">
									{#if !f.confirmed_at && !f.cancelled_at}
										<Button
											onclick={() => {
												confirmFile = f;
												confirmOpen = true;
											}}>Potvrdit odeslání</Button
										>
										<Button variant="secondary" onclick={() => discard(f)}>Zahodit</Button>
									{/if}
								</td>
							</tr>
						{/each}
					</tbody>
				</table>
			</div>
		{/if}

		<h2>Nahrané soubory</h2>
		<div class="panel">
			<table class="plain">
				<thead><tr><th>Import č.</th><th>Co to je</th><th>Soubor</th><th>Nahráno</th><th class="right">Řádků</th></tr></thead>
				<tbody>
					{#each detail.imports as imp (imp.id)}
						<tr>
							<td class="num"><a href="/import/{imp.id}">{imp.id}</a></td>
							<td>{PURPOSE[imp.purpose] ?? imp.purpose}</td>
							<td>{imp.filename}</td>
							<td>{formatDateTime(imp.created_at)} <span class="text-muted">· {imp.created_by_name ?? '—'}</span></td>
							<td class="right num">{formatNumber(imp.rows)}</td>
						</tr>
					{/each}
				</tbody>
			</table>
		</div>
	{/if}
</div>

<Confirm
	bind:open={confirmOpen}
	title="Potvrdit odeslání souboru"
	message={confirmFile
		? `Soubor č. ${confirmFile.id} jste nahráli operátorovi? U ${formatNumber(confirmFile.extend_count)} IČO se konec vlastnictví posune o 30 dní a prodloužení se označí jako využité. Nejde to vzít zpět.`
		: ''}
	confirmLabel="Ano, odesláno"
	onConfirm={confirmSent}
/>

<style>
	.page {
		display: grid;
		gap: var(--space-4);
		padding: var(--space-4);
		align-content: start;
	}
	.page-head {
		display: flex;
		align-items: flex-start;
		justify-content: space-between;
		gap: var(--space-3);
	}
	h2 {
		margin-top: var(--space-2);
	}
	table.plain {
		width: 100%;
		border-collapse: collapse;
	}
	table.plain th,
	table.plain td {
		padding: 12px 16px;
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
	table.plain tbody th {
		font-weight: 600;
		white-space: nowrap;
	}
	.right {
		text-align: right !important;
	}
	.actions {
		white-space: nowrap;
	}
	.actions :global(.btn + .btn) {
		margin-left: var(--space-2);
	}
	.steps {
		display: grid;
		gap: var(--space-3);
	}
	.row {
		display: flex;
		align-items: center;
		gap: var(--space-3);
		flex-wrap: wrap;
	}
</style>
