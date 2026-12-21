<script lang="ts">
	/**
	 * Statistics: what we know about the IČO in the database (name, ARES, PO / FO, phone, operator,
	 * year of founding, region on a map) and the run that fills missing data from ARES.
	 * The share of IČO already contacted waits for the Raynet connection.
	 */
	import { onMount } from 'svelte';
	import RefreshCw from '@lucide/svelte/icons/refresh-cw';
	import Check from '@lucide/svelte/icons/check';
	import List from '@lucide/svelte/icons/list';
	import { call } from '$lib/api';
	import { formatDateTime, formatNumber, formatPercent } from '$lib/format';
	import { REGIONS } from '$lib/regions';
	import { CZ_MAP, CZ_MAP_VIEWBOX } from '$lib/cz-map';
	import { CZ_DISTRICTS, CZ_DISTRICTS_VIEWBOX } from '$lib/cz-districts-map';
	import Button from '$lib/components/Button.svelte';
	import EmptyState from '$lib/components/EmptyState.svelte';
	import { toast } from '$lib/components/toasts.svelte';
	import { emptyState, toApiArgs, toQuery } from '../ico/filters';
	import type { ListState } from '../ico/filters';

	interface Stats {
		all: number;
		total: number;
		named: number;
		active: number;
		inactive: number;
		po: number;
		fo: number;
		foundedKnown: number;
		regionKnown: number;
		aresDue: number;
		aresMaxAgeDays: number;
		withPhone: number;
		withOperator: number;
		operators: { VF: number; O2: number; TM: number; jiny: number };
		years: { year: number; count: number }[];
		regions: { code: string; count: number }[];
		districts: { code: string; name: string | null; regionCode: string | null; count: number }[];
		raynet: { inRaynet: number; contacted: number; withCase: number; won: number; excluded: number; reasons: { reason: string; count: number }[]; syncedAt: string | null };
	}

	let stats = $state<Stats | null>(null);
	let error = $state<string | null>(null);
	let loading = $state(false);

	// ---------- narrowing the sample: every rule clicked on is added to the others ----------
	const RULES = [
		{ key: 'phone', label: 'Známe telefon', apply: (f: ListState) => (f.hasPhone = 'yes') },
		{ key: 'active', label: 'Aktivní IČO', apply: (f: ListState) => (f.icoValid = 'yes') },
		{ key: 'notVf', label: 'Operátor mimo Vodafone', apply: (f: ListState) => (f.operator = ['O2', 'TM', 'jiny']) },
		{ key: 'fresh', label: 'Ještě jsme nejednali', apply: (f: ListState) => (f.raynet = 'not_contacted') },
		{ key: 'notOut', label: 'Nevyřazené v Raynetu', apply: (f: ListState) => (f.raynet = 'not_excluded') },
		{ key: 'po', label: 'Jen PO', apply: (f: ListState) => (f.subjectType = ['PO']) },
		{ key: 'fo', label: 'Jen FO', apply: (f: ListState) => (f.subjectType = ['FO']) }
	] as const;
	type RuleKey = (typeof RULES)[number]['key'];
	let rules = $state<RuleKey[]>([]);
	const sample = $derived.by(() => {
		const f = emptyState();
		for (const r of RULES) if (rules.includes(r.key)) r.apply(f);
		return f;
	});

	function toggleRule(key: RuleKey) {
		if (rules.includes(key)) rules = rules.filter((k) => k !== key);
		// PO and FO exclude each other, and so do the two rules over Raynet (one filter field).
		else {
			const pairs: RuleKey[][] = [['po', 'fo'], ['fresh', 'notOut']];
			rules = [...rules.filter((k) => !pairs.some((p) => p.includes(key) && p.includes(k))), key];
		}
		load();
	}

	let request = 0;
	async function load() {
		const mine = ++request;
		error = null;
		loading = true;
		try {
			const data = await call<Stats>('stats.overview', toApiArgs(sample));
			if (mine === request) stats = data;
		} catch (e) {
			if (mine === request) error = e instanceof Error ? e.message : 'Statistiku se nepodařilo načíst.';
		} finally {
			if (mine === request) loading = false;
		}
	}
	onMount(load);

	const pct = (part: number, whole: number) => (whole > 0 ? (part / whole) * 100 : 0);

	interface Row {
		label: string;
		count: number;
		sub?: boolean;
	}

	const rows = $derived.by((): { title: string; items: Row[]; note?: string }[] => {
		if (!stats) return [];
		const s = stats;
		const unknownType = s.total - s.po - s.fo;
		const ratio = s.po && s.fo ? `PO : FO = 1 : ${(s.fo / s.po).toLocaleString('cs-CZ', { maximumFractionDigits: 1 })}` : undefined;
		return [
			{ title: 'Rozpoznaná IČO', items: [{ label: 'Známe název firmy', count: s.named }] },
			{
				title: 'Aktivní IČO podle ARES',
				items: [
					{ label: 'Aktivní (ANO)', count: s.active },
					{ label: 'Neaktivní (NE)', count: s.inactive },
					{ label: 'Zatím neověřeno', count: s.total - s.active - s.inactive }
				]
			},
			{
				title: 'Právnické a fyzické osoby',
				note: ratio,
				items: [
					{ label: 'PO', count: s.po },
					{ label: 'FO (FOP)', count: s.fo },
					...(unknownType ? [{ label: 'Neznámo', count: unknownType }] : [])
				]
			},
			{
				title: 'Telefon a operátor',
				items: [
					{ label: 'Známe telefon', count: s.withPhone },
					{ label: 'Známe operátora', count: s.withOperator },
					{ label: 'Vodafone', count: s.operators.VF, sub: true },
					{ label: 'O2', count: s.operators.O2, sub: true },
					{ label: 'T-Mobile', count: s.operators.TM, sub: true },
					{ label: 'Jiný', count: s.operators.jiny, sub: true }
				]
			},
			...(s.raynet.syncedAt
				? [
						{
							title: 'Raynet',
							items: [
								{ label: 'Je v Raynetu', count: s.raynet.inRaynet },
								{ label: 'Už jsme jednali', count: s.raynet.contacted },
								{ label: 'Byl obchodní případ', count: s.raynet.withCase, sub: true },
								{ label: 'Vyhraný obchodní případ', count: s.raynet.won, sub: true },
								{ label: 'Ještě jsme nejednali', count: s.total - s.raynet.contacted },
								{ label: 'Vyřazeno podle Raynetu', count: s.raynet.excluded },
								...s.raynet.reasons.map((r) => ({ label: r.reason, count: r.count, sub: true }))
							]
						}
					]
				: [])
		];
	});

	// ---------- age: years of founding in five-year groups ----------
	const age = $derived.by(() => {
		const years = stats?.years ?? [];
		if (!years.length) return null;
		const bins = new Map<number, number>();
		// A handful of IČO from before 1990 would stretch the axis over decades: they share one column.
		const FIRST_YEAR = 1990;
		let before = 0;
		for (const y of years) {
			if (y.year < FIRST_YEAR) before += y.count;
			else bins.set(Math.floor(y.year / 5) * 5, (bins.get(Math.floor(y.year / 5) * 5) ?? 0) + y.count);
		}
		const out: { from: number; to: number; count: number; label: string; title: string }[] = [];
		if (before) out.push({ from: 0, to: FIRST_YEAR - 1, count: before, label: `do ${FIRST_YEAR - 1}`, title: `Před rokem ${FIRST_YEAR}` });
		if (bins.size) {
			const first = Math.min(...bins.keys());
			const last = Math.max(...bins.keys());
			for (let b = first; b <= last; b += 5) out.push({ from: b, to: b + 4, count: bins.get(b) ?? 0, label: String(b), title: `${b}–${b + 4}` });
		}
		const total = years.reduce((s, y) => s + y.count, 0);
		let seen = 0;
		let median = years[0].year;
		for (const y of years) {
			seen += y.count;
			if (seen >= total / 2) {
				median = y.year;
				break;
			}
		}
		return { bins: out, max: Math.max(...out.map((b) => b.count)), oldest: years[0].year, newest: years[years.length - 1].year, median };
	});

	// ---------- regions ----------
	/** Sequential scale, one hue light to dark (ink). */
	const SCALE = ['#e4e9f1', '#bcc7d8', '#8c9cb8', 'var(--ink-soft)', 'var(--ink-hover)'];
	const regionRows = $derived.by(() => {
		const counts = new Map((stats?.regions ?? []).map((r) => [r.code, r.count]));
		const known = stats?.regionKnown ?? 0;
		return REGIONS.map((r) => ({ code: r.code, name: r.name, count: counts.get(r.code) ?? 0, share: pct(counts.get(r.code) ?? 0, known) })).sort(
			(a, b) => b.count - a.count
		);
	});
	const maxShare = $derived(Math.max(0, ...regionRows.map((r) => r.share)));
	function fill(share: number): string {
		if (!maxShare || !share) return '#f3f5f8';
		return SCALE[Math.min(SCALE.length - 1, Math.floor((share / maxShare) * SCALE.length - 1e-9))];
	}
	let hovered = $state<string | null>(null);

	// ---------- districts ----------
	let level = $state<'regions' | 'districts'>('regions');
	/** Region whose districts are listed (clicked on the map or in the table); null = all districts. */
	let pickedRegion = $state<string | null>(null);
	const districtRows = $derived.by(() => {
		const counts = new Map((stats?.districts ?? []).map((d) => [d.code, d.count]));
		const known = (stats?.districts ?? []).reduce((sum, d) => sum + d.count, 0);
		return REGIONS.filter((r) => !pickedRegion || r.code === pickedRegion)
			.flatMap((r) =>
				r.districts.map((d) => ({ code: d.code, name: d.name, region: r.name, count: counts.get(d.code) ?? 0, share: pct(counts.get(d.code) ?? 0, known) }))
			)
			.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'cs'));
	});
	const pickedName = $derived(REGIONS.find((r) => r.code === pickedRegion)?.name ?? '');
	const maxDistrictShare = $derived(Math.max(0, ...districtRows.map((d) => d.share)));
	const districtByCode = $derived(new Map(districtRows.map((d) => [d.code, d])));
	function districtFill(code: string): string {
		const d = districtByCode.get(code);
		// A district outside the picked region stays in the background.
		if (!d) return '#f3f5f8';
		if (!maxDistrictShare || !d.share) return '#eceff4';
		return SCALE[Math.min(SCALE.length - 1, Math.floor((d.share / maxDistrictShare) * SCALE.length - 1e-9))];
	}
	let hoveredDistrict = $state<string | null>(null);
	const hoveredRow = $derived(hoveredDistrict ? districtByCode.get(hoveredDistrict) : undefined);
	const districtRegion = new Map(REGIONS.flatMap((r) => r.districts.map((d) => [d.code, r.code] as const)));

	function pickRegion(code: string) {
		level = 'districts';
		pickedRegion = pickedRegion === code ? null : code;
	}

	// ---------- Raynet: connection test ----------
	type Probe = { lists: { key: string; label: string; status: number; total: number | null; fields: string[]; error: string | null }[]; remaining: string | null };
	let probe = $state<Probe | null>(null);
	let probing = $state(false);
	async function probeRaynet() {
		probing = true;
		try {
			probe = await call<Probe>('raynet.probe', {});
		} catch (e) {
			toast.error(e instanceof Error ? e.message : 'Spojení s Raynetem se nepodařilo vyzkoušet.');
		} finally {
			probing = false;
		}
	}

	// ---------- Raynet: reading where we have already dealt ----------
	const STEP_NAMES: Record<string, string> = { company: 'firmy', lead: 'leady', businessCase: 'obchodní případy', activity: 'aktivity' };
	type SyncStep = { runId: string; step: string; offset: number; total: number; done: boolean; summary?: { raynet: number; matched: number; contacted: number; excluded?: number } };
	let syncing = $state(false);
	let syncText = $state('');
	async function syncRaynet() {
		syncing = true;
		syncText = 'Načítám z Raynetu…';
		try {
			let state: SyncStep | null = null;
			for (;;) {
				const next: SyncStep = await call<SyncStep>('raynet.syncNext', state ? { runId: state.runId, step: state.step, offset: state.offset } : {});
				state = next;
				if (next.done) break;
				syncText = `Načítám z Raynetu: ${STEP_NAMES[next.step] ?? next.step}${next.total ? ` ${formatNumber(next.offset)} z ${formatNumber(next.total)}` : ''}. Nechte stránku otevřenou.`;
			}
			const s = state.summary;
			toast.success(s ? `Raynet: ${formatNumber(s.matched)} IČO z databáze je v Raynetu, u ${formatNumber(s.contacted)} jsme už jednali.` : 'Načteno z Raynetu.');
			syncText = '';
			await load();
		} catch (e) {
			syncText = '';
			toast.error(e instanceof Error ? e.message : 'Načtení z Raynetu se nepovedlo.');
		} finally {
			syncing = false;
		}
	}

	// ---------- filling missing data from ARES ----------
	let running = $state(false);
	let progress = $state<string | null>(null);
	let stopRequested = false;

	async function runAres() {
		running = true;
		stopRequested = false;
		let done = 0;
		let inactive = 0;
		try {
			for (;;) {
				const r = await call<{ checked: number; inactive: number; remaining: number }>('stats.aresNext');
				done += r.checked;
				inactive += r.inactive;
				progress = `Ověřeno ${formatNumber(done)}, zbývá ${formatNumber(r.remaining)}. Nechte stránku otevřenou.`;
				if (!r.remaining || stopRequested) break;
			}
			toast.success(`ARES: ověřeno ${formatNumber(done)} IČO, z toho neaktivních ${formatNumber(inactive)}.`);
		} catch (e) {
			toast.error(`${e instanceof Error ? e.message : 'Ověření v ARES se přerušilo.'} Ověřeno ${formatNumber(done)}, dá se pokračovat znovu.`);
		} finally {
			running = false;
			progress = null;
			await load();
		}
	}
</script>

<svelte:head><title>Statistiky · Lead management A4M</title></svelte:head>

<div class="page">
	<div class="page-head">
		<h1>
			<strong>Statistiky</strong>{#if stats}<span class="head-total num"
					>&nbsp;· {formatNumber(stats.total)}{#if rules.length}&nbsp;z {formatNumber(stats.all)}{/if} IČO</span
				>{/if}
		</h1>
		<div class="actions">
			{#if rules.length}
				<Button variant="secondary" href={`/ico?${toQuery(sample)}`}><List size={18} /> Otevřít v seznamu IČO</Button>
			{/if}
			<Button variant="secondary" onclick={load} disabled={running}><RefreshCw size={18} /> Obnovit</Button>
		</div>
	</div>

	{#if stats && stats.all > 0}
		<div class="rules" role="group" aria-label="Zúžit vzorek">
			<span class="rules-label">Zúžit vzorek</span>
			{#each RULES as r (r.key)}
				{@const on = rules.includes(r.key)}
				<button type="button" class="chip rule" class:on aria-pressed={on} onclick={() => toggleRule(r.key)} disabled={loading && !stats}>
					{#if on}<Check size={16} />{/if}{r.label}
				</button>
			{/each}
			{#if rules.length}
				<Button
					variant="ghost"
					onclick={() => {
						rules = [];
						load();
					}}>Zrušit</Button
				>
			{/if}
		</div>
	{/if}

	{#if error}
		<div class="panel">
			<EmptyState title="Statistiku se nepodařilo načíst" text={error}><Button variant="secondary" onclick={load}>Zkusit znovu</Button></EmptyState>
		</div>
	{:else if !stats}
		<p class="text-muted">Načítám…</p>
	{:else if stats.all === 0}
		<div class="panel">
			<EmptyState title="V databázi zatím nejsou žádná IČO" text="Statistika se ukáže po prvním importu.">
				<Button href="/import">Přejít na import</Button>
			</EmptyState>
		</div>
	{:else}
		{#if stats.aresDue > 0 || running}
			<section class="panel panel-pad ares" aria-labelledby="ares-h">
				<div>
					<h2 id="ares-h">Doplnit chybějící údaje z ARES</h2>
					<p class="text-muted">
						{#if progress}{progress}{:else}
							<strong class="num">{formatNumber(stats.aresDue)}</strong> IČO nebylo ověřeno v ARES posledních {stats.aresMaxAgeDays} dní.
							Doplní se jen chybějící údaje (název, PO / FO, rok vzniku, obor, kraj a okres), nic se nepřepíše. Neaktivní IČO
							v databázi přejde do stavu Neaktivní IČO. Ověření běží, dokud je stránka otevřená, asi 100 IČO za pár vteřin.
						{/if}
					</p>
				</div>
				{#if running}
					<Button variant="secondary" onclick={() => (stopRequested = true)}>Zastavit po této dávce</Button>
				{:else}
					<Button onclick={runAres}>Ověřit {formatNumber(stats.aresDue)} IČO v ARES</Button>
				{/if}
			</section>
		{/if}

		<div class="grid">
			<section class="panel panel-pad" aria-labelledby="known-h">
				<h2 id="known-h">Co o IČO víme</h2>
				{#each rows as group (group.title)}
					<div class="group">
						<h3>{group.title}{#if group.note}<span class="note num">{group.note}</span>{/if}</h3>
						<ul class="bars">
							{#each group.items as item (item.label)}
								{@const share = pct(item.count, stats.total)}
								<li class:sub={item.sub}>
									<span class="label">{item.label}</span>
									<span class="count num">{formatNumber(item.count)}</span>
									<span class="share num">{formatPercent(share, share > 0 && share < 1 ? 1 : 0)}</span>
									<span class="track" aria-hidden="true"><span class="fill" style:width="{share}%"></span></span>
								</li>
							{/each}
						</ul>
					</div>
				{/each}
				<div class="later">
					<p class="text-muted">
						{#if syncText}{syncText}
						{:else if stats.raynet.syncedAt}Z Raynetu načteno {formatDateTime(stats.raynet.syncedAt)}. „Už jsme jednali“ = dokončená aktivita nebo obchodní případ u firmy či leadu se stejným IČO.
						{:else}Kde jsme už jednali, ukáže načtení z Raynetu (firmy, leady, obchodní případy a dokončené aktivity). Do Raynetu se nic nezapisuje.{/if}
					</p>
					<div class="raynet-actions">
						<Button variant={stats.raynet.syncedAt ? 'secondary' : 'primary'} onclick={syncRaynet} disabled={syncing}>{syncing ? 'Načítám…' : 'Načíst z Raynetu'}</Button>
						<Button variant="ghost" onclick={probeRaynet} disabled={probing || syncing}>{probing ? 'Zkouším…' : 'Otestovat spojení'}</Button>
					</div>
					{#if probe}
						<ul class="probe">
							{#each probe.lists as l (l.key)}
								<li>
									<strong>{l.label}</strong>
									{#if l.status === 200}<span class="num">{l.total === null ? '?' : formatNumber(l.total)} záznamů</span>{:else}<span>chyba {l.status}{l.error ? ` (${l.error})` : ''}</span>{/if}
									{#if l.fields.length}<span class="probe-fields">{l.fields.join(', ')}</span>{/if}
								</li>
							{/each}
						</ul>
						{#if probe.remaining}<p class="text-muted">Zbývá dotazů dnes: <span class="num">{probe.remaining}</span></p>{/if}
					{/if}
				</div>
			</section>

			<div class="side">
			<section class="panel panel-pad" aria-labelledby="age-h">
				<h2 id="age-h">Stáří IČO podle roku vzniku</h2>
				{#if age}
					<p class="text-muted">
						Nejstarší <span class="num">{age.oldest}</span>, nejmladší <span class="num">{age.newest}</span>, polovina IČO vznikla do roku
						<span class="num">{age.median}</span>. Rok vzniku známe u <span class="num">{formatNumber(stats.foundedKnown)}</span> IČO
						({formatPercent(pct(stats.foundedKnown, stats.total))}).
					</p>
					<ul class="columns" style:--n={age.bins.length}>
						{#each age.bins as b (b.from)}
							<li title="{b.title}: {formatNumber(b.count)} IČO">
								<span class="col-value num">{b.count ? formatNumber(b.count) : ''}</span>
								<span class="col" style:--share={age.max ? Math.max(b.count ? 0.02 : 0, b.count / age.max) : 0}></span>
								<span class="col-label num">{b.label}</span>
							</li>
						{/each}
					</ul>
				{:else}
					<p class="text-muted">Rok vzniku zatím neznáme u žádného IČO. Doplní ho ověření v ARES.</p>
				{/if}
			</section>

		<section class="panel panel-pad" aria-labelledby="map-h">
			<div class="map-head">
				<h2 id="map-h">IČO podle {level === 'regions' ? 'krajů' : 'okresů'}</h2>
				<div class="segmented" role="group" aria-label="Úroveň">
					<button type="button" aria-pressed={level === 'regions'} onclick={() => (level = 'regions')}>Kraje</button>
					<button type="button" aria-pressed={level === 'districts'} onclick={() => (level = 'districts')}>Okresy</button>
				</div>
			</div>
			<p class="text-muted">
				Kraj známe u <span class="num">{formatNumber(stats.regionKnown)}</span> IČO ({formatPercent(pct(stats.regionKnown, stats.total))}). Podíly
				jsou z IČO se známým krajem.
			</p>
			<div class="map-wrap">
				<figure class="map">
					{#if level === 'regions'}
						<svg viewBox={CZ_MAP_VIEWBOX} role="img" aria-label="Mapa krajů podbarvená podle podílu IČO">
							{#each regionRows.slice().sort((a, b) => (a.code === '19' ? 1 : b.code === '19' ? -1 : 0)) as r (r.code)}
								{#if CZ_MAP[r.code]}
									<path
										d={CZ_MAP[r.code].d}
										fill={fill(r.share)}
										fill-rule="evenodd"
										class:hover={hovered === r.code}
											role="button"
										tabindex="-1"
										aria-label="{r.name}: okresy"
										onclick={() => pickRegion(r.code)}
										onkeydown={(e) => e.key === 'Enter' && pickRegion(r.code)}
										onmouseenter={() => (hovered = r.code)}
										onmouseleave={() => (hovered = null)}
									>
										<title>{r.name}: {formatNumber(r.count)} IČO, {formatPercent(r.share, 1)}</title>
									</path>
								{/if}
							{/each}
						</svg>
					{:else}
						<svg viewBox={CZ_DISTRICTS_VIEWBOX} role="img" aria-label="Mapa okresů podbarvená podle podílu IČO">
							{#each Object.entries(CZ_DISTRICTS) as [code, d] (code)}
								{@const row = districtByCode.get(code)}
								<path
									{d}
									fill={districtFill(code)}
									fill-rule="evenodd"
									class="district"
									class:hover={hoveredDistrict === code}
									class:dim={!row}
									role="button"
									tabindex="-1"
									aria-label={row?.name ?? 'Okres mimo vybraný kraj'}
									onclick={() => pickRegion(districtRegion.get(code) ?? '')}
									onkeydown={(e) => e.key === 'Enter' && pickRegion(districtRegion.get(code) ?? '')}
									onmouseenter={() => (hoveredDistrict = code)}
									onmouseleave={() => (hoveredDistrict = null)}
								>
									{#if row}<title>{row.name}: {formatNumber(row.count)} IČO, {formatPercent(row.share, 1)}</title>{/if}
								</path>
							{/each}
						</svg>
					{/if}
					<figcaption class="legend">
						<span>méně</span>
						{#each SCALE as c (c)}<span class="swatch" style:background={c}></span>{/each}
						<span>více IČO</span>
					</figcaption>
				</figure>
				{#if level === 'regions'}
					<table class="plain regions">
						<thead><tr><th>Kraj</th><th class="r">IČO</th><th class="r">Podíl</th></tr></thead>
						<tbody>
							{#each regionRows as r (r.code)}
								<tr
									class="pick"
									class:hover={hovered === r.code}
									onclick={() => pickRegion(r.code)}
									onmouseenter={() => (hovered = r.code)}
									onmouseleave={() => (hovered = null)}
									title="Zobrazit okresy kraje"
								>
									<td><span class="swatch" style:background={fill(r.share)}></span>{r.name}</td>
									<td class="r num">{formatNumber(r.count)}</td>
									<td class="r num">{formatPercent(r.share, 1)}</td>
								</tr>
							{/each}
						</tbody>
					</table>
				{:else}
					<div class="districts">
						<p class="picked-line">
							{#if hoveredRow}
								<strong>{hoveredRow.name}</strong>
								<span class="num">{formatNumber(hoveredRow.count)} IČO · {formatPercent(hoveredRow.share, 1)}</span>
							{:else if pickedRegion}
								Okresy kraje <strong>{pickedName}</strong>
								<Button variant="ghost" onclick={() => (pickedRegion = null)}>Všechny okresy</Button>
							{:else}
								<span class="text-muted">Kliknutím na okres v mapě zobrazíte jen okresy jeho kraje.</span>
							{/if}
						</p>
						<div class="districts-scroll">
							<table class="plain regions">
								<thead><tr><th>Okres</th>{#if !pickedRegion}<th>Kraj</th>{/if}<th class="r">IČO</th><th class="r">Podíl</th></tr></thead>
								<tbody>
									{#each districtRows as d (d.code)}
										<tr class:hover={hoveredDistrict === d.code} onmouseenter={() => (hoveredDistrict = d.code)} onmouseleave={() => (hoveredDistrict = null)}>
											<td><span class="swatch" style:background={districtFill(d.code)}></span>{d.name}</td>
											{#if !pickedRegion}<td class="text-muted">{d.region}</td>{/if}
											<td class="r num">{formatNumber(d.count)}</td>
											<td class="r num">{formatPercent(d.share, 1)}</td>
										</tr>
									{/each}
								</tbody>
							</table>
						</div>
					</div>
				{/if}
			</div>
		</section>
			</div>
		</div>
	{/if}
</div>

<style>
	.head-total {
		font-weight: 400;
		color: var(--text-2);
	}
	.ares {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: var(--space-3) var(--space-5);
	}
	.ares > div {
		flex: 1 1 420px;
	}
	.ares p {
		margin-top: var(--space-1);
		max-width: 75ch;
	}
	/* The page keeps a readable width on a wide screen: the numbers in a column of their own, the
	   chart and the map beside it. */
	.page {
		max-width: 1560px;
	}
	.grid {
		display: grid;
		grid-template-columns: minmax(360px, 460px) minmax(0, 1fr);
		gap: var(--space-4);
		align-items: start;
	}
	.side {
		display: grid;
		gap: var(--space-4);
		min-width: 0;
	}
	/* Cells may shrink below their content, so the age chart scrolls inside its own panel */
	.side > section {
		min-width: 0;
	}
	@media (max-width: 1100px) {
		.grid {
			grid-template-columns: minmax(0, 1fr);
		}
	}
	.group + .group {
		margin-top: var(--space-4);
	}
	h3 {
		display: flex;
		justify-content: space-between;
		gap: var(--space-3);
		margin: var(--space-3) 0 var(--space-1);
		font-size: 0.95rem;
		color: var(--text-2);
		font-weight: 600;
	}
	.note {
		font-weight: 400;
	}
	.bars {
		list-style: none;
		margin: 0;
		padding: 0;
	}
	.bars li {
		display: grid;
		grid-template-columns: minmax(0, 1fr) 5.5rem 4rem;
		grid-template-areas: 'label count share' 'track track track';
		column-gap: var(--space-2);
		padding: 6px 0;
	}
	.bars li.sub {
		padding-left: var(--space-5);
	}
	.label {
		grid-area: label;
	}
	.count {
		grid-area: count;
		text-align: right;
	}
	.share {
		grid-area: share;
		text-align: right;
		color: var(--text-2);
	}
	.track {
		grid-area: track;
		height: 6px;
		margin-top: 5px;
		border-radius: var(--radius-bar);
		background: var(--line);
		overflow: hidden;
	}
	.fill {
		display: block;
		height: 100%;
		border-radius: var(--radius-bar);
		background: var(--ink);
	}
	.sub .fill {
		background: var(--ink-soft);
	}
	.later {
		margin-top: var(--space-4);
	}
	.columns {
		list-style: none;
		margin: var(--space-4) 0 0;
		padding: 0;
		height: 220px;
		display: grid;
		grid-template-columns: repeat(var(--n), minmax(52px, 1fr));
		gap: 4px;
		align-items: end;
		/* On a phone the columns keep readable labels and the chart scrolls sideways */
		overflow-x: auto;
		overflow-y: hidden;
	}
	.columns li {
		height: 100%;
		display: flex;
		flex-direction: column;
		justify-content: flex-end;
		align-items: stretch;
		min-width: 0;
	}
	/* 48 px = the number above and the year below; the rest is the scale, so columns stay in proportion */
	.col {
		flex: none;
		display: block;
		height: calc((100% - 48px) * var(--share));
		background: var(--ink);
		border-radius: var(--radius-bar) var(--radius-bar) 0 0;
	}
	.columns li:hover .col {
		background: var(--ink-soft);
	}
	.col-value,
	.col-label {
		font-size: var(--text-caps);
		text-align: center;
		color: var(--text-2);
		white-space: nowrap;
		overflow: hidden;
	}
	.col-value {
		margin-bottom: 2px;
	}
	.col-label {
		margin-top: 4px;
		border-top: 1px solid var(--line-strong);
		padding-top: 4px;
	}
	.map-wrap {
		display: grid;
		grid-template-columns: minmax(0, 1.5fr) minmax(300px, 1fr);
		gap: var(--space-5);
		align-items: start;
		margin-top: var(--space-3);
	}
	@media (max-width: 1500px) {
		.map-wrap {
			grid-template-columns: minmax(0, 1fr);
		}
		.map {
			max-width: 640px;
		}
	}
	.map {
		margin: 0;
	}
	.map svg {
		width: 100%;
		height: auto;
		display: block;
	}
	.map path {
		stroke: #ffffff;
		stroke-width: 2;
		stroke-linejoin: round;
	}
	.map path.hover {
		stroke: var(--accent);
		stroke-width: 4;
	}
	.legend {
		display: flex;
		align-items: center;
		gap: 4px;
		margin-top: var(--space-2);
		font-size: 0.85rem;
		color: var(--text-2);
	}
	.legend span:first-child {
		margin-right: 4px;
	}
	.legend span:last-child {
		margin-left: 4px;
	}
	.swatch {
		display: inline-block;
		width: 16px;
		height: 12px;
		border-radius: var(--radius-bar);
		vertical-align: middle;
	}
	.regions td .swatch {
		margin-right: var(--space-2);
		box-shadow: inset 0 0 0 1px var(--line);
	}
	.rules {
		padding-left: var(--plate-pad-x);
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: var(--space-2);
	}
	.rules-label {
		margin-right: var(--space-1);
		color: var(--text-2);
		font-weight: 600;
	}
	.rule {
		padding: 0 16px;
	}
	.rule.on {
		background: var(--ink);
		border-color: var(--ink);
		color: var(--white);
	}
	.rule.on:hover:not(:disabled) {
		background: var(--ink-hover);
	}
	.map-head {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: var(--space-2) var(--space-4);
	}
	.map path {
		cursor: pointer;
	}
	.map path.district {
		stroke-width: 1.5;
	}
	.map path.district.hover {
		stroke: var(--accent);
		stroke-width: 4;
	}
	.map path.dim {
		cursor: pointer;
	}
	.regions tr.pick {
		cursor: pointer;
	}
	.picked-line {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: var(--space-2);
		min-height: var(--control-h);
		margin: 0 0 var(--space-2);
	}
	.districts-scroll {
		max-height: 440px;
		overflow: auto;
	}
	.districts-scroll td {
		white-space: nowrap;
	}
	.districts-scroll tr.hover td {
		background: var(--wash-hover);
	}
	.regions th {
		text-align: left;
	}
	.regions .r {
		text-align: right;
		padding-left: var(--space-3);
		white-space: nowrap;
	}
	.regions tr.hover td {
		background: var(--accent-50);
	}
	.raynet-actions {
		display: flex;
		flex-wrap: wrap;
		gap: var(--space-2);
		margin-top: var(--space-2);
	}
	.probe {
		list-style: none;
		margin: var(--space-3) 0 0;
		padding: 0;
		display: grid;
		gap: var(--space-2);
	}
	.probe li {
		display: grid;
		grid-template-columns: 170px 1fr;
		gap: 2px var(--space-3);
	}
	.probe-fields {
		grid-column: 1 / -1;
		color: var(--text-2);
		overflow-wrap: anywhere;
	}
</style>
