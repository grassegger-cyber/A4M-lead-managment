<script lang="ts">
	/**
	 * One batch (várka) from start to end:
	 * 1. assembling: ARES, operator, removing IČO, request file for the robot, marking it as sent;
	 * 2. waiting for the answer of the robot (import of the RESULT file);
	 * 3. protection: IČO taken from the protective user, final statuses, file of statuses;
	 * 4. done.
	 */
	import RaynetCard from './RaynetCard.svelte';
	import { onMount } from 'svelte';
	import { page } from '$app/state';
	import { goto } from '$app/navigation';
	import ArrowLeft from '@lucide/svelte/icons/arrow-left';
	import Download from '@lucide/svelte/icons/download';
	import Upload from '@lucide/svelte/icons/upload';
	import Search from '@lucide/svelte/icons/search';
	import Check from '@lucide/svelte/icons/check';
	import { call } from '$lib/api';
	import { buildWorkbook, saveBlob } from '$lib/excel/write';
	import { robotRequestBlob } from '$lib/excel/robot-request';
	import { formatDate, formatDateTime, formatNumber, formatPhone, plural, toIsoDate } from '$lib/format';
	import { FINAL_STATUSES, FINAL_STATUS_LABELS, OPERATOR_LABELS, ROBOT_OUTCOME_LABELS, stateLabel } from '$lib/states';
	import type { FinalStatus, Operator } from '$lib/states';
	import Button from '$lib/components/Button.svelte';
	import Confirm from '$lib/components/Confirm.svelte';
	import Dialog from '$lib/components/Dialog.svelte';
	import EmptyState from '$lib/components/EmptyState.svelte';
	import Field from '$lib/components/Field.svelte';
	import Pagination from '$lib/components/Pagination.svelte';
	import StateDot from '$lib/components/StateDot.svelte';
	import { toast } from '$lib/components/toasts.svelte';
	import DateInput from '../../ico/DateInput.svelte';
	import { PHASE_LABELS, PHASE_STATES, ROBOT_ANSWER_DAYS, daysBetween, relativeDays, sendBy } from '../labels';
	import type { CohortRow, Phase } from '../labels';

	interface Checks {
		ares_due: number;
		inactive: number;
		vodafone: number;
		no_phone: number;
		not_sendable: number;
		operator_due: number;
		/** IČO the operator check covers, and those of them without any mobile number. */
		operator_icos: number;
		operator_no_mobile: number;
		aresMaxAgeDays: number;
		operatorMaxAgeDays: number;
		pricePerLookup: number;
		currency: string;
	}
	interface ImportRow {
		id: number;
		filename: string;
		purpose: string;
		status: string;
		created_at: string;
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
		status_count: number;
		confirmed_at: string | null;
		extended_count: number | null;
		returned_count: number | null;
		cancelled_at: string | null;
	}
	interface Detail {
		cohort: CohortRow;
		checks: Checks;
		imports: ImportRow[];
		files: FileRow[];
		reserveDays: number;
		today: string;
	}
	interface Member {
		ico: string;
		name: string | null;
		subject_type: string | null;
		region_name: string | null;
		district_name: string | null;
		state: string;
		current_batch: boolean;
		ico_valid: boolean | null;
		ares_note: string | null;
		ownership_ends_on: string | null;
		ownership_extended_on: string | null;
		robot_outcome: string | null;
		removed_on: string | null;
		removed_note: string | null;
		planned_status: FinalStatus | null;
		status_sent_on: string | null;
		phone: string | null;
		operator: string | null;
		contact_name: string | null;
		phone_count: number;
	}
	type View =
		| 'all'
		| 'owned'
		| 'other_owner'
		| 'missing'
		| 'no_answer'
		| 'held'
		| 'without_status'
		| 'removed'
		| 'returned'
		| 'inactive'
		| 'vodafone'
		| 'no_phone';

	const id = $derived(Number(page.params.id));
	let detail = $state<Detail | null>(null);
	let error = $state<string | null>(null);

	const c = $derived(detail?.cohort ?? null);
	const checks = $derived(detail?.checks ?? null);
	const phase = $derived<Phase>(c?.phase ?? 'draft');
	const today = $derived(detail?.today ?? toIsoDate(new Date()));
	const openFile = $derived(detail?.files.find((f) => !f.confirmed_at && !f.cancelled_at) ?? null);
	const deadline = $derived(c && detail ? sendBy(c, detail.reserveDays) : null);

	// ---------- members ----------
	let view = $state<View>('all');
	let search = $state('');
	let pageNo = $state(1);
	const pageSize = 100;
	let members = $state<{ rows: Member[]; total: number } | null>(null);
	let membersLoading = $state(false);
	let selected = $state<Set<string>>(new Set());
	let searchTimer: ReturnType<typeof setTimeout> | undefined;

	const views = $derived.by(() => {
		if (!c || !checks) return [] as { key: View; label: string; count: number }[];
		const list: { key: View; label: string; count: number }[] =
			phase === 'draft'
				? [
						{ key: 'all', label: 'Vše', count: c.sent },
						{ key: 'inactive', label: 'Neaktivní v ARES', count: checks.inactive },
						{ key: 'vodafone', label: 'S Vodafonem', count: checks.vodafone },
						{ key: 'no_phone', label: 'Bez telefonu', count: checks.no_phone }
					]
				: [
						{ key: 'all', label: 'Vše', count: c.sent },
						{ key: 'owned', label: 'ANO', count: c.owned },
						{ key: 'other_owner', label: 'NE', count: c.other_owner },
						{ key: 'missing', label: 'Doplnit do Siebelu', count: c.missing },
						{ key: 'no_answer', label: 'Bez odpovědi', count: c.no_answer },
						{ key: 'held', label: 'Na ochraně', count: c.held },
						{ key: 'without_status', label: 'Na ochraně bez statusu', count: c.held - c.with_status },
						{ key: 'removed', label: 'Odebráno', count: c.removed },
						{ key: 'returned', label: 'Vráceno se statusem', count: c.returned }
					];
		return list.filter((v) => v.key === 'all' || v.count > 0 || v.key === view);
	});

	async function load() {
		error = null;
		try {
			detail = await call<Detail>('cohorts.get', { id });
		} catch (e) {
			error = e instanceof Error ? e.message : 'Várku se nepodařilo načíst.';
		}
	}

	async function loadMembers() {
		membersLoading = true;
		try {
			members = await call<{ rows: Member[]; total: number }>('cohorts.members', { id, view, search, page: pageNo, pageSize });
		} catch (e) {
			toast.error(e instanceof Error ? e.message : 'Seznam IČO se nepodařilo načíst.');
		} finally {
			membersLoading = false;
		}
	}

	async function reload() {
		await Promise.all([load(), loadMembers()]);
	}
	onMount(reload);

	function setView(next: View) {
		view = next;
		pageNo = 1;
		selected = new Set();
		void loadMembers();
	}
	function onSearch() {
		clearTimeout(searchTimer);
		searchTimer = setTimeout(() => {
			pageNo = 1;
			void loadMembers();
		}, 300);
	}

	const pageIcos = $derived(members?.rows.map((r) => r.ico) ?? []);
	const allOnPage = $derived(pageIcos.length > 0 && pageIcos.every((i) => selected.has(i)));
	function togglePage() {
		const next = new Set(selected);
		if (allOnPage) pageIcos.forEach((i) => next.delete(i));
		else pageIcos.forEach((i) => next.add(i));
		selected = next;
	}
	function toggle(ico: string) {
		const next = new Set(selected);
		if (next.has(ico)) next.delete(ico);
		else next.add(ico);
		selected = next;
	}
	async function selectWholeView() {
		const res = await call<{ icos: string[] }>('cohorts.memberIcos', { id, view });
		selected = new Set(res.icos);
	}

	// ---------- step 1: assembling ----------
	let progress = $state<string | null>(null);
	let running = $state(false);
	let operatorConfirmOpen = $state(false);

	async function runAres() {
		running = true;
		let done = 0;
		let inactive = 0;
		try {
			for (;;) {
				const r = await call<{ checked: number; inactive: number; remaining: number }>('cohorts.aresNext', { id });
				done += r.checked;
				inactive += r.inactive;
				progress = `ARES: ověřeno ${formatNumber(done)}, zbývá ${formatNumber(r.remaining)}…`;
				if (!r.remaining) break;
			}
			toast.success(`ARES: ověřeno ${formatNumber(done)} IČO, z toho neaktivních ${formatNumber(inactive)}.`);
		} catch (e) {
			toast.error(e instanceof Error ? e.message : 'Ověření v ARES se přerušilo.');
		} finally {
			running = false;
			progress = null;
			await reload();
		}
	}

	/** Bumped after the operator check: the Raynet card counts again. */
	let raynetRefresh = $state(0);

	async function runOperator() {
		running = true;
		let done = 0;
		let vodafone = 0;
		let failed = 0;
		let afterId = 0;
		try {
			for (;;) {
				const r = await call<{
					checked: number;
					vodafone: number;
					failed: number;
					lastId: number;
					remaining: number;
					stopped: boolean;
					error: string | null;
				}>('cohorts.operatorNext', { id, afterId });
				done += r.checked;
				vodafone += r.vodafone;
				failed += r.failed;
				afterId = r.lastId;
				progress = `Operátor: ověřeno ${formatNumber(done)}, zbývá ${formatNumber(r.remaining)}…`;
				if (r.stopped) {
					toast.error(
						`Ověřování se zastavilo: ${r.error ?? 'CheckMobi odmítl další dotazy.'} Ověřeno ${formatNumber(done)} čísel, výsledky jsou uložené. Zbytek doověříte stejným tlačítkem.`
					);
					return;
				}
				if (!r.remaining) break;
			}
			toast.success(
				`Operátor ověřen u ${formatNumber(done)} čísel, Vodafone ${formatNumber(vodafone)}${failed ? `, nepovedlo se ${formatNumber(failed)}` : ''}.`
			);
		} catch (e) {
			toast.error(e instanceof Error ? e.message : 'Ověření operátora se přerušilo.');
		} finally {
			running = false;
			progress = null;
			raynetRefresh++;
			await reload();
		}
	}

	async function removeGroup(group: 'inactive' | 'vodafone' | 'no_phone' | 'not_sendable') {
		try {
			const r = await call<{ removed: number }>('cohorts.removeMembers', { id, view: group });
			toast.success(`Z várky vyřazeno ${formatNumber(r.removed)} IČO.`);
			if (view === group) view = 'all';
			await reload();
		} catch (e) {
			toast.error(e instanceof Error ? e.message : 'IČO se nepodařilo vyřadit.');
		}
	}

	async function removeSelected() {
		try {
			const r = await call<{ removed: number }>('cohorts.removeMembers', { id, icos: [...selected] });
			toast.success(`Z várky vyřazeno ${formatNumber(r.removed)} IČO.`);
			selected = new Set();
			await reload();
		} catch (e) {
			toast.error(e instanceof Error ? e.message : 'IČO se nepodařilo vyřadit.');
		}
	}

	let requestBusy = $state(false);
	let requestDownloaded = $state(false);
	async function downloadRequest() {
		requestBusy = true;
		try {
			const file = await call<{ filename: string; sheet: string; icoHeader: string; loginHeader: string; login: string; icos: string[] }>(
				'cohorts.requestFile',
				{ id }
			);
			saveBlob(await robotRequestBlob(file), file.filename);
			requestDownloaded = true;
			toast.success(`Soubor ${file.filename} je stažený (${formatNumber(file.icos.length)} IČO).`);
		} catch (e) {
			toast.error(e instanceof Error ? e.message : 'Soubor se nepodařilo připravit.');
		} finally {
			requestBusy = false;
		}
	}

	let sentOpen = $state(false);
	let sentOn = $state('');
	async function markSent() {
		const r = await call<{ sent: number; left: number }>('cohorts.markSent', { id, sentOn });
		toast.success(`Várka je u robota: ${formatNumber(r.sent)} IČO${r.left ? `, ${formatNumber(r.left)} vyřazeno kvůli stavu` : ''}.`);
		view = 'all';
		selected = new Set();
		await reload();
	}

	// ---------- step 3: protection ----------
	let removedOpen = $state(false);
	let removedOn = $state('');
	let removedNote = $state('');
	let removedBusy = $state(false);
	let removedError = $state<string | null>(null);
	async function markRemoved() {
		removedBusy = true;
		removedError = null;
		try {
			const r = await call<{ marked: number }>('cohorts.markRemoved', { id, icos: [...selected], removedOn, note: removedNote });
			toast.success(`Označeno ${formatNumber(r.marked)} IČO jako odebraných z ochrany.`);
			removedOpen = false;
			selected = new Set();
			await reload();
		} catch (e) {
			removedError = e instanceof Error ? e.message : 'Označení se nepodařilo.';
		} finally {
			removedBusy = false;
		}
	}
	async function undoRemoved(ico: string) {
		try {
			await call('cohorts.undoRemoved', { id, ico });
			toast.success(`IČO ${ico} je zpět na ochranném userovi.`);
			await reload();
		} catch (e) {
			toast.error(e instanceof Error ? e.message : 'Nepodařilo se.');
		}
	}

	let bulkStatus = $state<string>('');
	/** bulk: from the bar over the list (clears the selection); otherwise the select in one row. */
	async function setStatus(icos: string[], status: string | null, bulk = false) {
		try {
			const r = await call<{ updated: number }>('cohorts.setStatus', { id, icos, status });
			if (bulk) {
				toast.success(`Status nastaven u ${formatNumber(r.updated)} IČO.`);
				selected = new Set();
				bulkStatus = '';
			}
			await reload();
		} catch (e) {
			toast.error(e instanceof Error ? e.message : 'Status se nepodařilo nastavit.');
		}
	}

	let fileBusy = $state(false);
	async function makeStatusFile() {
		fileBusy = true;
		try {
			const file = await call<{
				id: number;
				filename: string;
				sheet: string;
				headers: [string, string];
				rows: [string, string][];
				extendCount: number;
				statusCount: number;
				blankCount: number;
			}>('returns.file', { cohortId: id });
			saveBlob(
				await buildWorkbook([
					{ name: file.sheet, columns: [{ header: file.headers[0], width: 16 }, { header: file.headers[1], width: 24 }], rows: file.rows, textOnly: true }
				]),
				file.filename
			);
			const parts = [
				file.statusCount ? `${formatNumber(file.statusCount)} se statusem` : null,
				file.extendCount ? `${formatNumber(file.extendCount)} k prodloužení` : null,
				file.blankCount ? `${formatNumber(file.blankCount)} bez statusu (doplňte ručně)` : null
			].filter(Boolean);
			toast.success(`Soubor č. ${file.id} je stažený: ${parts.join(', ')}.`);
			await load();
		} catch (e) {
			toast.error(e instanceof Error ? e.message : 'Soubor se nepodařilo připravit.');
		} finally {
			fileBusy = false;
		}
	}
	let confirmFile = $state<FileRow | null>(null);
	let confirmFileOpen = $state(false);
	async function confirmFileSent() {
		if (!confirmFile) return;
		const r = await call<{ extended: number; returned: number }>('returns.confirm', { id: confirmFile.id });
		toast.success(`Potvrzeno: prodlouženo ${formatNumber(r.extended)} IČO, vráceno se statusem ${formatNumber(r.returned)}.`);
		await reload();
	}
	async function discardFile(f: FileRow) {
		try {
			await call('returns.cancel', { id: f.id });
			await load();
		} catch (e) {
			toast.error(e instanceof Error ? e.message : 'Soubor se nepodařilo zahodit.');
		}
	}

	// ---------- name, note, delete ----------
	let editOpen = $state(false);
	let editName = $state('');
	let editNote = $state('');
	let editResultOn = $state('');
	let editBusy = $state(false);
	let editError = $state<string | null>(null);
	async function saveEdit() {
		editBusy = true;
		editError = null;
		try {
			const { moved } = await call<{ moved: number }>('cohorts.update', {
				id,
				name: editName,
				note: editNote,
				...(c?.result_on ? { resultOn: editResultOn } : {})
			});
			if (moved) toast.success(`Konec ochrany je posunutý u ${formatNumber(moved)} IČO.`);
			editOpen = false;
			await load();
		} catch (e) {
			editError = e instanceof Error ? e.message : 'Uložení se nepodařilo.';
		} finally {
			editBusy = false;
		}
	}
	let deleteOpen = $state(false);
	async function deleteDraft() {
		await call('cohorts.delete', { id });
		toast.success('Rozpracovaná várka je smazaná.');
		goto('/');
	}

	// ---------- export of the shown list ----------
	async function exportView() {
		try {
			const rows: Member[] = [];
			for (let p = 1; ; p++) {
				const part = await call<{ rows: Member[]; total: number }>('cohorts.members', { id, view, search, page: p, pageSize: 500 });
				rows.push(...part.rows);
				if (rows.length >= part.total || part.rows.length === 0) break;
			}
			saveBlob(
				await buildWorkbook([
					{
						name: 'IČO',
						columns: [
							{ header: 'IČO', key: 'ico', width: 11 },
							{ header: 'Název', key: 'name', width: 40 },
							{ header: 'Kraj', key: 'region_name', width: 20 },
							{ header: 'Okres', key: 'district_name', width: 20 },
							{ header: 'Telefon', key: 'phone', width: 16 },
							{ header: 'Kontakt', key: 'contact_name', width: 24 },
							{ header: 'Operátor', key: 'operator_label', width: 12 },
							{ header: 'Stav', key: 'state_label', width: 24 },
							{ header: 'Výsledek robota', key: 'outcome_label', width: 18 },
							{ header: 'Status', key: 'status_label', width: 20 },
							{ header: 'Konec ochrany', key: 'ownership_ends_on', width: 14, date: true },
							{ header: 'Odebráno', key: 'removed_on', width: 12, date: true }
						],
						rows: rows.map((r) => ({
							...r,
							operator_label: r.operator ? (OPERATOR_LABELS[r.operator as Operator] ?? r.operator) : '',
							state_label: stateLabel(r.state),
							outcome_label: r.robot_outcome ? (ROBOT_OUTCOME_LABELS[r.robot_outcome as keyof typeof ROBOT_OUTCOME_LABELS] ?? r.robot_outcome) : '',
							status_label: r.planned_status ? FINAL_STATUS_LABELS[r.planned_status] : ''
						}))
					}
				]),
				`varka-${id}-${view}.xlsx`
			);
		} catch (e) {
			toast.error(e instanceof Error ? e.message : 'Export se nepodařil.');
		}
	}

	const STEPS: { key: Phase; label: string }[] = [
		{ key: 'draft', label: 'Sestavení' },
		{ key: 'waiting', label: 'U robota' },
		{ key: 'protection', label: 'Ochrana a statusy' },
		{ key: 'done', label: 'Hotovo' }
	];
	const stepIndex = $derived(STEPS.findIndex((s) => s.key === phase));
	const PURPOSE: Record<string, string> = { cleaning: 'Seznam pro robota', robot_result: 'Výsledek z robota', database: 'Import do databáze' };
	const resultHref = $derived(c ? `/import?davka=${id}&nazev=${encodeURIComponent(c.name)}` : '/import');
	const cost = $derived(checks ? checks.operator_due * checks.pricePerLookup : 0);
	const statusOptions = FINAL_STATUSES.map((s) => ({ value: s, label: FINAL_STATUS_LABELS[s] }));
	const selectable = $derived(phase === 'draft' || phase === 'protection');

	function fileState(f: FileRow): string {
		if (f.cancelled_at) return 'Zahozen';
		if (f.confirmed_at)
			return `Odeslán ${formatDate(f.confirmed_at)} · prodlouženo ${formatNumber(f.extended_count ?? 0)}, vráceno ${formatNumber(f.returned_count ?? 0)}`;
		return 'Čeká na potvrzení odeslání';
	}
</script>

{#snippet operatorNothingDue()}
	{#if checks}
		{@const withMobile = checks.operator_icos - checks.operator_no_mobile}
		{#if withMobile}
			<p class="ok">
				Operátor je ověřený u všech <span class="num">{formatNumber(withMobile)}</span> IČO, u kterých známe mobilní číslo.
			</p>
		{/if}
		{#if checks.operator_no_mobile}
			<p class:warn={!withMobile}>
				{#if !withMobile}Operátora není na čem ověřit.{/if}
				Bez mobilního čísla: <strong class="num">{formatNumber(checks.operator_no_mobile)}</strong> z {formatNumber(checks.operator_icos)} IČO.
				Čísla doplníte přes <a href="/import">Import</a>.
			</p>
		{/if}
	{/if}
{/snippet}

<svelte:head><title>{c ? c.name : 'Várka'} · Lead management A4M</title></svelte:head>

<div class="page">
	<div><Button href="/" variant="ghost"><ArrowLeft size={18} /> Várky</Button></div>

	{#if error}
		<div class="panel">
			<EmptyState title="Várku se nepodařilo načíst" text={error}><Button variant="secondary" onclick={load}>Zkusit znovu</Button></EmptyState>
		</div>
	{:else if !c || !detail || !checks}
		<p class="text-muted">Načítám…</p>
	{:else}
		<div class="page-head">
			<div>
				<h1>{c.name}</h1>
				<p class="text-muted meta">
					<StateDot state={PHASE_STATES[phase]} label={PHASE_LABELS[phase]} />
					<span>&nbsp;· {formatNumber(c.sent)} IČO · založena {formatDate(c.created_at)}{#if c.sent_on}&nbsp;· odeslána robotovi {formatDate(c.sent_on)}{/if}{#if c.result_on}&nbsp;· výsledek z {formatDate(c.result_on)}{/if}</span>
				</p>
				{#if c.note}<p class="note">{c.note}</p>{/if}
			</div>
			<div class="head-actions">
				<Button
					variant="ghost"
					onclick={() => {
						editName = c!.name;
						editNote = c!.note ?? '';
						editResultOn = c!.result_on ?? '';
						editError = null;
						editOpen = true;
					}}>Upravit várku</Button
				>
				{#if phase === 'draft'}
					<Button variant="ghost" onclick={() => (deleteOpen = true)}>Smazat</Button>
				{/if}
			</div>
		</div>

		<ol class="steps" aria-label="Postup várky">
			{#each STEPS as s, i (s.key)}
				<li class:done={i < stepIndex} class:current={i === stepIndex} aria-current={i === stepIndex ? 'step' : undefined}>
					<span class="step-no">{#if i < stepIndex}<Check size={14} />{:else}{i + 1}{/if}</span>
					{s.label}
				</li>
			{/each}
		</ol>

		<!-- What to do now -->
		{#if phase === 'draft'}
			<div class="cards">
				<section class="panel panel-pad card">
					<h2>1. Ověřit IČO v ARES</h2>
					{#if checks.ares_due}
						<p>
							<strong class="num">{formatNumber(checks.ares_due)}</strong> IČO nebylo v ARES ověřeno posledních {checks.aresMaxAgeDays} dní. Ověření
							doplní obor, rok založení, kraj a okres a neaktivní IČO označí.
						</p>
						<Button onclick={runAres} loading={running} disabled={running}>Ověřit v ARES</Button>
					{:else}
						<p class="ok">Všechna IČO jsou v ARES ověřená.</p>
					{/if}
					{#if checks.inactive}
						<p>Neaktivních IČO: <strong class="num">{formatNumber(checks.inactive)}</strong></p>
						<Button variant="secondary" onclick={() => removeGroup('inactive')} disabled={running}>Vyřadit neaktivní</Button>
					{/if}
				</section>

				<section class="panel panel-pad card">
					<h2>2. Ověřit operátora <span class="text-muted">(nepovinné)</span></h2>
					<p class="text-muted">Levnější je ověřit operátora až po výsledku robota: platí se pak jen za IČO s ANO.</p>
					{#if checks.operator_due}
						<p>
							<strong class="num">{formatNumber(checks.operator_due)}</strong>
							{plural(checks.operator_due, 'mobilní číslo', 'mobilní čísla', 'mobilních čísel')} bez ověření (nebo starší {checks.operatorMaxAgeDays} dní). Odhad
							ceny CheckMobi: <strong class="num">{cost.toLocaleString('cs-CZ', { maximumFractionDigits: 2 })} {checks.currency}</strong>.
						</p>
						<Button onclick={() => (operatorConfirmOpen = true)} disabled={running}>Ověřit operátora</Button>
					{:else}
						{@render operatorNothingDue()}
					{/if}
					<p class="text-muted">
						S Vodafonem: <strong class="num">{formatNumber(checks.vodafone)}</strong> · bez telefonu:
						<strong class="num">{formatNumber(checks.no_phone)}</strong>
					</p>
					<div class="row">
						{#if checks.vodafone}<Button variant="secondary" onclick={() => removeGroup('vodafone')} disabled={running}>Vyřadit s Vodafonem</Button>{/if}
						{#if checks.no_phone}<Button variant="secondary" onclick={() => removeGroup('no_phone')} disabled={running}>Vyřadit bez telefonu</Button>{/if}
					</div>
				</section>

				<section class="panel panel-pad card">
					<h2>3. Poslat robotovi</h2>
					{#if checks.not_sendable}
						<p class="warn">
							{formatNumber(checks.not_sendable)} IČO je mezitím v jiném stavu (v jiné várce, na ochraně, neaktivní). Při odeslání se vyřadí.
						</p>
					{/if}
					<p>Stáhněte soubor <code>newRequests_Potencial_nerozpoznane.xlsx</code>, pošlete ho robotovi a pak potvrďte odeslání.</p>
					<div class="row">
						<Button variant={requestDownloaded ? 'secondary' : 'primary'} onclick={downloadRequest} loading={requestBusy} disabled={running}>
							<Download size={18} /> Stáhnout soubor pro robota
						</Button>
						<Button
							variant={requestDownloaded ? 'primary' : 'secondary'}
							disabled={running}
							onclick={() => {
								sentOn = today;
								sentOpen = true;
							}}>Potvrdit odeslání</Button
						>
					</div>
				</section>
			</div>
			{#if progress}<p class="progress" aria-live="polite">{progress}</p>{/if}
		{:else if phase === 'waiting'}
			{@const waited = c.sent_on ? daysBetween(c.sent_on, today) : 0}
			<section class="panel panel-pad card">
				<h2>Čeká na výsledek z robota</h2>
				<p>
					Várka je u robota od <strong class="num">{formatDate(c.sent_on)}</strong> ({relativeDays(-waited)}). Výsledek obvykle přijde do {ROBOT_ANSWER_DAYS} dnů.{#if waited > ROBOT_ANSWER_DAYS}&nbsp;<strong
							>Už je to déle, zkontrolujte ho.</strong
						>{/if}
				</p>
				<p class="text-muted">Výsledek (soubor se sloupcem RESULT) nahrajte přes Import; zadáte tam i den, kdy se vrátil. Od něj běží ochrana.</p>
				<div class="row">
					<Button href={resultHref}><Upload size={18} /> Nahrát výsledek z robota</Button>
					<Button variant="secondary" onclick={downloadRequest} loading={requestBusy}><Download size={18} /> Soubor pro robota znovu</Button>
				</div>
			</section>
		{:else if phase === 'protection'}
			<section class="panel panel-pad card">
				<h2>Ochrana a statusy</h2>
				<p>
					Na ochranném userovi držíme <strong class="num">{formatNumber(c.held)}</strong> IČO, status má
					<strong class="num">{formatNumber(c.with_status)}</strong>.
					{#if c.first_end_on}Ochrana končí nejdříve <strong class="num">{formatDate(c.first_end_on)}</strong>{#if deadline}; soubor statusů odešlete
							nejpozději <strong class="num" class:late={deadline < today}>{formatDate(deadline)}</strong> ({relativeDays(daysBetween(today, deadline))}){/if}.{/if}
				</p>
				<p class="text-muted">
					V souboru statusů jsou jen IČO s výsledkem ANO, která držíme; NE a „Doplnit do Siebelu“ se neprodlužují a v souboru nejsou. IČO se
					statusem dostane ten status, ostatní „Prodloužit o 30 dnů“ (prodloužit jde jen jednou, potom zůstane status prázdný). Když přijde e-mail, že nám IČO vzali, vyberte ho v seznamu níže a zvolte „Odebráno z ochrany“.
				</p>
				<div class="row">
					<Button onclick={makeStatusFile} loading={fileBusy} disabled={!!openFile}><Download size={18} /> Připravit soubor statusů</Button>
					<Button variant="secondary" href={resultHref}><Upload size={18} /> Nahrát další výsledek z robota</Button>
				</div>
				{#if openFile}<p class="warn">Soubor č. {openFile.id} čeká na potvrzení odeslání (dole v Souborech statusů).</p>{/if}
			</section>
		{:else}
			<section class="panel panel-pad card">
				<h2>Várka je uzavřená</h2>
				<p class="text-muted">Z várky už nedržíme žádné IČO na ochranném userovi. Vrácená IČO jde zařadit do další várky.</p>
			</section>
		{/if}

		{#if phase === 'protection' || phase === 'done'}
			<section class="panel panel-pad card">
				<h2>Ověřit operátora</h2>
				{#if checks.operator_due}
					<p>
						U IČO s výsledkem ANO a „Doplnit do Siebelu“ je
						<strong class="num">{formatNumber(checks.operator_due)}</strong>
						{plural(checks.operator_due, 'mobilní číslo', 'mobilní čísla', 'mobilních čísel')} bez ověření (nebo starší {checks.operatorMaxAgeDays} dní). IČO s
						výsledkem NE se neověřují. Odhad ceny CheckMobi:
						<strong class="num">{cost.toLocaleString('cs-CZ', { maximumFractionDigits: 2 })} {checks.currency}</strong>.
					</p>
					<div class="row">
						<Button onclick={() => (operatorConfirmOpen = true)} disabled={running}>Ověřit operátora</Button>
					</div>
				{:else}
					{@render operatorNothingDue()}
				{/if}
				{#if progress}<p class="progress" aria-live="polite">{progress}</p>{/if}
			</section>
		{/if}

		{#if phase === 'protection' || phase === 'done'}
			<RaynetCard cohortId={id} refresh={raynetRefresh} />
		{/if}

		<!-- Results -->
		{#if phase !== 'draft'}
			<div class="tiles">
				<div class="tile"><span>Ve várce</span><strong class="num">{formatNumber(c.sent)}</strong></div>
				<div class="tile"><span>ANO</span><strong class="num">{formatNumber(c.owned)}</strong></div>
				<div class="tile"><span>NE</span><strong class="num">{formatNumber(c.other_owner)}</strong></div>
				<div class="tile"><span>Doplnit do Siebelu</span><strong class="num">{formatNumber(c.missing)}</strong></div>
				<div class="tile"><span>Bez odpovědi</span><strong class="num">{formatNumber(c.no_answer)}</strong></div>
				<div class="tile"><span>Odebráno</span><strong class="num">{formatNumber(c.removed)}</strong></div>
				<div class="tile"><span>Vráceno se statusem</span><strong class="num">{formatNumber(c.returned)}</strong></div>
			</div>
		{/if}

		<!-- Members -->
		<section class="panel members" aria-labelledby="ico-ve-varce">
			<div class="members-head">
				<h2 id="ico-ve-varce">IČO ve várce</h2>
				<div class="segmented views" role="tablist" aria-label="Pohled na IČO">
					{#each views as v (v.key)}
						<button type="button" role="tab" aria-selected={view === v.key} class:active={view === v.key} onclick={() => setView(v.key)}>
							{v.label} <span class="num">{formatNumber(v.count)}</span>
						</button>
					{/each}
				</div>
				<div class="tools">
					<label class="search">
						<Search size={16} />
						<span class="visually-hidden">Hledat ve várce</span>
						<input type="search" placeholder="IČO nebo název" bind:value={search} oninput={onSearch} />
					</label>
					<Button variant="ghost" onclick={exportView} disabled={!members?.total}><Download size={16} /> Excel</Button>
				</div>
			</div>

			{#if selected.size > 0}
				<div class="bulk" role="region" aria-label="Hromadné akce">
					<span><strong class="num">{formatNumber(selected.size)}</strong> vybráno</span>
					{#if members && selected.size < members.total}
						<Button variant="secondary" size="sm" onclick={selectWholeView}>Vybrat všech {formatNumber(members.total)}</Button>
					{/if}
					{#if phase === 'draft'}
						<Button size="sm" onclick={removeSelected}>Vyřadit z várky</Button>
					{:else if phase === 'protection'}
						<label class="inline-select">
							<span class="visually-hidden">Status pro vybraná IČO</span>
							<select bind:value={bulkStatus}>
								<option value="">Vyberte status…</option>
								{#each statusOptions as o (o.value)}<option value={o.value}>{o.label}</option>{/each}
								<option value="none">Bez statusu (prodloužit)</option>
							</select>
						</label>
						<Button size="sm" disabled={!bulkStatus} onclick={() => setStatus([...selected], bulkStatus === 'none' ? null : bulkStatus, true)}
							>Nastavit status</Button
						>
						<Button
							size="sm"
							variant="secondary"
							onclick={() => {
								removedOn = today;
								removedNote = '';
								removedError = null;
								removedOpen = true;
							}}>Odebráno z ochrany…</Button
						>
					{/if}
					<Button variant="secondary" size="sm" onclick={() => (selected = new Set())}>Zrušit výběr</Button>
				</div>
			{/if}

			<div class="table-wrap" aria-busy={membersLoading}>
				<table class="plain members-table">
					<thead>
						<tr>
							{#if selectable}
								<th class="check"><input type="checkbox" aria-label="Vybrat celou stránku" checked={allOnPage} onchange={togglePage} /></th>
							{/if}
							<th>IČO</th>
							<th>Název</th>
							<th>Okres</th>
							<th>Telefon</th>
							<th>Operátor</th>
							<th>Stav</th>
							{#if phase !== 'draft'}<th>Robot</th><th>Status</th><th>Konec ochrany</th>{/if}
						</tr>
					</thead>
					<tbody>
						{#each members?.rows ?? [] as m (m.ico)}
							{@const held = m.state === 'superuser' && m.current_batch}
							<tr class:selected={selected.has(m.ico)}>
								{#if selectable}
									<td class="check"><input type="checkbox" aria-label="Vybrat {m.ico}" checked={selected.has(m.ico)} onchange={() => toggle(m.ico)} /></td>
								{/if}
								<td class="num"><a href="/ico/{m.ico}">{m.ico}</a></td>
								<td>
									<span class="name">{m.name ?? 'Bez názvu'}</span>
									{#if m.subject_type}<span class="tag">{m.subject_type}</span>{/if}
									{#if m.ico_valid === false}<span class="tag warn-tag" title={m.ares_note ?? undefined}>{m.ares_note ?? 'Neaktivní'}</span>{/if}
								</td>
								<td>{m.district_name ?? m.region_name ?? '—'}</td>
								<td class="num">
									{formatPhone(m.phone)}{#if m.phone_count > 1}<span class="text-muted">&nbsp;+{m.phone_count - 1}</span>{/if}
									{#if m.contact_name}<div class="text-muted small">{m.contact_name}</div>{/if}
								</td>
								<td>{m.operator ? (OPERATOR_LABELS[m.operator as Operator] ?? m.operator) : '—'}</td>
								<td><StateDot state={m.state} /></td>
								{#if phase !== 'draft'}
									<td>{m.robot_outcome ? (ROBOT_OUTCOME_LABELS[m.robot_outcome as keyof typeof ROBOT_OUTCOME_LABELS] ?? m.robot_outcome) : '—'}</td>
									<td>
										{#if held && phase === 'protection'}
											<label class="inline-select">
												<span class="visually-hidden">Status {m.ico}</span>
												<select value={m.planned_status ?? ''} onchange={(e) => setStatus([m.ico], e.currentTarget.value || null)}>
													<option value="">— (prodloužit)</option>
													{#each statusOptions as o (o.value)}<option value={o.value}>{o.label}</option>{/each}
												</select>
											</label>
										{:else if m.removed_on}
											<span title={m.removed_note ?? undefined}>Odebráno {formatDate(m.removed_on)}</span>
											{#if m.state === 'odebrano' && m.current_batch}
												<Button variant="ghost" size="sm" onclick={() => undoRemoved(m.ico)}>Vrátit</Button>
											{/if}
										{:else if m.planned_status}
											{FINAL_STATUS_LABELS[m.planned_status]}{#if m.status_sent_on}<span class="text-muted">&nbsp;· odesláno {formatDate(m.status_sent_on)}</span>{/if}
										{:else}
											—
										{/if}
									</td>
									<td class="num"
										>{held ? formatDate(m.ownership_ends_on) : '—'}{#if held && m.ownership_extended_on}<span class="text-muted">&nbsp;· prodlouženo</span>{/if}</td
									>
								{/if}
							</tr>
						{:else}
							<tr><td colspan="10" class="empty text-muted">{membersLoading ? 'Načítám…' : 'V tomto pohledu nic není.'}</td></tr>
						{/each}
					</tbody>
				</table>
			</div>
			{#if members && members.total > pageSize}
				<div class="pager">
					<Pagination
						page={pageNo}
						{pageSize}
						total={members.total}
						onPage={(p) => {
							pageNo = p;
							void loadMembers();
						}}
					/>
				</div>
			{/if}
		</section>

		{#if detail.files.length}
			<h2>Soubory statusů</h2>
			<div class="panel table-wrap">
				<table class="plain">
					<thead
						><tr
							><th>Soubor č.</th><th>Vytvořen</th><th class="right">IČO</th><th class="right">Se statusem</th><th class="right">K prodloužení</th><th>Stav</th><th
							></th></tr
						></thead
					>
					<tbody>
						{#each detail.files as f (f.id)}
							<tr>
								<td class="num">{f.id}</td>
								<td>{formatDateTime(f.created_at)} <span class="text-muted">· {f.created_by_name ?? '—'}</span></td>
								<td class="right num">{formatNumber(f.total)}</td>
								<td class="right num">{formatNumber(f.status_count)}</td>
								<td class="right num">{formatNumber(f.extend_count)}</td>
								<td>{fileState(f)}</td>
								<td class="right actions">
									{#if !f.confirmed_at && !f.cancelled_at}
										<Button
											size="sm"
											onclick={() => {
												confirmFile = f;
												confirmFileOpen = true;
											}}>Potvrdit odeslání</Button
										>
										<Button size="sm" variant="secondary" onclick={() => discardFile(f)}>Zahodit</Button>
									{/if}
								</td>
							</tr>
						{/each}
					</tbody>
				</table>
			</div>
		{/if}

		{#if detail.imports.length}
			<h2>Nahrané soubory</h2>
			<div class="panel table-wrap">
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
	{/if}
</div>

<Confirm
	bind:open={operatorConfirmOpen}
	title="Ověřit operátora přes CheckMobi"
	message={checks
		? `Ověřit ${formatNumber(checks.operator_due)} mobilních čísel? Dotazy jsou placené, odhad ${cost.toLocaleString('cs-CZ', { maximumFractionDigits: 2 })} ${checks.currency}. Pevné linky se neověřují.`
		: ''}
	confirmLabel="Ano, ověřit"
	onConfirm={() => void runOperator()}
/>

<Confirm
	bind:open={sentOpen}
	title="Potvrdit odeslání robotovi"
	message="IČO z várky se přesunou do stavu „Ve várce – čeká na robota“. Složení várky pak už nejde měnit."
	confirmLabel="Ano, odesláno"
	onConfirm={markSent}
>
	<DateInput label="Den odeslání" bind:value={sentOn} />
</Confirm>

<Confirm
	bind:open={confirmFileOpen}
	title="Potvrdit odeslání souboru statusů"
	message={confirmFile
		? `Soubor č. ${confirmFile.id} jste poslali? ${formatNumber(confirmFile.status_count)} IČO se statusem se vrátí (stav „Vráceno se statusem“), u ${formatNumber(confirmFile.extend_count)} IČO se ochrana prodlouží o 30 dní. Nejde to vzít zpět.`
		: ''}
	confirmLabel="Ano, odesláno"
	onConfirm={confirmFileSent}
/>

<Confirm
	bind:open={deleteOpen}
	title="Smazat rozpracovanou várku"
	message="Várka se smaže i se seznamem IČO. IČO samotná zůstanou v databázi beze změny."
	confirmLabel="Smazat"
	onConfirm={deleteDraft}
/>

<Dialog bind:open={removedOpen} title="Odebráno z ochranného usera" busy={removedBusy}>
	<div class="form">
		<p>
			{formatNumber(selected.size)}
			{plural(selected.size, 'vybrané IČO', 'vybraná IČO', 'vybraných IČO')} označíte jako odebrané (podle e-mailu od operátora). Do souboru statusů už nepůjdou.
		</p>
		<DateInput label="Den odebrání" bind:value={removedOn} />
		<Field label="Poznámka" optional bind:value={removedNote} maxlength={500} />
		{#if removedError}<p class="error" role="alert">{removedError}</p>{/if}
	</div>
	{#snippet footer()}
		<Button variant="secondary" onclick={() => (removedOpen = false)} disabled={removedBusy}>Zrušit</Button>
		<Button onclick={markRemoved} loading={removedBusy} disabled={!removedOn}>Označit</Button>
	{/snippet}
</Dialog>

<Dialog bind:open={editOpen} title="Upravit várku" busy={editBusy}>
	<div class="form">
		<Field label="Název" bind:value={editName} maxlength={80} />
		<Field label="Poznámka" optional multiline rows={3} bind:value={editNote} maxlength={500} />
		{#if c?.result_on}
			<DateInput label="Den, kdy se výsledek vrátil" hint="Podle tohoto dne se přepočítá konec ochrany i termín souboru statusů." bind:value={editResultOn} />
		{/if}
		{#if editError}<p class="error" role="alert">{editError}</p>{/if}
	</div>
	{#snippet footer()}
		<Button variant="secondary" onclick={() => (editOpen = false)} disabled={editBusy}>Zrušit</Button>
		<Button onclick={saveEdit} loading={editBusy} disabled={!editName.trim() || (!!c?.result_on && !editResultOn)}>Uložit</Button>
	{/snippet}
</Dialog>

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
		align-items: flex-start;
		justify-content: space-between;
		gap: var(--space-3);
		flex-wrap: wrap;
	}
	.meta {
		margin-top: 4px;
	}
	.head-actions {
		display: flex;
		gap: var(--space-2);
	}
	.note {
		margin-top: var(--space-1);
		max-width: 70ch;
	}
	h2 {
		margin-top: var(--space-1);
	}
	/* Steps of the batch. */
	.steps {
		list-style: none;
		margin: 0;
		padding: 0;
		display: grid;
		grid-template-columns: repeat(4, minmax(0, 1fr));
		gap: var(--space-2);
	}
	.steps li {
		display: flex;
		align-items: center;
		gap: var(--space-2);
		padding: 10px 14px;
		border-bottom: 3px solid var(--line-strong);
		color: var(--text-2);
		font-weight: 600;
	}
	.steps li.done {
		color: var(--ink);
		border-bottom-color: var(--ink);
	}
	.steps li.current {
		color: var(--ink);
		border-bottom-color: var(--accent);
	}
	.step-no {
		display: inline-grid;
		place-items: center;
		width: 24px;
		height: 24px;
		border: 1.5px solid currentColor;
		border-radius: var(--radius-pill);
		font-size: var(--text-small);
	}
	.steps li.current .step-no {
		background: var(--accent);
		border-color: var(--accent);
	}
	.cards {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(280px, 1fr));
		gap: var(--space-3);
	}
	.card {
		display: grid;
		gap: var(--space-2);
		align-content: start;
	}
	.card > :global(.btn) {
		justify-self: start;
	}
	.row {
		display: flex;
		align-items: center;
		gap: var(--space-2);
		flex-wrap: wrap;
	}
	.ok {
		font-weight: 600;
	}
	.warn {
		padding: 8px 12px;
		border-radius: var(--radius);
		background: var(--accent-50);
	}
	.late {
		font-weight: 700;
		text-decoration: underline;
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
	/* Members. */
	.members {
		display: grid;
		min-width: 0;
	}
	.members-head {
		display: grid;
		gap: var(--space-2);
		padding: var(--space-3) var(--space-3) var(--space-2);
	}
	.views {
		justify-self: start;
	}
	.tools {
		display: flex;
		align-items: center;
		gap: var(--space-2);
		justify-content: space-between;
		flex-wrap: wrap;
	}
	.search {
		display: flex;
		align-items: center;
		gap: 8px;
		border: 1px solid var(--field-border);
		border-radius: var(--radius-control);
		padding: 0 14px;
		height: 40px;
		min-width: 260px;
		background: #fff;
	}
	.search input {
		border: 0;
		outline: 0;
		background: transparent;
		font: inherit;
		width: 100%;
	}
	.bulk {
		display: flex;
		align-items: center;
		gap: var(--space-2);
		flex-wrap: wrap;
		margin: 0 var(--space-3) var(--space-2);
		padding: 8px var(--space-3);
		border-radius: var(--radius-lg);
		background: var(--accent-50);
	}
	.inline-select select {
		font: inherit;
		height: 36px;
		padding: 0 10px;
		border: 1px solid var(--field-border);
		border-radius: var(--radius-sm);
		background: #fff;
		color: var(--ink);
	}
	.table-wrap {
		overflow-x: auto;
		min-width: 0;
	}
	table.plain {
		width: 100%;
		border-collapse: collapse;
	}
	table.plain th,
	table.plain td {
		padding: 10px 14px;
		text-align: left;
		border-bottom: 1px solid var(--line);
		vertical-align: middle;
	}
	table.plain thead th {
		font-size: var(--text-small);
		color: var(--text-2);
		font-weight: 600;
		white-space: nowrap;
	}
	table.plain tbody tr:last-child td {
		border-bottom: 0;
	}
	.members-table tr.selected td {
		background: var(--row-selected);
	}
	.check {
		width: 40px;
	}
	.name {
		font-weight: 500;
	}
	.tag {
		margin-left: 6px;
	}
	.warn-tag {
		background: var(--accent);
		color: var(--ink);
	}
	.small {
		font-size: var(--text-small);
	}
	.empty {
		text-align: center !important;
		padding: var(--space-4) !important;
	}
	.pager {
		display: flex;
		justify-content: center;
		padding: var(--space-3);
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
	.form {
		display: grid;
		gap: var(--space-3);
	}
	.form .error {
		font-weight: 600;
	}
	@media (max-width: 820px) {
		.steps {
			grid-template-columns: repeat(2, minmax(0, 1fr));
		}
	}
</style>
