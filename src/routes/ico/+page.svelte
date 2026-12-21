<script lang="ts">
	import { untrack } from 'svelte';
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import Download from '@lucide/svelte/icons/download';
	import Layers from '@lucide/svelte/icons/layers';
	import Search from '@lucide/svelte/icons/search';
	import SlidersHorizontal from '@lucide/svelte/icons/sliders-horizontal';
	import { call } from '$lib/api';
	import { buildWorkbook, saveBlob } from '$lib/excel/write';
	import type { SheetColumn } from '$lib/excel/write';
	import {
		CHANNEL_LABELS,
		CURRENT_STATES,
		HOLDER_LABELS,
		MANUAL_STATES,
		holderDetail,
		OPERATORS,
		OPERATOR_LABELS,
		STATES,
		STATE_LABELS,
		SUBJECT_TYPES,
		SUBJECT_TYPE_LABELS
	} from '$lib/states';
	import type { Channel, HolderType, Operator, SubjectType } from '$lib/states';
	import { REGIONS } from '$lib/regions';
	import { normalizeIco } from '$lib/ico';
	import { formatDate, formatNumber, formatPhone } from '$lib/format';
	import Button from '$lib/components/Button.svelte';
	import Field from '$lib/components/Field.svelte';
	import Select from '$lib/components/Select.svelte';
	import Table from '$lib/components/Table.svelte';
	import type { Column, Sort } from '$lib/components/Table.svelte';
	import StateDot from '$lib/components/StateDot.svelte';
	import Confirm from '$lib/components/Confirm.svelte';
	import Dialog from '$lib/components/Dialog.svelte';
	import Age from '$lib/components/Age.svelte';
	import EmptyState from '$lib/components/EmptyState.svelte';
	import { toast } from '$lib/components/toasts.svelte';
	import MultiSelect from './MultiSelect.svelte';
	import DateInput from './DateInput.svelte';
	import IcoDetail from './IcoDetail.svelte';
	import { MORE_FILTER_KEYS, NONE, countActive, emptyState, parseQuery, toApiArgs, toQuery } from './filters';
	import type { ListState } from './filters';

	interface Row {
		raynet_status?: string | null;
		raynet_status_on?: string | null;
		raynet_excluded?: boolean;
		ico: string;
		name: string | null;
		subject_type: string | null;
		state: string;
		holder_type: string;
		holder_login: string | null;
		region_name: string | null;
		district_name: string | null;
		sales_rep_name: string | null;
		cohort_code: string | null;
		channel: string | null;
		ownership_ends_on: string | null;
		return_on: string | null;
		quarantine_until: string | null;
		never_return: boolean;
		rounds_count: number;
		primary_phone: string | null;
		phones: string[];
		operators: string[];
		phone_count: number;
		state_verified_at: string | null;
		ico_verified_at: string | null;
		phone_added_at: string | null;
		phone_verified_at: string | null;
	}
	interface ListResult {
		rows: Row[];
		total: number;
		page: number;
		pageSize: number;
	}
	interface Options {
		reps: { id: number; name: string; siebel_login: string | null; active: boolean }[];
		cohorts: { id: number; code: string }[];
		holderLogins: { holder_type: string; holder_login: string; count: number }[];
		maxPageSize: number;
	}

	/** URL parameter naming the IČO whose detail is open next to the list. */
	const DETAIL_PARAM = 'detail';
	/** Narrower than this the detail does not fit beside the list and opens as a page. */
	const SPLIT_MIN_WIDTH = 1180;
	const COLUMNS_STORAGE_KEY = 'ico-list-columns-v4';

	let form = $state<ListState>(parseQuery(page.url.searchParams));
	let result = $state<ListResult | null>(null);
	let loading = $state(true);
	let error = $state<string | null>(null);
	let options = $state<Options | null>(null);
	let showMore = $state(countActive(parseQuery(page.url.searchParams), MORE_FILTER_KEYS) > 0);
	let exportOpen = $state(false);
	// New batch from the current filter.
	let batchOpen = $state(false);
	let batchName = $state('');
	let batchNote = $state('');
	let batchBusy = $state(false);
	let batchError = $state<string | null>(null);
	let naceText = $state('');

	// ---------- selection and bulk actions ----------
	/** Most rows that may be ticked one by one (the server refuses more). */
	const MAX_TICKED = 5000;
	let ticked = $state<string[]>([]);
	/** Everything that matches the filter is selected, not only the ticked rows. */
	let allMatching = $state(false);
	/** The export and the new batch take the selection (true) or the whole filter (false). */
	let useSelection = $state(false);
	let bulkProgress = $state<string | null>(null);
	let bulkRunning = $state(false);
	let stopBulk = false;
	let stateOpen = $state(false);
	let bulkState = $state('');
	let bulkNote = $state('');
	let aresOpen = $state(false);
	let operatorOpen = $state(false);
	let operatorScope = $state<'primary' | 'all'>('primary');
	type OperatorCount = { due: number; pricePerLookup: number; currency: string; maxAgeDays: number };
	let operatorCounts = $state<Record<'primary' | 'all', OperatorCount> | null>(null);
	let operatorError = $state<string | null>(null);

	const hasSelection = $derived(allMatching || ticked.length > 0);
	const selectedCount = $derived(allMatching ? (result?.total ?? 0) : ticked.length);
	const pageIcos = $derived((result?.rows ?? []).map((r) => r.ico));
	const allOnPage = $derived(pageIcos.length > 0 && (allMatching || pageIcos.every((ico) => ticked.includes(ico))));
	const manualStateOptions = MANUAL_STATES.map((value) => ({ value, label: STATE_LABELS[value] }));

	function clearSelection() {
		ticked = [];
		allMatching = false;
	}

	function toggleRow(ico: string) {
		if (allMatching) {
			// Unticking one row of "everything": the selection becomes the rows of this page without it.
			allMatching = false;
			ticked = pageIcos.filter((i) => i !== ico);
			return;
		}
		if (ticked.includes(ico)) ticked = ticked.filter((i) => i !== ico);
		else if (ticked.length >= MAX_TICKED) toast.error(`Zaškrtnout jde nejvýše ${formatNumber(MAX_TICKED)} IČO. Použijte „Vybrat vše podle filtru“.`);
		else ticked = [...ticked, ico];
	}

	function togglePage() {
		if (allOnPage) {
			allMatching = false;
			ticked = ticked.filter((i) => !pageIcos.includes(i));
		} else {
			ticked = [...new Set([...ticked, ...pageIcos])].slice(0, MAX_TICKED);
		}
	}

	/** What a bulk action works on: the ticked IČO, or the whole filter. */
	function selectionArgs() {
		return allMatching ? toApiArgs(form) : { search: '', filter: { icos: [...ticked] } };
	}
	/** What the export and the new batch work on. */
	function targetArgs() {
		return useSelection && hasSelection ? selectionArgs() : toApiArgs(form);
	}
	const targetCount = $derived(useSelection && hasSelection ? selectedCount : (result?.total ?? 0));
	const targetText = $derived.by(() =>
		useSelection && hasSelection ? (allMatching ? 'podle aktuálního filtru' : 'vybraných v seznamu') : activeCount ? 'podle aktuálního filtru' : '(celá databáze)'
	);

	async function runBulk(label: string, step: () => Promise<{ remaining: number; stop?: boolean }>, done: () => string) {
		bulkRunning = true;
		stopBulk = false;
		bulkProgress = `${label}…`;
		try {
			for (;;) {
				const r = await step();
				bulkProgress = `${label}: zbývá ${formatNumber(r.remaining)}. Nechte stránku otevřenou.`;
				if (!r.remaining || r.stop || stopBulk) break;
			}
			toast.success(done());
		} catch (e) {
			toast.error(`${e instanceof Error ? e.message : 'Akce se přerušila.'} ${done()}`);
		} finally {
			bulkRunning = false;
			bulkProgress = null;
			await load(form);
		}
	}

	async function runBulkState() {
		const args = selectionArgs();
		const toState = bulkState;
		const note = bulkNote.trim();
		stateOpen = false;
		let changed = 0;
		let after = '';
		await runBulk(
			'Měním stav',
			async () => {
				const r = await call<{ changed: number; last: string; remaining: number }>('bulk.setState', { ...args, toState, note, after });
				changed += r.changed;
				after = r.last;
				return r;
			},
			() => `Stav „${STATE_LABELS[toState as keyof typeof STATE_LABELS]}“ nastaven u ${formatNumber(changed)} IČO.`
		);
	}

	async function runBulkAres() {
		const args = selectionArgs();
		let checked = 0;
		let inactive = 0;
		let after = '';
		await runBulk(
			'Ověřuji v ARES',
			async () => {
				const r = await call<{ checked: number; inactive: number; last: string; remaining: number }>('bulk.aresNext', { ...args, after });
				checked += r.checked;
				inactive += r.inactive;
				after = r.last;
				return r;
			},
			() => `ARES: ověřeno ${formatNumber(checked)} IČO, z toho neaktivních ${formatNumber(inactive)}.`
		);
	}

	async function openOperator() {
		operatorCounts = null;
		operatorError = null;
		operatorScope = 'primary';
		operatorOpen = true;
		try {
			const args = selectionArgs();
			const [primary, all] = await Promise.all([
				call<OperatorCount>('bulk.operatorCount', { ...args, scope: 'primary' }),
				call<OperatorCount>('bulk.operatorCount', { ...args, scope: 'all' })
			]);
			operatorCounts = { primary, all };
		} catch (e) {
			operatorError = e instanceof Error ? e.message : 'Počet čísel se nepodařilo zjistit.';
		}
	}

	const price = (c: OperatorCount) =>
		c.pricePerLookup ? `, odhad ${(c.due * c.pricePerLookup).toLocaleString('cs-CZ', { maximumFractionDigits: 2 })} ${c.currency}` : '';

	async function runBulkOperator() {
		const args = selectionArgs();
		const scope = operatorScope;
		operatorOpen = false;
		let checked = 0;
		let vodafone = 0;
		let failed = 0;
		let afterId = 0;
		let stoppedWith: string | null = null;
		await runBulk(
			'Ověřuji operátora',
			async () => {
				const r = await call<{ checked: number; vodafone: number; failed: number; lastId: number; remaining: number; stopped: boolean; error: string | null }>(
					'bulk.operatorNext',
					{ ...args, scope, afterId }
				);
				checked += r.checked;
				vodafone += r.vodafone;
				failed += r.failed;
				afterId = r.lastId;
				if (r.stopped) stoppedWith = r.error ?? 'CheckMobi odmítl další dotazy';
				return { remaining: r.remaining, stop: r.stopped };
			},
			() =>
				`Operátor ověřen u ${formatNumber(checked)} čísel, Vodafone ${formatNumber(vodafone)}${failed ? `, nepovedlo se ${formatNumber(failed)}` : ''}${stoppedWith ? `. Zastaveno: ${stoppedWith}` : ''}.`
		);
	}

	let controller: AbortController | null = null;
	let lastNavigated: string | null = null;
	let lastLoaded: string | null = null;
	let lastFilterKey: string | null = null;
	let searchTimer: ReturnType<typeof setTimeout> | undefined;

	const activeCount = $derived(countActive(form));
	const moreCount = $derived(countActive(form, MORE_FILTER_KEYS));
	const sort = $derived<Sort>({ key: form.sortKey, dir: form.sortDir });
	const pageSizes = $derived([25, 50, 100, 200].filter((n) => n <= (options?.maxPageSize ?? 200)));
	const detailIco = $derived(normalizeIco(page.url.searchParams.get(DETAIL_PARAM) ?? '') ?? '');

	// The states of the simple model; the earlier ones only when the database still has them.
	const stateOptions = [
		...CURRENT_STATES.map((value) => ({ value, label: STATE_LABELS[value] })),
		...STATES.filter((s) => !(CURRENT_STATES as readonly string[]).includes(s)).map((value) => ({ value, label: STATE_LABELS[value] }))
	];
	const subjectOptions = [
		...SUBJECT_TYPES.map((value) => ({ value, label: `${value} · ${SUBJECT_TYPE_LABELS[value]}` })),
		{ value: NONE, label: 'Neurčeno' }
	];
	const regionOptions = [...REGIONS.map((r) => ({ value: r.code, label: r.name })), { value: NONE, label: 'Bez kraje' }];
	const operatorOptions = [
		...OPERATORS.map((value) => ({ value, label: OPERATOR_LABELS[value] })),
		{ value: NONE, label: 'Neověřeno' }
	];
	const districtOptions = $derived(
		REGIONS.filter((r) => !form.regionCode.filter((c) => c !== NONE).length || form.regionCode.includes(r.code))
			.flatMap((r) => r.districts.map((d) => ({ value: d.code, label: d.name })))
			.sort((a, b) => a.label.localeCompare(b.label, 'cs'))
	);
	const cohortOptions = $derived([
		...(options?.cohorts ?? []).map((c) => ({ value: String(c.id), label: c.code })),
		{ value: NONE, label: 'Nikdy ve várce' }
	]);

	// IČO and name are always shown and stay in view. The other columns can be switched on and
	// off; the default set fits a laptop screen, everything else is in the detail and the export.
	const TICK_COLUMN: Column<Row> = { key: '_tick', label: 'Výběr', width: '52px', pin: true, customHead: true };
	const FIXED_COLUMNS: Column<Row>[] = [
		{ key: 'ico', label: 'IČO', sortable: true, width: '108px', pin: true },
		{ key: 'name', label: 'Název', sortable: true, pin: true, grow: true }
	];
	const OPTIONAL_COLUMNS: (Column<Row> & { on: boolean })[] = [
		{ key: 'state', label: 'Stav', sortable: true, on: true },
		{ key: 'primary_phone', label: 'Telefon', on: true },
		{ key: 'phone_2', label: 'Telefon 2', on: true },
		{ key: 'phone_3', label: 'Telefon 3', on: true },
		{ key: 'operators', label: 'Operátor', on: true },
		{ key: 'raynet_status', label: 'Status v Raynetu', on: true },
		{ key: 'cohort_code', label: 'Poslední várka', on: true },
		{ key: 'ownership_ends_on', label: 'Konec ochrany', sortable: true, on: true },
		{ key: 'region_name', label: 'Kraj', sortable: true, on: true },
		{ key: 'district_name', label: 'Okres', sortable: true, on: false },
		{ key: 'holder_type', label: 'Držitel', sortable: true, on: false },
		{ key: 'sales_rep_name', label: 'Přiřazený OZ', on: false },
		{ key: 'return_on', label: 'Návrat', sortable: true, on: false },
		{ key: 'quarantine_until', label: 'Karanténa do', sortable: true, on: false },
		{ key: 'channel', label: 'Kanál', sortable: true, on: false },
		{ key: 'rounds_count', label: 'Kol', sortable: true, align: 'right', on: false }
	];
	const columnOptions = OPTIONAL_COLUMNS.map((c) => ({ value: c.key, label: c.label }));
	let shownColumns = $state<string[]>(OPTIONAL_COLUMNS.filter((c) => c.on).map((c) => c.key));
	// With the detail open the list keeps only what identifies the row.
	const columns = $derived<Column<Row>[]>([
		...(detailIco ? [] : [TICK_COLUMN]),
		...FIXED_COLUMNS,
		...OPTIONAL_COLUMNS.filter((c) => (detailIco ? c.key === 'state' : shownColumns.includes(c.key)))
	]);

	$effect(() => {
		// The choice of columns is a preference of this browser, not part of the link.
		try {
			const stored = JSON.parse(localStorage.getItem(COLUMNS_STORAGE_KEY) ?? 'null');
			if (Array.isArray(stored)) shownColumns = OPTIONAL_COLUMNS.map((c) => c.key).filter((key) => stored.includes(key));
		} catch {
			// storage unavailable or damaged: the default columns stay
		}
	});

	function saveColumns() {
		try {
			localStorage.setItem(COLUMNS_STORAGE_KEY, JSON.stringify(shownColumns));
		} catch {
			// storage unavailable: the choice lasts until the page is left
		}
	}

	// The URL drives the list: every change of the filter part of the query string reloads the rows.
	$effect(() => {
		const fromUrl = parseQuery(page.url.searchParams);
		const query = toQuery(fromUrl);
		untrack(() => {
			// Do not overwrite what the user is typing with the state we navigated to ourselves.
			if (query !== lastNavigated) {
				form = fromUrl;
				naceText = fromUrl.nace.join(', ');
				if (countActive(fromUrl, MORE_FILTER_KEYS) > 0) showMore = true;
			}
			lastNavigated = query;
			// Opening or closing the detail changes the URL too, but not the list.
			if (query !== lastLoaded) {
				lastLoaded = query;
				// Another filter is another selection; paging and sorting keep it.
				const filterKey = JSON.stringify([toApiArgs(fromUrl).search, toApiArgs(fromUrl).filter]);
				if (filterKey !== lastFilterKey) {
					if (lastFilterKey !== null) clearSelection();
					lastFilterKey = filterKey;
				}
				load(fromUrl);
			}
			try {
				sessionStorage.setItem('ico-list-url', query ? `/ico?${query}` : '/ico');
			} catch {
				// storage unavailable: the detail page links to the plain list
			}
		});
	});

	$effect(() => {
		call<Options>('companies.filterOptions')
			.then((o) => (options = o))
			.catch((e) => toast.error(e instanceof Error ? e.message : 'Hodnoty filtrů se nepodařilo načíst.'));
		return () => {
			controller?.abort();
			clearTimeout(searchTimer);
		};
	});

	async function load(state: ListState) {
		controller?.abort();
		const current = (controller = new AbortController());
		loading = true;
		try {
			const data = await call<ListResult>('companies.list', toApiArgs(state), { signal: current.signal });
			if (current.signal.aborted) return;
			result = data;
			error = null;
		} catch (e) {
			if (current.signal.aborted || (e as Error)?.name === 'AbortError') return;
			error = e instanceof Error ? e.message : 'Seznam se nepodařilo načíst.';
		} finally {
			if (controller === current) loading = false;
		}
	}

	/** Address of the list for a filter query, keeping (or changing) the open detail. */
	function listUrl(query: string, detail: string = detailIco): string {
		const params = new URLSearchParams(query);
		if (detail) params.set(DETAIL_PARAM, detail);
		const text = params.toString().replace(/%2C/g, ',');
		return text ? `/ico?${text}` : '/ico';
	}

	/** Writes the form to the URL; the effect above then loads the data. */
	function apply({ keepPage = false, replace = false } = {}) {
		clearTimeout(searchTimer);
		if (!keepPage) form.page = 1;
		const query = toQuery(form);
		lastNavigated = query;
		goto(listUrl(query), { replaceState: replace, keepFocus: true, noScroll: true });
	}

	function onSearchInput() {
		clearTimeout(searchTimer);
		searchTimer = setTimeout(() => apply({ replace: true }), 300);
	}

	function reset() {
		const fresh = emptyState();
		fresh.pageSize = form.pageSize;
		fresh.sortKey = form.sortKey;
		fresh.sortDir = form.sortDir;
		form = fresh;
		apply();
	}

	function onNaceChange() {
		form.nace = [...new Set(naceText.split(/[\s,;]+/).map((v) => v.trim().toUpperCase()).filter((v) => /^[0-9A-Z]{1,6}$/.test(v)))];
		naceText = form.nace.join(', ');
		apply();
	}

	function openBatch() {
		const d = new Date();
		batchName = `Várka ${d.getDate()}. ${d.getMonth() + 1}. ${d.getFullYear()}`;
		batchNote = '';
		batchError = null;
		batchOpen = true;
	}

	async function createBatch() {
		batchBusy = true;
		batchError = null;
		try {
			const { search, filter } = targetArgs();
			const res = await call<{ id: number; added: number; skipped: number }>('cohorts.createFromFilter', {
				name: batchName,
				note: batchNote,
				search,
				filter
			});
			batchOpen = false;
			toast.success(
				`Várka je sestavená: ${formatNumber(res.added)} IČO${res.skipped ? `, ${formatNumber(res.skipped)} vynecháno (jsou ve várce, na ochraně nebo neaktivní)` : ''}.`
			);
			goto(`/davky/${res.id}`);
		} catch (e) {
			batchError = e instanceof Error ? e.message : 'Várku se nepodařilo založit.';
		} finally {
			batchBusy = false;
		}
	}

	function onRegionChange() {
		// Keep only districts that belong to the chosen regions.
		const allowed = new Set(districtOptions.map((d) => d.value));
		form.districtCode = form.districtCode.filter((code) => allowed.has(code));
		apply();
	}

	async function runExport() {
		// Step 1 writes the audit row; the rows are handed out only for that logged export.
		const args = targetArgs();
		const start = await call<{ exportId: number; filename: string; sheetName: string; columns: SheetColumn[] }>('companies.exportStart', args);
		const rows: Record<string, unknown>[] = [];
		let after = '';
		for (;;) {
			const part = await call<{ rows: Record<string, unknown>[]; last: string; done: boolean }>('companies.exportRows', {
				...args,
				exportId: start.exportId,
				after
			});
			rows.push(...part.rows);
			after = part.last;
			if (part.done) break;
		}
		saveBlob(await buildWorkbook([{ name: start.sheetName, columns: start.columns, rows }]), start.filename);
		toast.success(`Export je stažený: ${start.filename}`);
	}

	/** Opens the detail next to the list; on a narrow window, where it would not fit, as a page. */
	function openDetail(ico: string) {
		if (window.innerWidth < SPLIT_MIN_WIDTH) {
			goto(`/ico/${ico}`);
			return;
		}
		// Replace while a detail is open, so "back" leaves the detail instead of walking through every row.
		goto(listUrl(toQuery(parseQuery(page.url.searchParams)), ico), { keepFocus: true, noScroll: true, replaceState: !!detailIco });
	}

	function closeDetail() {
		goto(listUrl(toQuery(parseQuery(page.url.searchParams)), ''), { keepFocus: true, noScroll: true });
	}

	function operatorsText(row: Row): string {
		if (!row.phone_count) return '—';
		const labels = row.operators.map((op) => OPERATOR_LABELS[op as Operator] ?? 'Neověřeno');
		return [...new Set(labels)].join(', ');
	}
</script>

<svelte:head><title>Seznam IČO · Lead management A4M</title></svelte:head>

<svelte:window
	onkeydown={(e) => {
		// Esc closes the detail, unless a dialog or an open list of choices handles the key itself.
		if (e.key === 'Escape' && detailIco && !e.defaultPrevented && !document.querySelector('dialog[open]')) closeDetail();
	}}
/>

<div class="list-page" class:split={!!detailIco}>
	<div class="page-head head">
		<div class="title">
			<div class="title-row">
				<h1>Seznam <strong>IČO</strong></h1>
				<p class="count" aria-live="polite">
					{#if result}
						<strong class="num">{formatNumber(result.total)}</strong> IČO {activeCount ? 'odpovídá filtru' : 'celkem'}{#if activeCount}<span>&nbsp;· aktivní filtry: {activeCount}</span>{/if}
					{:else if !error}
						<span>Načítám…</span>
					{/if}
				</p>
			</div>
		</div>
		<div class="actions">
			{#if !detailIco}
				<MultiSelect
					variant="chip"
					label="Zobrazené sloupce"
					hideLabel
					alignRight
					text={`Sloupce (${shownColumns.length + FIXED_COLUMNS.length})`}
					options={columnOptions}
					bind:value={shownColumns}
					onchange={saveColumns}
				/>
			{/if}
			<Button
				variant="secondary"
				onclick={() => {
					useSelection = false;
					exportOpen = true;
				}}
				disabled={!result || result.total === 0}
			>
				<Download size={18} /> Export do Excelu
			</Button>
			<Button
				onclick={() => {
					useSelection = false;
					openBatch();
				}}
				disabled={!result || result.total === 0}
			>
				<Layers size={18} /> Vytvořit várku z filtru
			</Button>
		</div>
	</div>

	<form
		class="filters"
		onsubmit={(e) => {
			e.preventDefault();
			apply();
		}}
	>
		<div class="toolbar">
			<label class="search">
				<Search size={18} />
				<span class="visually-hidden">Hledat</span>
				<input
					type="search"
					placeholder="IČO, název nebo telefon"
					autocomplete="off"
					bind:value={form.q}
					oninput={onSearchInput}
				/>
			</label>
			<MultiSelect variant="chip" label="Stav" options={stateOptions} bind:value={form.state} onchange={() => apply()} />
			<MultiSelect variant="chip" label="Typ subjektu" options={subjectOptions} bind:value={form.subjectType} onchange={() => apply()} />
			<MultiSelect variant="chip" label="Kraj" options={regionOptions} bind:value={form.regionCode} onchange={onRegionChange} />
			<MultiSelect variant="chip" label="Operátor" options={operatorOptions} bind:value={form.operator} onchange={() => apply()} />
			<Button variant="secondary" aria-expanded={showMore} aria-controls="more-filters" onclick={() => (showMore = !showMore)}>
				<SlidersHorizontal size={18} />
				{showMore ? 'Méně filtrů' : 'Další filtry'}{#if moreCount}<span class="badge">{moreCount}</span>{/if}
			</Button>
			<Button variant="ghost" onclick={reset} disabled={activeCount === 0}>Zrušit filtry</Button>
		</div>

		{#if showMore}
			<div class="more glass" id="more-filters">
				<MultiSelect label="Okres" options={districtOptions} searchable bind:value={form.districtCode} onchange={() => apply()} />
				<MultiSelect label="Várka" options={cohortOptions} searchable bind:value={form.cohortId} onchange={() => apply()} />
				<MultiSelect
					label="Výsledek robota"
					options={[
						{ value: 'owned', label: 'ANO (na ochranném userovi)' },
						{ value: 'other_owner', label: 'NE (jiný partner)' },
						{ value: 'missing_in_siebel', label: 'Doplnit do Siebelu' },
						{ value: NONE, label: 'Bez odpovědi' }
					]}
					bind:value={form.robotOutcome}
					onchange={() => apply()}
				/>
				<Select
					label="Poslední várka"
					placeholder="Kdykoli"
					options={[
						{ value: 'never', label: 'Nikdy neposláno robotovi' },
						{ value: 'older', label: 'Neposláno posledních N dní' }
					]}
					bind:value={form.lastBatch}
					onchange={() => apply()}
				/>
				{#if form.lastBatch === 'older'}
					<Field label="Počet dní" type="number" min="1" max="3650" placeholder="90" bind:value={form.lastBatchDays} onchange={() => apply()} />
				{/if}
				<div class="range" role="group" aria-label="Rok založení">
					<span class="range-label">Rok založení (ARES)</span>
					<Field label="Rok založení: od" hideLabel placeholder="od" type="number" min="1800" max="2200" bind:value={form.foundedFrom} onchange={() => apply()} />
					<Field label="Rok založení: do" hideLabel placeholder="do" type="number" min="1800" max="2200" bind:value={form.foundedTo} onchange={() => apply()} />
				</div>
				<Field
					label="Obor (CZ-NACE)"
					placeholder="např. 47, 6201"
					hint="Začátky kódů oddělené čárkou"
					bind:value={naceText}
					onchange={onNaceChange}
				/>
				<Select
					label="Platnost IČO"
					placeholder="Vše"
					options={[
						{ value: 'yes', label: 'Aktivní v ARES' },
						{ value: 'no', label: 'Neaktivní v ARES' },
						{ value: 'unknown', label: 'Neověřeno' }
					]}
					bind:value={form.icoValid}
					onchange={() => apply()}
				/>
				<Select
					label="Kontakt"
					placeholder="Vše"
					options={[
						{ value: 'yes', label: 'S telefonem' },
						{ value: 'no', label: 'Bez telefonu' }
					]}
					bind:value={form.hasPhone}
					onchange={() => apply()}
				/>
				<Select
					label="Raynet"
					placeholder="Vše"
					options={[
						{ value: 'not_excluded', label: 'Nevyřazené podle Raynetu' },
						{ value: 'excluded', label: 'Vyřazené podle Raynetu' },
						{ value: 'not_contacted', label: 'Ještě jsme nejednali' },
						{ value: 'contacted', label: 'Už jsme jednali' },
						{ value: 'not_in', label: 'Není v Raynetu' },
						{ value: 'in', label: 'Je v Raynetu' }
					]}
					bind:value={form.raynet}
					onchange={() => apply()}
				/>
				<div class="range" role="group" aria-label="IČO ověřeno v ARES">
					<span class="range-label">IČO ověřeno (ARES)</span>
					<DateInput label="IČO ověřeno: od" hideLabel placeholder="od" bind:value={form.icoVerifiedFrom} onchange={() => apply()} />
					<DateInput label="IČO ověřeno: do" hideLabel placeholder="do" bind:value={form.icoVerifiedTo} onchange={() => apply()} />
				</div>
				<div class="range" role="group" aria-label="Telefon ověřen">
					<span class="range-label">Operátor ověřen</span>
					<DateInput label="Operátor ověřen: od" hideLabel placeholder="od" bind:value={form.operatorVerifiedFrom} onchange={() => apply()} />
					<DateInput label="Operátor ověřen: do" hideLabel placeholder="do" bind:value={form.operatorVerifiedTo} onchange={() => apply()} />
				</div>
				<div class="range" role="group" aria-label="Konec ochrany">
					<span class="range-label">Konec ochrany</span>
					<DateInput label="Konec ochrany: od" hideLabel placeholder="od" bind:value={form.ownershipEndsFrom} onchange={() => apply()} />
					<DateInput label="Konec ochrany: do" hideLabel placeholder="do" bind:value={form.ownershipEndsTo} onchange={() => apply()} />
				</div>
				<p class="format-hint text-muted">Data se zadávají ve tvaru DD. MM. RRRR.</p>
			</div>
		{/if}
	</form>

	{#if (hasSelection || bulkRunning) && !detailIco}
		<div class="bulk glass" role="region" aria-label="Hromadné akce">
			{#if bulkRunning}
				<p class="bulk-count" aria-live="polite">{bulkProgress}</p>
				<Button variant="secondary" onclick={() => (stopBulk = true)}>Zastavit po tomto kroku</Button>
			{:else}
				<p class="bulk-count">
					Vybráno <strong class="num">{formatNumber(selectedCount)}</strong> IČO{#if allMatching}&nbsp;(vše podle filtru){/if}
				</p>
				{#if !allMatching && result && result.total > ticked.length}
					<Button variant="ghost" onclick={() => (allMatching = true)}>Vybrat všech {formatNumber(result.total)}</Button>
				{/if}
				<span class="bulk-gap"></span>
				<Button
					variant="secondary"
					onclick={() => {
						bulkState = '';
						bulkNote = '';
						stateOpen = true;
					}}>Změnit stav</Button
				>
				<Button variant="secondary" onclick={() => (aresOpen = true)}>Ověřit v ARES</Button>
				<Button variant="secondary" onclick={openOperator}>Ověřit operátora</Button>
				<Button
					variant="secondary"
					onclick={() => {
						useSelection = true;
						openBatch();
					}}>Do várky</Button
				>
				<Button
					variant="secondary"
					onclick={() => {
						useSelection = true;
						exportOpen = true;
					}}>Export</Button
				>
				<Button variant="ghost" onclick={clearSelection}>Zrušit výběr</Button>
			{/if}
		</div>
	{/if}

	<div class="work">
		<div class="table-cell">
			{#if error}
				<div class="plate">
					<EmptyState title="Seznam se nepodařilo načíst" text={error}>
						<Button variant="secondary" onclick={() => load(form)}>Zkusit znovu</Button>
					</EmptyState>
				</div>
			{:else}
				<Table
					{columns}
					rows={result?.rows ?? []}
					rowKey="ico"
					fill
					floatingPagination
					activeKey={detailIco || null}
					{sort}
					onSort={(next) => {
						form.sortKey = next.key;
						form.sortDir = next.dir;
						apply();
					}}
					{loading}
					onRowClick={(row) => openDetail(row.ico)}
					page={result?.page ?? form.page}
					pageSize={result?.pageSize ?? form.pageSize}
					total={result?.total ?? 0}
					onPage={(next) => {
						form.page = next;
						apply({ keepPage: true });
					}}
					{pageSizes}
					onPageSize={(size) => {
						form.pageSize = size;
						apply();
					}}
					caption="Seznam IČO"
					emptyTitle={activeCount ? 'Filtru neodpovídá žádné IČO' : 'Databáze je prázdná'}
					emptyText={activeCount
						? 'Zkuste filtr uvolnit nebo zrušit.'
						: 'Nahrajte kmenový Excel na stránce Import.'}
				>
					{#snippet head()}
						<input type="checkbox" class="tick" aria-label="Vybrat celou stránku" checked={allOnPage} onchange={togglePage} disabled={bulkRunning} />
					{/snippet}
					{#snippet cell({ row, column, value })}
						{@const current = row.ico === detailIco}
						{#if column.key === '_tick'}
							<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
							<span class="tick-cell" onclick={(e) => e.stopPropagation()}>
								<input
									type="checkbox"
									class="tick"
									aria-label="Vybrat IČO {row.ico}"
									checked={allMatching || ticked.includes(row.ico)}
									onchange={() => toggleRow(row.ico)}
									disabled={bulkRunning}
								/>
							</span>
						{:else if column.key === 'ico'}
							<a
								class="ico num"
								class:current
								href="/ico/{row.ico}"
								onclick={(e) => {
									// A plain click opens the detail next to the list; with a modifier key the link opens the page.
									e.stopPropagation();
									if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
									e.preventDefault();
									openDetail(row.ico);
								}}>{row.ico}</a
							><Age label="IČO ověřeno v ARES" date={row.ico_verified_at} />
						{:else if column.key === 'name'}
							<span class="name" title={row.name ?? undefined}>
								<span class="name-text" class:current>{row.name ?? 'Bez názvu'}</span>
								{#if row.subject_type}
									<span class="tag" title={SUBJECT_TYPE_LABELS[row.subject_type as SubjectType] ?? undefined}>{row.subject_type}</span>
								{/if}
							</span>
						{:else if column.key === 'state'}
							<StateDot state={row.state} /><Age label="Stav ověřen" date={row.state_verified_at} />
						{:else if column.key === 'holder_type'}
							{HOLDER_LABELS[row.holder_type as HolderType] ?? row.holder_type}{#if holderDetail(row.holder_type, row.holder_login)}<span class="text-muted">&nbsp;· {holderDetail(row.holder_type, row.holder_login)}</span>{/if}
						{:else if column.key === 'channel'}
							{#if value}{CHANNEL_LABELS[value as Channel] ?? value}{:else}<span class="none">—</span>{/if}
						{:else if column.key === 'ownership_ends_on' || column.key === 'return_on'}
							{@const text = formatDate(value)}
							<span class="num" class:none={text === '—'}>{text}</span>
						{:else if column.key === 'quarantine_until'}
							{@const text = formatDate(value)}
							{#if row.never_return}<span class="tag">Trvale</span>{:else}<span class="num" class:none={text === '—'}>{text}</span>{/if}
						{:else if column.key === 'primary_phone'}
							{@const text = formatPhone(value)}
							<span class="num" class:none={text === '—'}>{text}</span>{#if row.phone_count > 3}<span class="text-muted">&nbsp;+{row.phone_count - 3}</span>{/if}{#if row.phone_count > 0}{#if row.phone_verified_at}<Age label="Telefon ověřen (operátor)" date={row.phone_verified_at} />{:else}<Age label="Telefon přidán" date={row.phone_added_at} />{/if}{/if}
						{:else if column.key === 'phone_2' || column.key === 'phone_3'}
							{@const text = formatPhone(row.phones?.[column.key === 'phone_2' ? 1 : 2] ?? null)}
							<span class="num" class:none={text === '—'}>{text}</span>
						{:else if column.key === 'raynet_status'}
							{#if row.raynet_status}
								<span class:raynet-out={row.raynet_excluded} title={row.raynet_excluded ? 'Vyřazeno podle Raynetu' : undefined}>{row.raynet_status}</span>{#if row.raynet_status_on}<span class="none">&nbsp;· {formatDate(row.raynet_status_on)}</span>{/if}
							{:else}<span class="none">—</span>{/if}
						{:else if column.key === 'operators'}
							{@const text = operatorsText(row)}
							<span class:none={text === '—'}>{text}</span>
						{:else if column.key === 'rounds_count'}
							{formatNumber(value)}
						{:else if value === null || value === undefined || value === ''}
							<span class="none">—</span>
						{:else}
							{value}
						{/if}
					{/snippet}
				</Table>
			{/if}
		</div>

		{#if detailIco}
			<aside class="glass inspector" aria-label="Detail IČO {detailIco}">
				{#key detailIco}
					<IcoDetail ico={detailIco} embedded onchanged={() => load(form)} onclose={closeDetail} />
				{/key}
			</aside>
		{/if}
	</div>
</div>

<Confirm
	bind:open={exportOpen}
	title="Export do Excelu"
	message={`Exportovat ${formatNumber(targetCount)} IČO ${targetText === '(celá databáze)' ? '(celou databázi)' : targetText}? Soubor obsahuje telefony. Export se zapíše do auditu.`}
	confirmLabel="Exportovat"
	onConfirm={runExport}
/>

<Dialog bind:open={batchOpen} title="Vytvořit várku z výběru" busy={batchBusy}>
	<div class="batch-form">
		<p>
			Do várky půjde <strong class="num">{formatNumber(targetCount)}</strong> IČO {targetText}.
			IČO, která už čekají na robota, jsou na ochranném userovi nebo jsou neaktivní, se vynechají.
		</p>
		<p class="text-muted">Várka se jen sestaví. Stav IČO se změní až po stažení souboru pro robota a potvrzení odeslání.</p>
		<Field label="Název várky" bind:value={batchName} maxlength={80} />
		<Field label="Poznámka" optional multiline rows={2} bind:value={batchNote} maxlength={500} />
		{#if batchError}<p class="error" role="alert">{batchError}</p>{/if}
	</div>
	{#snippet footer()}
		<Button variant="secondary" onclick={() => (batchOpen = false)} disabled={batchBusy}>Zrušit</Button>
		<Button onclick={createBatch} loading={batchBusy} disabled={!batchName.trim()}>{batchBusy ? 'Sestavuji…' : 'Sestavit várku'}</Button>
	{/snippet}
</Dialog>

<Dialog bind:open={stateOpen} title="Změnit stav vybraných IČO">
	<div class="batch-form">
		<p>Stav se změní u <strong class="num">{formatNumber(selectedCount)}</strong> IČO. IČO, která v tom stavu už jsou, zůstanou beze změny.</p>
		<Select label="Nový stav" placeholder="Vyberte…" options={manualStateOptions} bind:value={bulkState} />
		<Field label="Poznámka" optional multiline rows={2} bind:value={bulkNote} maxlength={1000} />
		<p class="text-muted">Změna se zapíše do historie každého IČO. Stavy „Ve várce“ a „Na ochranném userovi“ vznikají jen ve várce.</p>
	</div>
	{#snippet footer()}
		<Button variant="secondary" onclick={() => (stateOpen = false)}>Zrušit</Button>
		<Button onclick={runBulkState} disabled={!bulkState}>Změnit stav u {formatNumber(selectedCount)} IČO</Button>
	{/snippet}
</Dialog>

<Confirm
	bind:open={aresOpen}
	title="Ověřit v ARES"
	message={`Ověřit ${formatNumber(selectedCount)} IČO v ARES? Doplní se jen chybějící údaje, nic se nepřepíše. Neaktivní IČO přejde do stavu Neaktivní IČO. Ověření běží, dokud je stránka otevřená.`}
	confirmLabel="Ověřit"
	onConfirm={() => void runBulkAres()}
/>

<Dialog bind:open={operatorOpen} title="Ověřit operátora (CheckMobi)">
	<div class="batch-form">
		{#if operatorError}
			<p class="error" role="alert">{operatorError}</p>
		{:else if !operatorCounts}
			<p class="text-muted">Počítám čísla…</p>
		{:else}
			<p>
				Dotazy jsou placené. Ověřují se jen česká mobilní čísla bez ověření nebo s ověřením starším {operatorCounts.primary.maxAgeDays} dní, pevné
				linky ne.
			</p>
			<label class="choice">
				<input type="radio" name="operator-scope" value="primary" bind:group={operatorScope} />
				<span>
					Jen hlavní číslo každého IČO:
					<strong class="num">{formatNumber(operatorCounts.primary.due)}</strong> čísel{price(operatorCounts.primary)}
				</span>
			</label>
			<label class="choice">
				<input type="radio" name="operator-scope" value="all" bind:group={operatorScope} />
				<span>
					Všechna mobilní čísla: <strong class="num">{formatNumber(operatorCounts.all.due)}</strong> čísel{price(operatorCounts.all)}
				</span>
			</label>
		{/if}
	</div>
	{#snippet footer()}
		<Button variant="secondary" onclick={() => (operatorOpen = false)}>Zrušit</Button>
		<Button onclick={runBulkOperator} disabled={!operatorCounts || operatorCounts[operatorScope].due === 0}>
			Ověřit {formatNumber(operatorCounts?.[operatorScope].due ?? 0)} čísel
		</Button>
	{/snippet}
</Dialog>

<style>
	.bulk {
		position: relative;
		z-index: calc(var(--z-sticky) + 1);
		flex-shrink: 0;
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: var(--space-2);
		padding: var(--space-2) var(--space-2) var(--space-2) var(--space-4);
		border-radius: var(--radius-float);
	}
	.bulk-count {
		margin: 0;
	}
	.bulk-gap {
		flex: 1;
	}
	.tick {
		width: 20px;
		height: 20px;
		margin: 0;
		accent-color: var(--ink);
		cursor: pointer;
	}
	.tick-cell {
		display: flex;
		align-items: center;
		justify-content: center;
		min-height: var(--control-h);
		cursor: default;
	}
	.choice {
		display: flex;
		align-items: center;
		gap: var(--space-3);
		min-height: var(--control-h);
		cursor: pointer;
	}
	.choice input {
		width: 20px;
		height: 20px;
		accent-color: var(--ink);
	}
	.batch-form {
		display: grid;
		gap: var(--space-3);
	}
	.batch-form .error {
		color: var(--danger, #b42318);
	}
	/* The page fills the window: head and toolbar stay, the rows scroll inside the table plate and
	   the detail inside its sheet. */
	.list-page {
		display: flex;
		flex-direction: column;
		gap: var(--space-3);
		height: var(--page-h);
		min-height: 560px;
	}

	/* Head: title with the count on its baseline, view and output actions on the right. Raised above
	   the toolbar and the table so the column chooser opens over them. */
	.head {
		position: relative;
		z-index: calc(var(--z-sticky) + 4);
	}
	.title {
		min-width: 0;
	}
	.title-row {
		display: flex;
		flex-wrap: wrap;
		align-items: baseline;
		gap: var(--space-1) var(--space-4);
	}
	.count {
		color: var(--text-2);
	}
	.count strong {
		color: var(--ink);
	}

	/* Toolbar capsule with the filters; raised above the table so the lists of choices and the
	   panel with more filters lie over the rows. */
	.filters {
		position: relative;
		z-index: calc(var(--z-sticky) + 3);
		flex-shrink: 0;
	}
	.search {
		flex: 1 1 240px;
		min-width: 200px;
		display: flex;
		align-items: center;
		gap: 10px;
		height: var(--control-h);
		padding: 0 16px;
		border: 1px solid var(--field-border);
		border-radius: var(--radius-control);
		background: var(--field-fill);
		color: var(--text-2);
		cursor: text;
		transition: border-color var(--dur-fast) var(--ease-out);
	}
	.search:hover {
		border-color: var(--field-border-hover);
	}
	/* The ring sits on the capsule, not on the bare input inside it. */
	.search:focus-within {
		outline: 2px solid var(--ink);
		outline-offset: 2px;
		box-shadow: 0 0 0 2px var(--accent);
	}
	.search :global(svg) {
		flex: none;
	}
	.search input {
		flex: 1;
		min-width: 0;
		height: 40px;
		margin: 0;
		padding: 0;
		border: 0;
		background: transparent;
		color: var(--ink);
		-webkit-appearance: none;
		appearance: none;
	}
	.search input:focus-visible {
		outline: none !important;
		box-shadow: none !important;
	}
	/* The browser's clear button, drawn in the palette */
	.search input::-webkit-search-cancel-button {
		-webkit-appearance: none;
		appearance: none;
		width: 18px;
		height: 18px;
		margin: 0 0 0 6px;
		background: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%233d4a63' stroke-width='2' stroke-linecap='round'%3E%3Cpath d='M18 6 6 18M6 6l12 12'/%3E%3C/svg%3E")
			center / 16px no-repeat;
		cursor: pointer;
	}
	.toolbar :global(.btn[aria-expanded='true']) {
		background: var(--control-fill-hover);
	}
	.badge {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		min-width: 22px;
		height: 22px;
		padding: 0 6px;
		border-radius: var(--radius-pill);
		background: var(--ink);
		color: var(--white);
		font-size: var(--text-caps);
		font-weight: 600;
	}

	/* More filters: a glass panel lying over the list under the toolbar. White fields, so they read
	   clearly over the rows behind the glass. */
	.more {
		--field-fill: #ffffff;
		--field-border: var(--line-field);
		--field-border-hover: rgb(11 27 51 / 0.38);
		position: absolute;
		top: calc(100% + var(--space-2));
		left: 0;
		right: 0;
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
		gap: var(--space-4) var(--space-3);
		align-items: start;
		padding: var(--space-4);
		background: var(--glass-fill-strong);
		box-shadow: var(--glass-light), var(--pop-shadow);
	}
	.range {
		display: grid;
		grid-template-columns: 1fr 1fr;
		gap: 6px;
		align-items: start;
	}
	/* Two dates side by side: a little less inner space, so a typed DD. MM. RRRR stays whole. */
	.more .range :global(.field input[type='text']) {
		padding: 0 10px;
	}
	.range-label {
		grid-column: 1 / -1;
		font-size: var(--text-small);
		font-weight: 600;
		color: var(--text-2);
	}
	.format-hint {
		grid-column: 1 / -1;
		font-size: var(--text-small);
	}
	/* The visually hidden label of each input must not take a grid row. */
	.range :global(.field) {
		gap: 0;
	}

	/* Work area: the table plate, and the inspector beside it when a detail is open. */
	.work {
		flex: 1;
		min-height: 0;
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		grid-template-rows: minmax(0, 1fr);
		gap: var(--space-4);
	}
	.split .work {
		grid-template-columns: minmax(0, 1fr) 360px;
	}
	.table-cell {
		display: flex;
		flex-direction: column;
		min-width: 0;
		min-height: 0;
	}
	.inspector {
		display: flex;
		flex-direction: column;
		min-width: 0;
		min-height: 0;
		padding: var(--space-2);
	}

	/* Cells */
	.ico {
		display: inline-flex;
		align-items: center;
		min-height: var(--control-h);
		font-weight: 600;
		text-decoration: none;
	}
	.ico:hover {
		text-decoration: underline;
	}
	.ico.current {
		font-weight: 700;
	}
	.name {
		display: flex;
		align-items: center;
		gap: var(--space-2);
		min-width: 0;
	}
	.name-text {
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.name-text.current {
		font-weight: 600;
	}
	.name .tag {
		flex: none;
	}
	.none {
		color: var(--text-3);
	}
	.raynet-out {
		color: var(--danger, #b42318);
		font-weight: 600;
	}

	@media (max-width: 1366px) {
		.split .work {
			grid-template-columns: minmax(0, 1fr) 320px;
		}
	}
	/* A window too narrow for both (a link with the detail opened elsewhere): the detail alone. */
	@media (max-width: 1179px) {
		.split > .head,
		.split > .filters,
		.split .table-cell {
			display: none;
		}
		.split .work {
			grid-template-columns: minmax(0, 1fr);
		}
	}
	/* Narrow window: the page grows and scrolls as a whole, the table keeps a height of its own. */
	@media (max-width: 859.98px) {
		.list-page {
			height: auto;
			min-height: 0;
		}
		.head {
			padding-left: var(--space-3);
		}
		.toolbar {
			border-radius: var(--radius-float);
		}
		.search {
			flex-basis: 100%;
		}
		.more {
			position: static;
			margin-top: var(--space-3);
		}
		.work {
			display: flex;
			flex-direction: column;
		}
		.table-cell {
			flex: none;
			height: 560px;
		}
		.inspector {
			flex: none;
		}
	}
</style>
