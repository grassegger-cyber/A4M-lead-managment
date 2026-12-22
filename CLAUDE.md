# Lead management A4M („Rybník IČO“)

Interní aplikace pro vedení A4M: řízení vlastnictví IČO v Siebelu a přísunu leadů obchodníkům. Zadavatel: Thomas Grassegger.

## Kde co je

- `docs/00-zadani.md` — zadání. Je závazné, při rozporu má přednost. Na jeho konci jsou Změny zadání (rozhodnutí Thomase), ty mají přednost před původním textem.
- `docs/01-navrh-reseni.md` — schválený návrh architektury, datového modelu, integrací a pořadí stavby. Před prací na kroku si přečti jeho část a oddíly 8 (otevřená rozhodnutí) a 9 (podklady).
- `docs/02-lokalni-beh.md` — co zbylo z místní varianty (instalace závislostí, složky `.nosync`).
- `docs/03-ostry-provoz.md` — ostrá cloudová verze: jak drží pohromadě, co nastavuje Thomas, nasazení, místní běh pro vývoj, co je neověřeno.

## Pravidla práce

- Před každým krokem (datový model, nový modul, migrace, instalace knihovny) napiš krátký plán a počkej na souhlas Thomase.
- Měň jen to, o co Thomas žádá. Žádné refaktory ani vylepšení navíc.
- Krok nezačínej, dokud Thomas nedodal podklady, které k němu návrh uvádí.
- Názvy v kódu a komentáře anglicky. Celé UI česky se správnou diakritikou, datum ve tvaru DD. MM. RRRR.
- Hodnoty stavů IČO jsou přesně podle zadání (`v_poolu`, `ve_filtru`, …) a jeho změn (`neni_v_siebelu`).
- Žádné obchodní pravidlo napevno v kódu. Prahy, lhůty, limity, mapování statusů a vzory souborů patří do tabulek nastavení editovatelných v UI (seznam klíčů je v návrhu, oddíl 4.4).
- Do Raynetu se zapisují jen dvě věci (Změny zadání 20. 11. 2026):
  - čtyři vlastní pole firmy (Kohorta, Semafor, Rozhodnutí o vlastnictví, Konec vlastnictví), vždy po náhledu a potvrzení;
  - nové leady dávky, jen s poli IČO, název, telefon, kategorie FOP / PO, operátor (teritorium), zdroj kontaktu, vlastník a téma, po náhledu a jednom potvrzení dávky Thomasem.
- Nic jiného v Raynetu neměň (jiná pole firem, obchodní případy, aktivity, existující leady), štítky nepoužívej.
- Placené volání (CheckMobi) a hromadný zápis nikdy nespouštěj bez potvrzení Thomase.
- Tipařský portál (`../Tipařský portál`) je jen zdroj ke čtení. Nic v něm neměň.
- Co není ověřeno, označ jako neověřené. Nevydávej předpoklad za fakt.
- Databáze musí zůstat na tarifu zdarma (Supabase, 500 MB; rozhodnutí Thomase 22. 12. 2026): vždy šetři místo. Neukládej kopie toho, co má Thomas v souborech nebo co jde znovu načíst, pracovní řádky importu maž hned po zápisu, nové tabulky a indexy jen když jsou nutné. Před velkým importem nebo hromadným zápisem změř velikost (workflow „ARES – doplnění údajů“ s volbou `jen_prehled`) a odhadni přírůstek.

## Git

- Každý krok má vlastní větev (např. `krok-02-master-databaze`). Do `main` přímo nepiš.
- Od 14. 12. 2026 commituj a pushuj bez ptaní (Thomas: „v pohodě všechny pushuj“). Práci z vedlejší větve po kontrolách sloučit do `main` a pushnout; push do `main` rovnou nasazuje, migraci databáze spouští Thomas ručně.
- Pracovní kopie je mimo iCloud: `~/Projekty/A4M-lead-managment` (klon z GitHubu). Kopie na ploše v iCloudu se nepoužívá; když vzniknou složky s příponou „ 2“, řekni to Thomasovi a nic nemaž.

## Tajemství a osobní údaje

- API klíče, hesla a tokeny nikdy do repozitáře, do dokumentů ani do chatu. Patří jen do tajemství serverové funkce a do GitHub Secrets.
- IČO fyzických osob a telefony jsou osobní údaje. Do repozitáře nepatří žádná ostrá data ani ukázky s reálnými údaji (Excely, výpisy, snímky obrazovky).
- Do logů nepiš telefonní čísla ani těla požadavků.

## Stav projektu

- Krok 2 (master databáze) je postavený. Od 26. 11. 2026 je kód převedený na cloud podle schváleného návrhu: statická aplikace (adapter-static) pro Cloudflare Pages, jedna funkce `api` v Supabase (`supabase/functions/api`, kód v `src/lib/server`), přihlášení přes Supabase Auth s povinným 2FA (TOTP), whitelist e-mailů, RLS bez politik na všech tabulkách, nasazení přes GitHub Actions z větve `main`, migrace ručně s náhledem. Postup a seznam neověřených bodů je v `docs/03-ostry-provoz.md`. Běží na `https://a4m-lead-management.pages.dev` s ostrými daty; `main` je výchozí větev a opravy pro ostrý provoz se do ní odesílají hned (souhlas Thomase 26. 11. 2026).
- Ostrá data nahrává jen Thomas přes Import po přihlášení. V cloudové databázi se smyšlená data nezakládají.
- Místní běh (`npm run dev`) slouží jen k vývoji: bez přihlášení, databáze PGlite v paměti, smyšlená data.
- Excel (import, export IČO, report chyb) se čte i zapisuje v prohlížeči; server vydává jen data po stránkách a export zapisuje do auditu předem.
- Od 26. 11. 2026 navíc: import se sloupcem „Stav z robota“ (ANO / NE / ANO - doplň do Siebelu), třináctý stav `neni_v_siebelu`, obrazovka Lhůty se souborem vrácení statusů a prodloužením o 30 dní. Rozhodnutí jsou v `docs/00-zadani.md`, Změny z 26. 11. 2026.
- Zálohy běží od 26. 11. 2026 (workflow `zalohy.yml`, každou noc, šifrované klíčem Thomase, R2 s jurisdikcí EU, 30 dní); první záloha prošla. Zkouška obnovy ze zálohy zatím neproběhla.
- Od 26. 11. 2026 dále: import se sloupcem Operátor, tabulka rozdílů s volbou Přepsat / Nechat u všech sloupců (výchozí Přepsat), stáří údajů s filtry a ikonou hodin, historie údajů u IČO (`company_changes`).
- Od 30. 11. 2026: dávky na očištění (`cohorts`, `cohort_members`, obrazovka Dávky), import s volbou účelu (`imports.purpose`: database / cleaning / robot_result), soubor na prodloužení za dávku. GitHub se z této relace ovládá přes `gh api` (REST), ne přes MCP nástroje.
- Funkce `api` používá knihovnu `postgres` verze 3. Verze 4 se v Supabase Edge Functions zasekávala na větších odpovědích (požadavek visel 150 s), neaktualizovat bez zkoušky na ostrém prostředí.
- Nepostaveno: plánovač a fronta úloh.
- Rozhodnuto 19. 11. 2026: Supabase na tarifu zdarma, zálohy vlastní a šifrované.
- Zálohy schváleny 19. 11. 2026: noční, šifrované před odesláním (klíč drží jen Thomas), Cloudflare R2 v EU, držení 30 dní.
- Repozitář je veřejný (rozhodnuto 19. 11. 2026). Vše, co se commitne, uvidí kdokoli: jen smyšlená data, žádné reálné vzory souborů, klíče ani zálohy.
- Rozhodnuto 20. 11. 2026 (Změny zadání, návrh oddíly 3.4 a 5.1): záložky Rybníky (Callcentrum / Obchodníci, stavy leadů z Raynetu) a Exekutiva (koše Držet / Plovák / Odvlastnit), z leadů se ukládá jen IČO, fáze, vlastník, zdroj kontaktu a data (stav leadu a ID navíc jako návrh ke schválení), čtení z Raynetu jednou denně (návrh 6:00), aplikace zakládá leady dávky v Raynetu po jednom potvrzení dávky (zařazení do kroku 9 je návrh).
- Od 14. 12. 2026 platí jednoduchý model várek (`docs/00-zadani.md`, Změny z 14. 12. 2026): úvodní obrazovka Várky s upozorněními na lhůty, várka se sestaví filtrem v seznamu IČO, ověří v ARES a CheckMobi, soubor pro robota ve formátu vzoru, výsledek robota přes Import s dnem návratu, ochrana 30 + 30 dní, odebrání z ochrany a statusy u IČO ve várce, soubor statusů. Migrace `0310_simple_model.sql`. Obrazovka Lhůty zrušena. Starší stavy a nastavení zůstávají v datech, v Nastavení jsou schované.
- Od 21. 12. 2026 je úvodní obrazovka Přehled (`src/routes/+page.svelte`, metoda `dashboard.home`): co je potřeba udělat, co se chystá do 30 dní, shrnutí databáze, várky v běhu, poslední události. Várky jsou na `/davky`.
- Od 21. 12. 2026 Raynet: denní načtení (workflow `raynet.yml`, plánovač přes `job_tokens`), statusy a vyřazení u IČO, ve várce ověření operátora po výsledku robota jen pro ANO / doplnit do Siebelu, zakládání leadů várky v Raynetu po jednom potvrzení (`raynet.leadsCreateNext`, vlastník = uživatel API klíče, tedy Thomas; `cohort_members.raynet_lead_id`, migrace 0316) a statistika oslovení (`raynet.cohortOutreach`). Zkouška zápisu jedním leadem prošla 21. 12. 2026.
- CheckMobi potřebuje tajemství `CHECKMOBI_API_KEY` v Supabase (Edge Functions → Secrets).

## Kontroly

Před každým návrhem commitu spusť všechny tři a nech je projít:

- `npm run check` (typy),
- `npm test` (testy; na místní data ve složce `data.nosync/` nesahají),
- `npm run build` (sestavení webu i funkce `api`).

Závislosti instaluj jen skriptem `./scripts/install-deps.sh`, ne příkazem `npm install` (důvod je v `docs/02-lokalni-beh.md`). Nová migrace musí mít číslo vyšší než poslední už zapsaná (Supabase je zapisuje podle pořadí názvů a starší číslo odmítne) a do ostré databáze se zapisuje dřív, než se nasadí kód, který ji potřebuje, pokud to starý kód nerozbije. Každá nová tabulka musí mít v migraci zapnuté RLS bez politik (hlídá to test v `src/lib/server/handler.test.ts`). Kód v `src/lib/server` nesmí importovat moduly Node (kromě `db.ts` a `local-dev.ts`, které do cloudové funkce nejdou).

## Vzhled a ovládání (požadavek Thomase, 20. 11. 2026)

- Aplikace musí být co nejpřívětivější: přehledná, hezká, klidná. Vzor je Raynet, ne „typické AI CRM“.
- Žádná malá tlačítka ani drobné písmo. Ovládací prvky v pohodlné velikosti.
- Co nejméně scrollování a klikání. Co spolu souvisí, je na jedné obrazovce; detail se otevírá vedle seznamu, ne na nové stránce, pokud to jde.
- Žádné výplňové texty, zbytečné ikony, ozdobné karty ani prázdné statistiky. Každý prvek na obrazovce má důvod.
- Před odevzdáním obrazovky ji zkontroluj v prohlížeči na běžné šířce notebooku.
- Směr vzhledu (rozhodnuto 20. 11. 2026): Liquid Glass podle návrhového plátna. Navigace a ovládání jako průsvitné sklo nad čistým neutrálním světle šedým pozadím bez barevných přechodů, co nejblíž vzhledu Apple (upřesněno 20. 11. 2026), data na téměř neprůhledných bílých plochách, aby se dobře četla. Z brandu A4M se přebírají jen barvy a logo; pravidla portálu „ostré rohy, bez stínů“ tady neplatí. Popis aplikace pro návrh vzhledu je v `PRODUCT.md`.
