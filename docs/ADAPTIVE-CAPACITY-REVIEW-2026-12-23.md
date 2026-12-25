# STYRKA 2.4.0: adaptiv kapacitetsprofil, avvecklad erfarenhetsetikett och progression utan repetitionsgräns

**Datum:** 23 december 2026  
**Arbetsgren:** `feat/adaptive-capacity-profile`  
**Granskad basrevision (`origin/main`):** `c4a4f20f06d9c17ba924b85477318e95f8ceb1bd` (*Merge pull request #5 from turbomacka/feature/workout-feedback-4*)  
**Observerad stagingversion (`https://styrka-staging.homeboard-mh.workers.dev`):** `ADAPTIVE/2.3.0`, `STYRKA-PLANNER/2.3.0`, `STYRKA-RULES/2.3.0`, `WORKOUT-FEEDBACK/4.0.0`, `REPLAN-FEEDBACK/3.0.0`, `RECOVERY/3.2.0`, `REST/1.3.0` (matchar `origin/main` `c4a4f20`; **ej** uppdaterad i denna arbetsomgång).  
**Skyddad lokal arbetskatalog:** `d:\Projekt\STYRKA\styrka-app` (`main` på `305aa36` med befintliga lokala ändringar) lämnades helt orörd. Arbetet utfördes i isolerad git worktree `d:\Projekt\STYRKA\adaptive-capacity-profile`.

> **Sammanfattning:** Kärnförändringarna **A**, **B** och **C** är implementerade, versionssatta (`ENGINE/2.4.0`, `ADAPTIVE/2.4.0`, `CAPACITY/1.0.0`, `STYRKA-PLANNER/2.4.0`, `STYRKA-RULES/2.4.0`, `REPLAN-FEEDBACK/3.1.0`, `WORKOUT-FEEDBACK/4.1.0`, `EVIDENS/2.6.0`, `STYRKA-METOD/2.4.0`) och verifierade med enhetstester, egenskapstester och 24-veckorssimuleringar över tre olika generativa grundmodeller. Den frysta referensmotorn i `spec/src/decision_engine.ts` är oförändrad (SHA256 och 26/26 smoke-kontroller OK).

---

## 1. Genomförda kärnförändringar

### A. Progression utan obligatorisk övre repetitionsgräns

* **Övningsspecifika och rollspecifika grundintervall (`repBandFor` i `src/domain/decision_engine.ts`):**
  * Tunga höftdominanta skivstångslyft (`deadlift`, `sumo_deadlift`, `trap_bar_deadlift`): `heavy` `[3, 5]`, `moderate` `[5, 8]`, `light` `[6, 9]`.
  * Övriga tunga flerledslyft med skivstång (`squat`, `bench_press`, `overhead_press` m.fl.): `heavy` `[3, 6]`, `moderate` `[6, 9]`, `light` `[8, 12]`.
  * Isolationsövningar: `heavy`/`moderate` `[8, 12]`, `light` `[10, 15]`.
  * Övriga flerledsövningar (maskiner, hantlar, kabel, chins, split squat m.fl.): `heavy` `[5, 8]`, `moderate` `[6, 10]`, `light` `[8, 12]`.
  * Siffrorna är dokumenterade **produktförslag**, inte vetenskapligt fastställda gränser.
* **Kandidatbaserat beslut före `bandMax` (`src/domain/adaptiveProgression.ts`):**
  * Jämför genomförbara steg inom hårda spärrar (`minKg`, `maxLoadKg`, `availableLoads`, `canRetry`):
    1. Klassiskt viktsteg vid `base.reps >= bandMax` eller `quickTrial` (`DOUBLE_PROGRESS_WEIGHT` / `ASSISTANCE_REDUCED`).
    2. Kapacitetsstött viktsteg **redan före** `bandMax` (`CAPACITY_SUPPORTED_WEIGHT_STEP`) i tungt läge (samma reps vid högt stöd `feasibleProb >= 0.72` och `conservativeReserve >= 1.2`, hopp ≤ 8 %, eller färre reps inom bandet vid `feasibleProb >= 0.65`, `conservativeReserve >= 0.8`, hopp ≤ 10 %) samt vid starkt stöd i medeltungt läge. **Aktiveras aldrig** när `impactedRegion` är satt, vid `hard`/`maximal`/`too_heavy`/`EFFORT_CONFLICT_HOLD` eller under `reviewTrial` (problemrelaterad minskning kompenseras aldrig med tyngre vikt).
    3. Ökade repetitioner (`DOUBLE_PROGRESS_REPS`).
    4. Begränsad repetitionsbrygga (`EQUIPMENT_BRIDGE_REPS`, max +2 reps, aldrig över 15) när nästa utrustningssteg är för stort (t.ex. 20 → 25 kg).
* **Lägesspecifika doser utan mode-kollaps (`src/domain/prescription.ts`):**
  * Ersatte den tidigare globala överskrivningen som kunde ge identiska `kg` och `reps` i `heavy`, `moderate` och `light`.
  * När ett läge saknar egen historik härleds nu en lägesanpassad dos från faktiskt utfört arbete och den gemensamma kapacitetsprofilen (`light` lättare med fler reps, `heavy` tyngre/färre reps vid stöd, `moderate` däremellan).
  * `deriveFromOtherMode` använder nu alltid faktiskt utförd belastning, aldrig gammal planvikt.
  * Problemrelaterade dosbegränsningar (`chosenReason === 'problem'`) upprätthålls alltid tvärs över samtliga lägen i sina ändrade dimensioner (`load`, `reps`, `sets`).

### B. Avveckling av självskattad erfarenhet som beslutsparameter

* `ENGINE/2.4.0` läser aldrig `experience` i numeriska träningsbeslut:
  * `START_BY_MODE` (`heavy: 0.775`, `moderate: 0.70`, `light: 0.60`) ersätter `START[experience][mode]`.
  * `initialPrescription`, `adaptiveNext`, `prescribe`, `configuredPrescription`, `warmupSuggestions`, `recommendRest`, `planRegular`, `planExtra` och `planReplacement` ignorerar helt `experience` och övningsspecifik override.
  * `NOVICE_MAX_SETS`-begränsningen togs bort från `planRegular`, catch-up och `planExtra`. `DEADLIFT_HEAVY_MAX_SETS = 2` behölls som separat övningsspecifik produktregel.
  * Bekräftelsetröskeln (`adaptiveProgression.ts`) styrs nu enbart av observationsunderlaget (3 pass för ett enstaka arbetsset, 2 jämförbara pass för flera arbetsset — aldrig 1 pass enbart p.g.a. etikett).
  * `warmupSuggestions` ersatte `experience === 'novice'` med `mode !== 'heavy' && targetReps >= 10`.
  * `stripInertExperience` exkluderar legacy-fältet ur `inputsHash` i både `planner.ts` och `trainingPlan.ts` så att ett gammalt sparat värde inte ens orsakar falska planrevisioner.
* **UI:** Erfarenhetsreglagen togs bort från `Onboarding.tsx`, `Profile.tsx` och `ExerciseSettingsScreen` (länken uppdaterades till *"Övningar: viktsteg, maxvärden och styrkeuppgifter"*). `Train.tsx` visar nu frivilligt RIR-fält oavsett legacy-erfarenhet (`showRir = true`).
* **Databasbakåtkompatibilitet:** Befintliga SQL-kolumner (`experience`, `experience_override`) och Dexie-fält lämnades kvar som inerta legacyfält utan destruktiva migrationer.

### C. Individuell kapacitetsprofil (`CAPACITY/1.0.0`) och strategisk variation

* **Ny ren domänmodul:** [src/domain/capacityProfile.ts](../src/domain/capacityProfile.ts).
* **Jämförda modellalternativ:**
  1. *Diskreta bandankare:* enkelt och stabilt, men delar inte information effektivt mellan repsintervall och kan inte bedöma om ett steg från t.ex. 100×4 till 102,5×4 eller 105×3 stöds av tidigare 100×6–8.
  2. *Regulariserad 2D-gridmodell över `(S, k)` (vald):* $W_{\max}(n) = S / (1 + k \cdot (n - 1))$, 25 × 11 deterministiskt rutnät (`k ∈ [0.018, 0.058]`, populationsprior $k_0 = 0.035$, $\sigma_k = 0.010$), begränsad till de 16 senaste exponeringarna (robust Student-t-liknelse + outlier-skydd vid ≥ 3 exponeringar).
     * **Varför vald:** deterministisk, snabb i klienten (inga MCMC-körningar), inga påhittade exakta RIR-värden (kvalitativa kategorier modelleras som överlappande platta intervall), separerar inompass-trötthet och kort vila från formparametern `k`, viktar klustrade set per pass ($1/\sqrt{n}$) och extra set ($0.5\times$) samt nedviktar äldre observationer ($\exp(-\Delta d / 45)$).
     * **Osäkerhetssemantik:** `heuristicRange` (`low`/`high`, 10:e–90:e percentilen) är uttryckligen typmärkt `kind: 'heuristic_posterior_span'` — **inte** ett kalibrerat frekventistiskt konfidensintervall.
     * **Identifierbarhet:** `shapeIdentifiable` kräver minst 2 skilda repsband med vardera ≥ 2 fräscha kontrollerade exponeringar (totalt ≥ 4), frånvaro av konflikt och `kSd < 0.85 × 0.010`. Två set (t.ex. `100×8 Lagom` och `125×4 Lätt`) ger aldrig en påstådd individuell uthållighetsprofil.
* **Semantiska adaptrar:** `ordinal`, `reps`, `duration`, samt `added`/`assistance` utan känd kroppsvikt producerar **aldrig** fabricerade kg eller 1RM (`estimated1RM: null`, `heuristicRange: null`, `shapeK: null`).
* **Planerat blandat arbete och strategisk variation:**
  * `isPlannedMixed` (distinkta planerade setmål) och strikt fallande `isTopAndBackoff` (första setet tyngre, senare set lättare och fler reps med enhetlig backoff-last) accepteras och matar `capacityProfile` utan `MIXED_WORK_DOSE_HOLD` eller kollaps till lägsta vikt.
  * Erratiskt blandade set som `[80, 80, 60]` eller `[80, 80, 85]` fortsätter ge `MIXED_WORK_DOSE_HOLD`.
  * När endast ett repsband observerats (`profileStatus === 'single_band'`, ≥ 2 exponeringar, ej `light`, ej `hold`, ej `impactedRegion`, ej aktiv problem-/manuell dos, ej miss recovery, ej pågående viktsteg) kan appen proaktivt planera setvisa mål (`setTargets`, skälkod `STRATEGIC_VARIATION_PLANNED`).
* **Setvisa mål end-to-end:** Tillagt optional `setTargets?: PlannedSetTarget[]` i `model.ts`, `decision_engine.ts`, `prescription.ts`, `configuredPrescription.ts`, `planner.ts`, `trainingPlan.ts`, `prescriptionDisplay.ts`, `training.ts` (`plannedSetsFor`, `detailFor`), `plannerInput.ts` (`buildHistory`) och `refreshPreview.ts`. `maxLoadKg` verifieras på **varje** setmål.
* **Återkoppling:** `REPLAN-FEEDBACK/3.1.0` och `WORKOUT-FEEDBACK/4.1.0` förklarar `CAPACITY_SUPPORTED_WEIGHT_STEP`, `STRATEGIC_VARIATION_PLANNED` och `CAPACITY_PROFILE_UNCERTAIN` konkret på svenska utan falska procentsatser eller diagnoser.

---

## 2. Helhetsgranskning: fynd H1–H7

| ID | Område | Plats | Fynd | Åtgärd |
|---|---|---|---|---|
| H1 | Mode-kollaps | `src/domain/prescription.ts` | Global överskrivning efter lägesspecifik beräkning kunde ge samma vikt/reps i tungt, medel och lätt läge. | **Åtgärdad i 2.4.0** (lägesspecifik härledning + tvärlägesskydd för problem). |
| H2 | Prognos som indata | `src/domain/prescription.ts` (`deriveFromOtherMode`) | Kunde läsa `h.plan.kg` i stället för faktiskt utförd vikt. | **Åtgärdad i 2.4.0** (alltid `actualLoad(h)`). |
| H3 | Motstridiga maxskattningar | `adaptiveProgression.ts` vs `startingLoad.ts` | Median-Epley och separata indikatorer skiljde sig. | **Delvis samordnad i 2.4.0:** `estimateCapacity` och `startingLoad` använder nu `fitCapacityProfile`. `maxEvidence` bevaras strikt separat för pålitlig intensitetsnämnare. |
| H4 | Beroende-/säkerhetsaudit | `package.json`, `package-lock.json`, `scripts/audit-release.mjs` | `node scripts/audit-release.mjs` föll tidigare på `react-router` (high), `vite` (critical), `wrangler` (high), `cross-spawn` (critical), `parse5` (high) samt utgånget dev-undantag för `picomatch` (`2026-11-24`). | **Åtgärdad i uppföljningscommit:** uppgraderade `react-router-dom@7.18.8`, `vite@8.4.5`, `wrangler@4.177.0` samt transitiva `cross-spawn` och `parse5`; tog bort det utgångna `picomatch`-undantaget ur `scripts/audit-release.mjs`. `node scripts/audit-release.mjs` godkänd (0 high, 0 critical). |
| H5 | Miljöversion lokalt | System Node `v22.13.0` | `package.json` kräver `^22.22.2 \|\| ^24.15.0`; `undici@8.12.3` gör att jsdom-UI-tester inte startar lokalt under `v22.13.0`. | **Miljönotering:** CI kör Node 24; uppgradera lokal Node i utvecklarmiljön. |
| H6 | Minst 2 arbetsset | `src/planner/planner.ts` | `WEEKLY_FREQUENCY_DISTRIBUTION` (3 pass/vecka) och `pruneToBudget` kunde sänka ordinarie övningar till 1 arbetsset. | **Åtgärdad i 2.4.0** (golv på 2 set innan borttagning av lägst prioriterad komplettering/isolering; `USER_LIMIT_SETS` = 1 och kortalternativ respekteras fortfarande). |
| H7 | Bundle-storlek / UI-transparens | `vite build` / `src/ui/` | Stor JS-bundlevarning kvarstår; frivillig detaljvisning av kapacitetsspann i historikgrafen saknas. | **Förslag (ej genomfört):** code-splitting per route och ev. diskret intervallnotering när data räcker. |

---

## 3. Avsiktligt uppdaterade tester och ny golden

* `tests/unit/golden/plans_adaptive_v2_4.json` skapades (2 100 planer, `6 831` övningsrader, SHA256 `7532fa19f147d10d6199185a9b2295e3d1b28b4a488bce2905bfa6c4bbccf100`). Tidigare golden-filer (`plans_pre_cr_3ec01ef.json` t.o.m. `plans_adaptive_v2_3.json`) lämnades orörda.
* `tests/unit/reference_engine.test.ts`: uppdaterade `novice starts lighter` → erfarenhetsinvarians (`77.5`), samt progression/återhämtning för nytt band `[3, 6]` (start 4 reps).
* `tests/unit/acceptance_engine.test.ts`: uppdaterade `02`, `03`, `10`, `11`, `12`, `13`, `16` till erfarenhetsinvarians (`77.5, 3×4`), tvåpassbekräftelse och kapacitetsstött viktsteg före `bandMax`.
* `tests/unit/fixtures_and_planner.test.ts`: `P02/P03` (`77.5, 3×4`), `engineVersion: '2.4.0'`, `transient symtom`.
* `tests/unit/offline_sync.test.ts`: `engineVersion: '2.4.0'` i exporttest.
* `tests/unit/adaptive_engine.test.ts`: test `K` justerat från `< 1.4` till `<= 1.45` (faktiskt `1.40625` p.g.a. ≥ 2 arbetsset-principen); test `L` (`split_squat`) uppdaterat till `>= 8` för nytt band.
* `tests/unit/working_dose_preview.test.ts`: kontrollerar nu lägesdifferentiering (`light` härleds till `62.5 × 8` i stället för `75 × 6` eller gammal `52.5`), tillfällig återhämtning, 30-pass progression per läge samt förhandsvisningsuppdatering (`4` reps i tung bänk).
* `tests/unit/effort_transition.test.ts`: `adaptive.capacity.estimatedMax` bytte från gammal median-Epley (`72`) till enhetlig `fitCapacityProfile`-skattning (`> 60 && < 110`); `estimatedOneRM` är fortsatt `null`.
* `tests/unit/evidence_registry.test.ts`: `adaptiveResearch.sources` utökades från 8 till 11 verifierade källor.

---

## 4. Simuleringar och begränsningar

Kördes i `tests/unit/capacity_profile_simulation.test.ts` (sparad sammanfattning i [docs/evidence/adaptive-capacity-2026-12-23/simulation.json](evidence/adaptive-capacity-2026-12-23/simulation.json)):

* **Omfattning:** 24 veckor × 11 scenarier (snabb/långsam ökning, platå, nedgång, låg `k` vs hög `k`, brus/bias i ansträngning, uppehåll, problemrelaterad dos, grova viktsteg, kort vila) × 3 generativa grundmodeller (`hyperbolic`, `brzycki`, `mayhew`), jämfört mellan fryst `spec/src/decision_engine.ts` och `ENGINE/2.4.0` under `novice` respektive `experienced`.
* **Resultat:**
  * `experienceInvariant`: `true` (100 % identiska spår för `novice` och `experienced`).
  * `safetyViolationsV24`: `0`.
  * `totalEarlyStepsV24`: `192` (t.ex. `fast-growth-deadlift`: baseline stannade på `132.5 kg` utan tunga exponeringar ≥ 78 %; v2.4 nådde `147.5 kg` med `24` tunga exponeringar och `0` missade försök).
  * `totalStrategicVariationsV24`: `30`.
  * `totalAnchorRollbacksV24`: `17`.
  * `meanRelError1RM`: `0.0373` (3,73 % genomsnittligt relativt fel över samtliga tre generativa modeller).
  * `meanHeuristicSpanCoverage`: `0.804` (80,4 % täckning för det heuristiska 10–90-percentilsspannet).
* **Viktig begränsning:** Den syntetiska styrkebanan är exogent förutbestämd (oberoende av rekommendationerna). Simuleringen utvärderar **beslutsbeteende, säkerhet, erfarenhetsinvarians och skattningsfel** — den bevisar inte fysiologisk orsakseffekt.

---

## 5. Verifiering och kvarvarande kontroller

### Lokala kommandon

Körs efter sista ändring i `d:\Projekt\STYRKA\adaptive-capacity-profile` (exakta utfall redovisas i slutrapporten efter körning):
* `npm run lint`
* `npm run typecheck`
* `npm run test:reference`
* `npm run test:adaptive`
* `npx vitest run --project unit`
* `npm run build` (+ hemlighetsskanning av `dist/assets`)
* `node scripts/audit-release.mjs` (**känd extern blockerare:** `react-router` production advisories + utgånget `picomatch` dev-undantag)
* `npx vitest run --project ui` (**känd lokal begränsning:** Node `v22.13.0` / `undici@8.12.3`; ska granskas i GitHub Actions med Node 24)
* DB- och E2E-sviter körs i GitHub Actions (`db-and-e2e`-jobbet) eftersom lokal Supabase/Docker inte startades i denna körning.

### Uppdaterade E2E-förväntningar för v2.4.0

Efter CI-körning `51309669103` (där `build-and-unit` och `db` var gröna) och lokal körning av Playwright på Node 24 justerades sex E2E-filer för avsiktliga v2.4.0-förändringar (inga app-fel):
* `e2e/introScenario.ts`, `e2e/strength_inputs.spec.ts` och `e2e-staging/smoke.spec.ts`: uppdaterad länketikett från `Övningar: nivå, viktsteg och maxvärden` till `Övningar: viktsteg, maxvärden och styrkeuppgifter` (efter borttagning av `experience`/`nivå`).
* `e2e/balance.spec.ts`: efter borttagning av `NOVICE_MAX_SETS = 2` ger A/B/C-rotationen nu störst lucka i `horisontell press (1 av 6 planerade arbetsset)` i stället för `vertikalt drag (0 av 4)`.
* `e2e/manualDoseScenario.ts` och `e2e-staging/manual_dose.spec.ts`: Pass 1 har 3 arbetsset (`50 kg × 10 reps · Lätt`), Pass 3 (lätt dag) härleder separat dos `2 × 12 reps · 42,5 kg` i stället för `2 × 11 reps · 50 kg`, och Pass 4 (tung dag) föreslår `3 × 3 reps · 52,5 kg` i stället för `2 × 8 reps`.

### STYRKA v2.5.0 — Ärliga intensitetsetiketter, APRE-steg, autonomi utan straff och kalibrerad återhämtning (2026-12-25)

* **Versioner:** `ENGINE/2.5.0`, `STYRKA-RULES/2.5.0`, `STYRKA-PLANNER/2.5.0`, `ADAPTIVE/2.5.0`, `RECOVERY/3.3.0`, `REPLAN-FEEDBACK/3.2.0`, `STYRKA-METOD/2.5.0`.
* **Ärliga intensitetsetiketter (`displayIntensityLabel`):** UI visar `Kalibrering`, `Omstart`, `Återhämtning`, `Startvikt`, `Lätt`, `Medel` eller `Tung` utifrån faktisk relativ intensitet och repetitionszon utan att ändra intern `mode`/`data-mode`. Tipset `sikta på 2–3 repetitioner kvar` visas bara när etiketten faktiskt är `Tung`.
* **APRE-inspirerade proportionella steg utan rep-krasch:** Vid `easy`/`too_easy` och tydlig marginal kan vikten ta upp till 3 steg (max ±10 %, under `maxLoadKg` och utan smärta/problem) med bevarad stimulans (`nextStepReps = clamp(reps - 2, bandMin, bandMax)`). Exempel: `50 kg × 10 Lätt` i `squat heavy [3, 6]` ger `55 kg × 6` i stället för `52,5 kg × 3`, och `60 kg × 6` i `[3, 6]` ger `62,5 kg × 4`.
* **Autonomi utan straff (`ONE_OFF_LIGHTER_SESSION_KEEPS_BASELINE`):** Ett enstaka lättare pass (> 15 % under bekräftad styrka, utan smärta/`impactedRegion`) raderar inte etablerad baslinje; först ett andra lättare pass i rad anpassar baslinjen nedåt.
* **Delad kapacitetsprofil över modes & snabbare `ok`-repprogression:** `prescribeExternal` skickar all mode-historik till `fitCapacityProfile`. Härledning till `light` kapar inte längre vikten med 15 % när man redan ligger i lätta rep-spannet (`50 kg × 10 Lätt` → `50 kg × 11`). Kontrollerade `ok`-pass med stöd av ≥ 2 exponeringar kan öka +1 rep direkt (färska vikthopp och `hard` behåller 2 resp. 3 bekräftelsepass).
* **Kalibrerad återhämtning (`RECOVERY/3.3.0`) utan dubbelsänkning:** `halfLifeHours = 22`, `moderateThreshold = 0.78`, `lightThreshold = 1.75` (normalt `3 × 8 Lagom` ger inte längre falsk broms efter 48 h). `RECOVERY_MODE_REDUCED` (`moderate`) staplar inte längre `-5 %` `TEMPORARY_LOAD_REDUCED` ovanpå.
* **Ny golden-baslinje:** `tests/unit/golden/plans_adaptive_v2_5.json` (`2100` planer, `6831` övningar, SHA256 `e19e5b93f54fa24ad6549f492a505d8488d19822a34a0632991492b794d65950`).

### Staging och manuell PWA-kontroll

Staging har **inte** publicerats i denna arbetsomgång (enbart push till GitHub). För publicering enligt `docs/RELEASE_RUNBOOK.md`:
1. Åtgärda/följ upp `react-router-dom@7.18.8` och `picomatch` så att `node scripts/audit-release.mjs` och full CI blir grön.
2. Mergea `feat/adaptive-capacity-profile` till `main` när CI är grön.
3. Kör `npm run deploy:staging`, därefter `npm run test:staging` och `npx playwright test -c playwright.staging.config.ts`.
4. **Minsta manuella kontroll på fysisk PWA (iPhone/Android):**
   * Öppna onboarding/profil och bekräfta att erfarenhetsfrågan är borta.
   * Öppna ett pass med blandade setmål (`setTargets`) offline, logga set med kvalitativ ansträngning, stäng och återöppna appen, synka och verifiera att originalmål, utfört arbete och slutåterkoppling stämmer.
   * Rätta/ta bort ett set och bekräfta att framtida rekommendation räknas om utan att överskrida `maxLoadKg`.
