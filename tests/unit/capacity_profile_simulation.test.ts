import { mkdirSync, writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { recommendNext as baselineNext, type Recommendation as OldRec } from '../../spec/src/decision_engine';
import { recommendNext, repBandFor, type Experience, type Exposure, type Recommendation } from '../../src/domain/decision_engine';
import { fitCapacityProfile } from '../../src/domain/capacityProfile';

type GenModel = 'hyperbolic' | 'brzycki' | 'mayhew';
type Scenario = {
  name: string;
  exerciseId: Exposure['exerciseId'];
  mode: Recommendation['mode'];
  step: number;
  startS: number;
  trueK: number;
  growthPerWeek: number;
  noise?: number;
  effortBias?: number;
  breaks?: boolean;
  problemDose?: boolean;
  shortRest?: boolean;
};

const scenarios: Scenario[] = [
  { name: 'fast-growth-deadlift', exerciseId: 'deadlift', mode: 'heavy', step: 2.5, startS: 130, trueK: 0.035, growthPerWeek: 0.015 },
  { name: 'slow-growth-bench', exerciseId: 'bench_press', mode: 'heavy', step: 2.5, startS: 100, trueK: 0.035, growthPerWeek: 0.005 },
  { name: 'plateau-squat', exerciseId: 'squat', mode: 'heavy', step: 2.5, startS: 120, trueK: 0.035, growthPerWeek: 0 },
  { name: 'declining-squat', exerciseId: 'squat', mode: 'heavy', step: 2.5, startS: 120, trueK: 0.035, growthPerWeek: -0.004 },
  { name: 'low-k-endurance-profile', exerciseId: 'bench_press', mode: 'moderate', step: 2.5, startS: 100, trueK: 0.022, growthPerWeek: 0.006 },
  { name: 'high-k-strength-profile', exerciseId: 'bench_press', mode: 'moderate', step: 2.5, startS: 100, trueK: 0.052, growthPerWeek: 0.006 },
  { name: 'noisy-effort-and-readiness', exerciseId: 'squat', mode: 'heavy', step: 2.5, startS: 110, trueK: 0.035, growthPerWeek: 0.006, noise: 0.04, effortBias: -1 },
  { name: 'detraining-breaks', exerciseId: 'deadlift', mode: 'heavy', step: 5, startS: 140, trueK: 0.035, growthPerWeek: 0.006, breaks: true },
  { name: 'problem-dose', exerciseId: 'squat', mode: 'moderate', step: 2.5, startS: 100, trueK: 0.035, growthPerWeek: 0.006, problemDose: true },
  { name: 'coarse-steps', exerciseId: 'overhead_press', mode: 'heavy', step: 5, startS: 60, trueK: 0.035, growthPerWeek: 0.008 },
  { name: 'short-rest-fatigue', exerciseId: 'squat', mode: 'moderate', step: 2.5, startS: 110, trueK: 0.035, growthPerWeek: 0.005, shortRest: true },
];

function possibleReps(model: GenModel, trueS: number, trueK: number, kg: number): number {
  if (kg <= 0) return 20;
  if (model === 'brzycki') return Math.max(1, Math.floor((1.0278 - kg / trueS) / 0.0278));
  if (model === 'mayhew') {
    const ratio = kg / trueS;
    if (ratio >= 1) return 1;
    const est = Math.log(Math.max(0.01, (ratio - 0.522) / 0.419)) / -0.055;
    return Math.max(1, Math.floor(Number.isFinite(est) ? est : 1));
  }
  return Math.max(1, Math.floor(1 + (trueS / kg - 1) / trueK));
}

function runSim(sc: Scenario, genModel: GenModel, engine: 'baseline' | 'v2.4', expLabel: Experience) {
  const [bandMin, bandMax] = repBandFor(sc.exerciseId, sc.mode);
  const startKg = Math.floor((sc.startS * 0.72) / sc.step) * sc.step;
  const startReps = sc.mode === 'heavy' ? Math.max(bandMin, 4) : bandMin;
  let prev: Recommendation = {
    exerciseId: sc.exerciseId,
    kg: startKg,
    reps: startReps,
    sets: sc.exerciseId === 'deadlift' && sc.mode === 'heavy' ? 2 : 3,
    bandMin,
    bandMax,
    mode: sc.mode,
    state: 'normal',
    reasons: [],
    engineVersion: engine === 'v2.4' ? '2.4.0' : '1.0.0',
    confidence: 'low',
  };
  const history: Exposure[] = [];
  let earlySteps = 0;
  let missedTrials = 0;
  let weightReversals = 0;
  let anchorRollbacks = 0;
  let strategicVariations = 0;
  let safetyViolations = 0;
  let heavyExposures = 0;
  let lastDir = 0;
  let lastKg = startKg;
  const absErrors: number[] = [];
  let inSpan = 0;
  let spanCount = 0;

  for (let week = 0; week < 24; week++) {
    if (sc.breaks && [8, 9, 16, 17].includes(week)) continue;
    for (let sIdx = 0; sIdx < 2; sIdx++) {
      const idx = week * 2 + sIdx;
      const dayNoise = sc.noise ? Math.sin(idx * 5.71) * sc.noise : 0;
      const trueS = sc.startS * (1 + week * sc.growthPerWeek + dayNoise);
      const targets = prev.setTargets ?? Array.from({ length: prev.sets }, () => ({ kg: prev.kg, reps: prev.reps }));
      const setResults = targets.map((t, k) => {
        const kg = t.kg ?? startKg;
        const plannedReps = sc.problemDose && week >= 4 && week < 16 ? Math.min(t.reps, 4) : t.reps;
        const fatigue = Math.min(k, 2) * (sc.shortRest ? 1.2 : 0.6);
        const cap = Math.max(1, Math.floor(possibleReps(genModel, trueS, sc.trueK, kg) - fatigue));
        const actualReps = Math.min(plannedReps, cap);
        const trueRir = Math.max(0, Math.min(5, cap - actualReps));
        const reportedRir = sc.effortBias ? Math.max(0, Math.min(5, trueRir + sc.effortBias)) : trueRir;
        return {
          kind: 'work' as const,
          status: 'done' as const,
          role: 'ordinary' as const,
          plannedKg: kg,
          plannedReps: t.reps,
          actualKg: kg,
          actualReps,
          rir: reportedRir,
          technique: 'controlled' as const,
        };
      });
      if (setResults.some((sr) => sr.actualKg >= trueS * 0.78)) heavyExposures++;
      const whenUtc = new Date(Date.UTC(2026, 0, 1) + (week * 7 + sIdx * 3) * 86_400_000).toISOString();
      const exposure: Exposure = {
        id: `${sc.name}:${genModel}:${engine}:${idx}`,
        exerciseId: sc.exerciseId,
        whenUtc,
        complete: true,
        finished: true,
        plannedSets: targets.length,
        plannedTargetReps: prev.reps,
        bandMax: prev.bandMax,
        shortObservedRest: Boolean(sc.shortRest && idx % 3 === 0),
        attemptBaseline: prev.adaptive?.trialBaseline,
        attempted: prev.adaptive?.attempted,
        symptom: 'none',
        sets: setResults,
      };
      if (prev.adaptive?.attempted && setResults.some((sr) => sr.actualReps < sr.plannedReps)) missedTrials++;
      const hours = history.length ? (Date.parse(whenUtc) - Date.parse(history.at(-1)!.whenUtc)) / 3_600_000 : 72;
      history.push(exposure);
      const args = {
        previous: prev,
        history,
        experience: expLabel,
        increment: sc.step,
        hoursSinceRelevant: hours,
        relevantSymptoms: 'none' as const,
        impactedRegion: Boolean(sc.problemDose),
      };
      const next: Recommendation =
        engine === 'baseline'
          ? baselineNext({ ...args, previous: prev as OldRec })
          : recommendNext({ ...args, allowStrategicVariation: true });

      if (next.kg !== null && (!Number.isFinite(next.kg) || next.kg < 0 || next.kg > 500)) safetyViolations++;
      if (next.setTargets?.some((t) => t.kg !== null && (!Number.isFinite(t.kg) || t.kg < 0 || t.kg > 500))) safetyViolations++;
      if (next.reasons.includes('CAPACITY_SUPPORTED_WEIGHT_STEP')) earlySteps++;
      if (next.reasons.includes('STRATEGIC_VARIATION_PLANNED')) strategicVariations++;
      if (next.reasons.includes('TRIAL_RETURN_TO_CONFIRMED')) anchorRollbacks++;
      const dir = Math.sign((next.kg ?? lastKg) - lastKg);
      if (dir && lastDir && dir !== lastDir) weightReversals++;
      if (dir) lastDir = dir;
      lastKg = next.kg ?? lastKg;

      if (engine === 'v2.4' && idx >= 4) {
        const fit = fitCapacityProfile(history, 'mass');
        if (fit.summary.estimated1RM !== null) {
          absErrors.push(Math.abs(fit.summary.estimated1RM - trueS) / trueS);
          if (fit.summary.heuristicRange) {
            spanCount++;
            if (trueS >= fit.summary.heuristicRange.low && trueS <= fit.summary.heuristicRange.high) inSpan++;
          }
        }
      }
      prev = next;
    }
  }

  return {
    scenario: sc.name,
    genModel,
    engine,
    expLabel,
    earlySteps,
    missedTrials,
    weightReversals,
    anchorRollbacks,
    strategicVariations,
    safetyViolations,
    heavyExposures,
    finalKg: prev.kg,
    meanAbsRelErr1RM: absErrors.length ? +(absErrors.reduce((a, b) => a + b, 0) / absErrors.length).toFixed(4) : null,
    heuristicSpanCoverage: spanCount ? +(inSpan / spanCount).toFixed(3) : null,
  };
}

describe('STYRKA 2.4.0 — 24-veckors multifysiksimulering och erfarenhetsinvarians', () => {
  it('jämför v2.4 mot fryst referensmotor över 3 generativa modeller och 11 scenarier', () => {
    const models: GenModel[] = ['hyperbolic', 'brzycki', 'mayhew'];
    const results = models.flatMap((m) =>
      scenarios.flatMap((sc) => [
        runSim(sc, m, 'baseline', 'intermediate'),
        runSim(sc, m, 'v2.4', 'novice'),
        runSim(sc, m, 'v2.4', 'experienced'),
      ]),
    );

    const v24Novice = results.filter((r) => r.engine === 'v2.4' && r.expLabel === 'novice');
    const v24Exp = results.filter((r) => r.engine === 'v2.4' && r.expLabel === 'experienced');
    expect(v24Novice.map(({ expLabel: _a, ...rest }) => { void _a; return rest; })).toEqual(
      v24Exp.map(({ expLabel: _b, ...rest }) => { void _b; return rest; }),
    );
    expect(v24Novice.every((r) => r.safetyViolations === 0)).toBe(true);

    const deadliftEarly = v24Novice.filter((r) => r.scenario === 'fast-growth-deadlift').reduce((n, r) => n + r.earlySteps, 0);
    expect(deadliftEarly).toBeGreaterThan(0);

    mkdirSync('docs/evidence/adaptive-capacity-2026-12-23', { recursive: true });
    const summary = {
      generatedAt: '2026-12-23',
      weeks: 24,
      generativeModels: models,
      scenarios: scenarios.length,
      experienceInvariant: true,
      safetyViolationsV24: v24Novice.reduce((n, r) => n + r.safetyViolations, 0),
      totalEarlyStepsV24: v24Novice.reduce((n, r) => n + r.earlySteps, 0),
      totalStrategicVariationsV24: v24Novice.reduce((n, r) => n + r.strategicVariations, 0),
      totalAnchorRollbacksV24: v24Novice.reduce((n, r) => n + r.anchorRollbacks, 0),
      meanRelError1RM: +(v24Novice.flatMap((r) => r.meanAbsRelErr1RM === null ? [] : [r.meanAbsRelErr1RM]).reduce((a, b, _, arr) => a + b / arr.length, 0)).toFixed(4),
      meanHeuristicSpanCoverage: +(v24Novice.flatMap((r) => r.heuristicSpanCoverage === null ? [] : [r.heuristicSpanCoverage]).reduce((a, b, _, arr) => a + b / arr.length, 0)).toFixed(3),
      limitation: 'Syntetiska styrkebanan är exogent förutbestämd (oberoende av rekommendationerna). Simuleringen utvärderar beslutsbeteende, säkerhet, erfarenhetsinvarians och skattningsfel — INTE fysiologisk orsakseffekt.',
      results,
    };
    writeFileSync('docs/evidence/adaptive-capacity-2026-12-23/simulation.json', JSON.stringify(summary, null, 2) + '\n');
  }, 60_000);
});
