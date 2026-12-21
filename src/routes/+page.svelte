<script lang="ts">
	/**
	 * Home: what has to be done now, what is coming in the next weeks and the summary of the
	 * database. Batches come from cohorts.list, the numbers over all IČO from dashboard.home.
	 */
	import { onMount } from 'svelte';
	import Layers from '@lucide/svelte/icons/layers';
	import Upload from '@lucide/svelte/icons/upload';
	import { call } from '$lib/api';
	import { auditActionLabel } from '$lib/audit-actions';
	import { formatDate, formatDateTime, formatNumber } from '$lib/format';
	import Button from '$lib/components/Button.svelte';
	import EmptyState from '$lib/components/EmptyState.svelte';
	import StateDot from '$lib/components/StateDot.svelte';
	import { emptyState, toQuery } from './ico/filters';
	import type { ListState } from './ico/filters';
	import { PHASE_LABELS, PHASE_STATES, ROBOT_ANSWER_DAYS, addDays, cohortAlerts, daysBetween, relativeDays, sendBy } from './davky/labels';
	import type { CohortRow } from './davky/labels';

	interface Home {
		today: string;
		horizonDays: number;
		db: { total: number; active: number; withPhone: number; ready: number; readyFresh: number; held: number; missingInSiebel: number };
		ares: { due: number; maxAgeDays: number };
		operator: { due: number; maxAgeDays: number };
		raynet: { syncedAt: string | null; contacted: number; excluded: number; validDays: number; ending: { day: string; count: number }[] };
		leads: { handed: number; called: number };
		protectionEnds: { day: string; cohortId: number | null; cohortName: string | null; count: number }[];
		lastImport: { at: string; name: string | null } | null;
		lastAudit: { id: number; at: string; actor_name: string | null; action: string; description: string | null }[];
	}

	/** The daily reading of Raynet is late when the last one is older than this many days. */
	const RAYNET_LATE_DAYS = 2;

	let home = $state<Home | null>(null);
	let cohorts = $state<CohortRow[]>([]);
	let reserveDays = $state(5);
	let error = $state<string | null>(null);

	async function load() {
		error = null;
		try {
			const [h, c] = await Promise.all([
				call<Home>('dashboard.home'),
				call<{ rows: CohortRow[]; reserveDays: number }>('cohorts.list')
			]);
			home = h;
			cohorts = c.rows;
			reserveDays = c.reserveDays;
		} catch (e) {
			error = e instanceof Error ? e.message : 'Přehled se nepodařilo načíst.';
		}
	}
	onMount(load);

	/** Address of the IČO list with the given filters. */
	function icoHref(set: (f: ListState) => void): string {
		const f = emptyState();
		set(f);
		const q = toQuery(f);
		return q ? `/ico?${q}` : '/ico';
	}
	const ready = (f: ListState) => {
		f.hasPhone = 'yes';
		f.icoValid = 'yes';
		f.operator = ['O2', 'TM', 'jiny'];
		f.raynet = 'not_excluded';
	};

	interface Task {
		href: string;
		title: string;
		text: string;
		when: string;
		urgent: boolean;
	}

	const tasks = $derived.by((): Task[] => {
		if (!home) return [];
		const h = home;
		const out: Task[] = cohortAlerts(cohorts, reserveDays, h.today, { date: (d) => formatDate(d), number: (n) => formatNumber(n) }).map((a) => ({
			href: `/davky/${a.id}`,
			title: a.name,
			text: a.text,
			when: a.when,
			urgent: a.urgent
		}));
		if (h.db.missingInSiebel > 0) {
			out.push({
				href: icoHref((f) => (f.state = ['neni_v_siebelu'])),
				title: 'Doplnit do Siebelu',
				text: `${formatNumber(h.db.missingInSiebel)} IČO robot v Siebelu nenašel`,
				when: '',
				urgent: false
			});
		}
		const synced = h.raynet.syncedAt ? daysBetween(h.raynet.syncedAt.slice(0, 10), h.today) : null;
		if (synced === null || synced > RAYNET_LATE_DAYS) {
			out.push({
				href: '/statistiky',
				title: 'Načíst Raynet',
				text: synced === null ? 'Raynet ještě nebyl načten' : 'Denní načtení z Raynetu neproběhlo',
				when: synced === null ? '' : `naposledy ${formatDate(h.raynet.syncedAt)}`,
				urgent: false
			});
		}
		if (h.ares.due > 0) {
			out.push({
				href: '/statistiky',
				title: 'Ověřit v ARES',
				text: `${formatNumber(h.ares.due)} IČO nemá ověření mladší než ${h.ares.maxAgeDays} dní`,
				when: 'zdarma',
				urgent: false
			});
		}
		if (h.operator.due > 0) {
			out.push({
				href: icoHref((f) => {
					f.hasPhone = 'yes';
					f.unverified = ['phone'];
				}),
				title: 'Ověřit operátora',
				text: `${formatNumber(h.operator.due)} IČO má mobil bez ověřeného operátora`,
				when: 'placené (CheckMobi)',
				urgent: false
			});
		}
		return out;
	});

	interface Coming {
		day: string;
		href: string;
		title: string;
		text: string;
	}

	const coming = $derived.by((): Coming[] => {
		if (!home) return [];
		const h = home;
		const last = addDays(h.today, h.horizonDays);
		const out: Coming[] = [];
		for (const r of cohorts) {
			const by = sendBy(r, reserveDays);
			// Nearer deadlines are already among the tasks.
			if (r.phase === 'protection' && by && daysBetween(h.today, by) > 7 && by <= last) {
				out.push({ day: by, href: `/davky/${r.id}`, title: r.name, text: `Odeslat soubor statusů (${formatNumber(r.held)} IČO na ochraně)` });
			}
			if (r.phase === 'waiting' && r.sent_on) {
				const due = addDays(r.sent_on, ROBOT_ANSWER_DAYS);
				if (due >= h.today) out.push({ day: due, href: `/davky/${r.id}`, title: r.name, text: `Robot by měl vrátit výsledek (${formatNumber(r.sent)} IČO)` });
			}
		}
		for (const e of h.protectionEnds) {
			out.push({
				day: e.day,
				href: e.cohortId ? `/davky/${e.cohortId}` : icoHref((f) => (f.state = ['superuser'])),
				title: e.cohortName ?? 'Mimo várku',
				text: `Končí ochrana u ${formatNumber(e.count)} IČO`
			});
		}
		const ending = h.raynet.ending.reduce((sum, e) => sum + e.count, 0);
		if (ending > 0) {
			out.push({
				day: h.raynet.ending[0].day,
				href: icoHref((f) => (f.raynet = 'excluded')),
				title: 'Raynet',
				text: `Do ${formatDate(last)} vyprší vyřazení u ${formatNumber(ending)} IČO (${h.raynet.validDays} dní od označení), půjde je volat znovu`
			});
		}
		return out.sort((a, b) => a.day.localeCompare(b.day));
	});

	const numbers = $derived.by(() => {
		if (!home) return [];
		const d = home.db;
		return [
			{ label: 'IČO v databázi', value: d.total, href: '/ico' },
			{ label: 'Aktivní IČO', value: d.active, href: icoHref((f) => (f.icoValid = 'yes')) },
			{ label: 'Známe telefon', value: d.withPhone, href: icoHref((f) => (f.hasPhone = 'yes')) },
			{ label: 'Připravené k oslovení', value: d.ready, href: icoHref(ready), note: 'aktivní, telefon, mimo Vodafone, nevyřazené' },
			{
				label: 'Ještě jsme s nimi nejednali',
				note: 'aktivní, telefon, mimo Vodafone',
				value: d.readyFresh,
				href: icoHref((f) => {
					ready(f);
					f.raynet = 'not_contacted';
				})
			},
			{ label: 'Na ochraně', value: d.held, href: icoHref((f) => (f.state = ['superuser'])) },
			{ label: 'Vyřazeno podle Raynetu', value: home.raynet.excluded, href: icoHref((f) => (f.raynet = 'excluded')) },
			...(home.leads.handed > 0
				? [
						{ label: 'Leadů založeno v Raynetu', value: home.leads.handed, href: '/davky', note: 'z várek, podrobně u každé várky' },
						{ label: 'Z nich voláno', value: home.leads.called, href: '/davky' }
					]
				: [])
		];
	});

	const running = $derived(cohorts.filter((r) => r.phase !== 'done'));
</script>

<svelte:head><title>Přehled · Lead management A4M</title></svelte:head>

<div class="page">
	<div class="page-head">
		<h1><strong>Přehled</strong>{#if home}<span class="today num">{formatDate(home.today)}</span>{/if}</h1>
		<div class="actions">
			<Button variant="secondary" href="/import"><Upload size={18} /> Nahrát soubor</Button>
			<Button href="/ico"><Layers size={18} /> Nová várka z IČO</Button>
		</div>
	</div>

	{#if error}
		<div class="panel">
			<EmptyState title="Přehled se nepodařilo načíst" text={error}><Button variant="secondary" onclick={load}>Zkusit znovu</Button></EmptyState>
		</div>
	{:else if !home}
		<p class="text-muted">Načítám…</p>
	{:else}
		<div class="two">
			<section class="panel panel-pad" aria-labelledby="ukoly">
				<h2 id="ukoly">Co je potřeba udělat</h2>
				{#if tasks.length === 0}
					<p class="text-muted">Nic nehoří. Žádná lhůta v příštích 7 dnech a data jsou ověřená.</p>
				{:else}
					<ul class="rows">
						{#each tasks as t (t.href + t.text)}
							<li class:urgent={t.urgent}>
								<a href={t.href}>{t.title}</a>
								<span>{t.text}</span>
								<span class="when num">{t.when}</span>
							</li>
						{/each}
					</ul>
				{/if}
			</section>

			<section class="panel panel-pad" aria-labelledby="chysta">
				<h2 id="chysta">Co se chystá <span class="text-muted">do {formatDate(addDays(home.today, home.horizonDays))}</span></h2>
				{#if coming.length === 0}
					<p class="text-muted">V příštích {home.horizonDays} dnech nekončí žádná ochrana ani lhůta.</p>
				{:else}
					<ul class="rows coming">
						{#each coming as c (c.day + c.href + c.text)}
							{@const days = daysBetween(home.today, c.day)}
							<li class:urgent={days < 0}>
								<span class="day num">{formatDate(c.day)}<small>{relativeDays(days)}</small></span>
								<a href={c.href}>{c.title}</a>
								<span>{c.text}</span>
							</li>
						{/each}
					</ul>
				{/if}
			</section>
		</div>

		<section class="panel panel-pad" aria-labelledby="shrnuti">
			<h2 id="shrnuti">Shrnutí databáze</h2>
			<ul class="numbers">
				{#each numbers as n (n.label)}
					<li>
						<a href={n.href}>
							<span class="value num">{formatNumber(n.value)}</span>
							<span class="label">{n.label}</span>
							{#if n.note}<span class="note">{n.note}</span>{/if}
						</a>
					</li>
				{/each}
			</ul>
		</section>

		<div class="two">
			<section class="panel panel-pad" aria-labelledby="varky">
				<h2 id="varky">Várky v běhu</h2>
				{#if running.length === 0}
					<p class="text-muted">Žádná várka není rozpracovaná, u robota ani na ochraně. <a href="/davky">Všechny várky</a></p>
				{:else}
					<div class="table-wrap"><table class="plain">
						<thead>
							<tr>
								<th>Várka</th>
								<th>Kde je</th>
								<th class="right">IČO</th>
								<th class="right">Na ochraně</th>
								<th>Statusy do</th>
							</tr>
						</thead>
						<tbody>
							{#each running as r (r.id)}
								{@const by = sendBy(r, reserveDays)}
								<tr>
									<th scope="row"><a href="/davky/{r.id}">{r.name}</a></th>
									<td><StateDot state={PHASE_STATES[r.phase]} label={PHASE_LABELS[r.phase]} /></td>
									<td class="right num">{formatNumber(r.sent)}</td>
									<td class="right num">{formatNumber(r.held)}</td>
									<td class="num" class:late={by && by < home.today}>{formatDate(by)}</td>
								</tr>
							{/each}
						</tbody>
					</table></div>
				{/if}
			</section>

			<section class="panel panel-pad" aria-labelledby="naposledy">
				<h2 id="naposledy">Naposledy</h2>
				<dl class="last">
					<dt>Raynet načten</dt>
					<dd class="num">{formatDateTime(home.raynet.syncedAt, 'zatím ne')}</dd>
					<dt>Poslední import</dt>
					<dd>
						{#if home.lastImport}<span class="num">{formatDateTime(home.lastImport.at)}</span> {home.lastImport.name ?? ''}{:else}zatím žádný{/if}
					</dd>
				</dl>
				{#if home.lastAudit.length}
					<ul class="audit">
						{#each home.lastAudit as a (a.id)}
							<li>
								<span class="num when">{formatDateTime(a.at)}</span>
								<span><strong>{auditActionLabel(a.action)}</strong>{a.description ? ` · ${a.description}` : ''}</span>
							</li>
						{/each}
					</ul>
					<p class="more"><a href="/audit">Celý audit</a></p>
				{/if}
			</section>
		</div>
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
	.today {
		margin-left: var(--space-3);
		font-size: var(--text-body, 16px);
		font-weight: 400;
		color: var(--text-2);
	}
	.actions {
		display: flex;
		gap: var(--space-2);
		flex-wrap: wrap;
	}
	.two {
		display: grid;
		grid-template-columns: repeat(2, minmax(0, 1fr));
		gap: var(--space-4);
		align-items: start;
	}
	h2 {
		margin-bottom: var(--space-3);
	}
	h2 .text-muted {
		font-weight: 400;
		font-size: var(--text-body, 16px);
	}
	.rows {
		list-style: none;
		margin: 0;
		padding: 0;
		display: grid;
		gap: var(--space-2);
	}
	.rows li {
		display: grid;
		grid-template-columns: minmax(130px, 0.8fr) minmax(0, 2fr) auto;
		gap: var(--space-3);
		align-items: baseline;
		padding: 10px 14px;
		border-radius: var(--radius);
		background: var(--surface-2, rgba(11, 27, 51, 0.03));
	}
	.rows.coming li {
		grid-template-columns: 124px minmax(110px, 0.7fr) minmax(0, 2fr);
	}
	.rows li.urgent {
		background: var(--accent-50);
	}
	.rows a {
		font-weight: 600;
		color: var(--ink);
	}
	.when {
		color: var(--text-2);
		white-space: nowrap;
	}
	.day {
		display: grid;
		white-space: nowrap;
	}
	.day small {
		font-size: var(--text-small);
		color: var(--text-2);
	}
	.numbers {
		list-style: none;
		margin: 0;
		padding: 0;
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(128px, 1fr));
		gap: var(--space-2);
	}
	.numbers a {
		display: grid;
		gap: 2px;
		align-content: start;
		height: 100%;
		padding: 12px 10px;
		border-radius: var(--radius);
		color: var(--ink);
		text-decoration: none;
	}
	.numbers a:hover {
		background: var(--surface-2, rgba(11, 27, 51, 0.04));
	}
	.value {
		font-size: 28px;
		font-weight: 700;
		line-height: 1.15;
	}
	.label {
		font-weight: 600;
	}
	.note {
		font-size: var(--text-small);
		color: var(--text-2);
	}
	.table-wrap {
		overflow-x: auto;
	}
	table.plain {
		width: 100%;
		border-collapse: collapse;
	}
	table.plain th,
	table.plain td {
		padding: 12px 8px;
		text-align: left;
		border-bottom: 1px solid var(--line, rgba(11, 27, 51, 0.08));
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
	.last {
		display: grid;
		grid-template-columns: auto minmax(0, 1fr);
		gap: var(--space-2) var(--space-4);
		margin: 0 0 var(--space-3);
	}
	.last dt {
		color: var(--text-2);
	}
	.last dd {
		margin: 0;
		overflow-wrap: anywhere;
	}
	.audit {
		list-style: none;
		margin: 0;
		padding: 0;
		display: grid;
	}
	.audit li {
		display: grid;
		grid-template-columns: 150px minmax(0, 1fr);
		gap: var(--space-3);
		padding: 8px 0;
		border-top: 1px solid var(--line, rgba(11, 27, 51, 0.08));
	}
	.more {
		margin: var(--space-2) 0 0;
	}
	@media (max-width: 980px) {
		.two {
			grid-template-columns: minmax(0, 1fr);
		}
		.rows li,
		.rows.coming li {
			grid-template-columns: minmax(0, 1fr);
			gap: 2px;
		}
	}
</style>
