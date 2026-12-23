import { afterEach, describe, expect, it } from 'vitest';
import {
  initialPrescription,
  recommendNext,
  repBandFor,
  type Experience,
  type Exposure,
  type Recommendation,
} from '../../src/domain/decision_engine';
import { adaptiveNext } from '../../src/domain/adaptiveProgression';
import { fitCapacityProfile, predictFeasibility } from '../../src/domain/capacityProfile';
import { prescribe } from '../../src/domain/prescription';
import { configuredPrescription } from '../../src/domain/configuredPrescription';
import { warmupSuggestions } from '../../src/domain/warmupPolicy';
import { recommendRest } from '../../src/domain/restPolicy';
import { prescriptionText } from '../../src/domain/prescriptionDisplay';
import { comparisonKey, defaultConfiguration, trainingPreferences } from '../../src/domain/trainingFlow';
import { planExtra, planRegular, planReplacement } from '../../src/planner/planner';
import { ALL_ESTIMATES, NOW, est, hoursBefore, input, performed, plan, rule, sets } from './helpers';
import { harness, onboard, type Harness } from './appHarness';
import { finishSession, previewNext, recordPerformance, reopenSession, startSession } from '../../src/application/training';
import { deleteTrainingSet } from '../../src/application/workout';
import { compareSessionRecommendations } from '../../src/application/replanningFeedback';
import { savedWorkoutFeedback } from '../../src/application/workoutFeedback';
import { buildHistory } from '../../src/application/plannerInput';

const mkExp = (
  exerciseId: Exposure['exerciseId'],
  day: number,
  planned: Array<{ kg: number; reps: number }>,
  actual: Array<{ kg: number; reps: number; rir?: number | null; effort?: Exposure['sets'][number]['effort']; technique?: Exposure['sets'][number]['technique']; role?: 'ordinary' | 'extra' }>,
  over: Partial<Exposure> = {},
): Exposure => ({
  id: `${exerciseId}:${day}`,
  exerciseId,
  whenUtc: `2026-11-${String(day).padStart(2, '0')}T12:00:00.000Z`,
  complete: true,
  plannedSets: planned.length,
  plannedTargetReps: planned[0].reps,
  bandMax: Math.max(...planned.map((p) => p.reps)) + 1,
  symptom: 'none',
  sets: actual.map((a, i) => ({
    kind: 'work' as const,
    status: 'done' as const,
    role: a.role ?? 'ordinary',
    plannedKg: planned[Math.min(i, planned.length - 1)].kg,
    plannedReps: planned[Math.min(i, planned.length - 1)].reps,
    actualKg: a.kg,
    actualReps: a.reps,
    rir: a.rir === undefined ? 2 : a.rir,
    effort: a.effort ?? null,
    technique: a.technique ?? 'controlled',
  })),
  ...over,
});

describe('STYRKA 2.4.0 — Kärnförändring A: progression utan obligatorisk repetitionsgräns', () => {
  it('ökar vikt i marklyft vid 100 kg × 4 med god marginal utan att kräva 8 reps', () => {
    const prev: Recommendation = {
      exerciseId: 'deadlift',
      kg: 100,
      reps: 4,
      sets: 2,
      bandMin: 3,
      bandMax: 5,
      mode: 'heavy',
      state: 'normal',
      reasons: [],
      engineVersion: '2.4.0',
      confidence: 'low',
    };
    const history = [
      mkExp('deadlift', 1, [{ kg: 100, reps: 4 }, { kg: 100, reps: 4 }], [{ kg: 100, reps: 4, rir: 2, effort: 'ok' }, { kg: 100, reps: 4, rir: 2, effort: 'ok' }]),
      mkExp('deadlift', 5, [{ kg: 100, reps: 4 }, { kg: 100, reps: 4 }], [{ kg: 100, reps: 4, rir: 2, effort: 'ok' }, { kg: 100, reps: 4, rir: 2, effort: 'ok' }]),
    ];
    const next = recommendNext({
      previous: prev,
      history,
      increment: 2.5,
      hoursSinceRelevant: 96,
      relevantSymptoms: 'none',
      impactedRegion: false,
    });
    expect(next.kg).toBe(102.5);
    expect(next.reps).toBeLessThanOrEqual(4);
    expect(next.reasons[0]).toBe('CAPACITY_SUPPORTED_WEIGHT_STEP');
  });

  it('skiljer på grundintervall för tunga marklyft, knäböj/bänk och isolering', () => {
    expect(repBandFor('deadlift', 'heavy')).toEqual([3, 5]);
    expect(repBandFor('squat', 'heavy')).toEqual([3, 6]);
    expect(repBandFor('bench_press', 'heavy')).toEqual([3, 6]);
    expect(repBandFor('biceps_curl', 'moderate')).toEqual([8, 12]);
  });

  it('behåller repetitionsbrygga när utrustningssteget är för stort (20 → 25 kg)', () => {
    const prev: Recommendation = {
      exerciseId: 'overhead_press',
      kg: 20,
      reps: 6,
      sets: 3,
      bandMin: 3,
      bandMax: 6,
      mode: 'heavy',
      state: 'normal',
      reasons: [],
      engineVersion: '2.4.0',
      confidence: 'low',
    };
    const history = [
      mkExp('overhead_press', 1, [{ kg: 20, reps: 6 }, { kg: 20, reps: 6 }, { kg: 20, reps: 6 }], [{ kg: 20, reps: 6, rir: 2 }, { kg: 20, reps: 6, rir: 2 }, { kg: 20, reps: 6, rir: 2 }]),
      mkExp('overhead_press', 4, [{ kg: 20, reps: 6 }, { kg: 20, reps: 6 }, { kg: 20, reps: 6 }], [{ kg: 20, reps: 6, rir: 2 }, { kg: 20, reps: 6, rir: 2 }, { kg: 20, reps: 6, rir: 2 }]),
    ];
    const next = adaptiveNext({ previous: prev, history, increment: 5, impactedRegion: false });
    expect(next.kg).toBe(20);
    expect(next.reps).toBe(7);
    expect(next.reasons[0]).toBe('EQUIPMENT_BRIDGE_REPS');
  });

  it('ger meningsfullt olika doser mellan tungt, medel och lätt läge från samma utförda historik', () => {
    const h = [
      performed('bench_press', hoursBefore(NOW, 144), { kg: 80, reps: 6, sets: 3, mode: 'moderate', bandMin: 6, bandMax: 9 }, sets(3, { kg: 80, reps: 6, plannedReps: 6, rir: 2, perceivedEffort: 'ok' })),
      performed('bench_press', hoursBefore(NOW, 72), { kg: 80, reps: 6, sets: 3, mode: 'moderate', bandMin: 6, bandMax: 9 }, sets(3, { kg: 80, reps: 6, plannedReps: 6, rir: 2, perceivedEffort: 'ok' })),
    ];
    const common = {
      exerciseId: 'bench_press' as const,
      sets: 3,
      role: 'main' as const,
      settings: est('bench_press', 110),
      history: h,
      gate: { hoursSinceRelevant: 72, relevantSymptoms: 'none' as const, impactedRegion: false },
      bodyweightKg: null,
      allowStrategicVariation: false,
      nowUtc: NOW,
    };
    const heavy = prescribe({ ...common, mode: 'heavy' });
    const moderate = prescribe({ ...common, mode: 'moderate' });
    const light = prescribe({ ...common, mode: 'light' });
    expect(heavy.reps).toBeLessThan(moderate.reps);
    expect(light.reps).toBeGreaterThanOrEqual(moderate.reps);
    expect(light.kg!).toBeLessThan(moderate.kg!);
    expect(heavy.kg!).toBeGreaterThanOrEqual(moderate.kg!);
  });

  it('höjer aldrig vikt vid maxansträngning, konflikt eller aktiv problemrelaterad dosminskning', () => {
    const prev: Recommendation = { exerciseId: 'deadlift', kg: 100, reps: 4, sets: 2, bandMin: 3, bandMax: 5, mode: 'heavy', state: 'normal', reasons: [], engineVersion: '2.4.0', confidence: 'low' };
    const maxH = [
      mkExp('deadlift', 1, [{ kg: 100, reps: 4 }, { kg: 100, reps: 4 }], [{ kg: 100, reps: 4, rir: null, effort: 'maximal' }, { kg: 100, reps: 4, rir: null, effort: 'maximal' }]),
      mkExp('deadlift', 4, [{ kg: 100, reps: 4 }, { kg: 100, reps: 4 }], [{ kg: 100, reps: 4, rir: null, effort: 'maximal' }, { kg: 100, reps: 4, rir: null, effort: 'maximal' }]),
    ];
    expect(adaptiveNext({ previous: prev, history: maxH, increment: 2.5, impactedRegion: false }).kg).toBe(100);
    const conflictH = [
      mkExp('deadlift', 1, [{ kg: 100, reps: 4 }, { kg: 100, reps: 4 }], [{ kg: 100, reps: 4, rir: 0, effort: 'easy' }, { kg: 100, reps: 4, rir: 0, effort: 'easy' }]),
    ];
    expect(adaptiveNext({ previous: prev, history: conflictH, increment: 2.5, impactedRegion: false }).reasons).toContain('EFFORT_CONFLICT_HOLD');
    const problemH = [
      mkExp('deadlift', 1, [{ kg: 100, reps: 6 }, { kg: 100, reps: 6 }], [{ kg: 100, reps: 4, rir: 2 }, { kg: 100, reps: 4, rir: 2 }]),
    ];
    const probRes = adaptiveNext({ previous: { ...prev, reps: 6, bandMax: 6 }, history: problemH, increment: 2.5, impactedRegion: true });
    expect(probRes.kg).toBe(100);
    expect(probRes.reps).toBe(4);
    expect(probRes.reasons).toContain('USER_DOSE_ADAPTED');
  });
});

describe('STYRKA 2.4.0 — Kärnförändring B: erfarenhetsinvarians', () => {
  const experiences: Experience[] = ['novice', 'intermediate', 'experienced'];
  const overrides: Array<Experience | null> = ['novice', 'intermediate', 'experienced', null];

  it.each([false, true])('ger byte-identiska beslut, skäl, kapacitet och inputsHash oavsett erfarenhet (med historik: %s)', (withHistory) => {
    const hist = withHistory
      ? [
          performed('squat', hoursBefore(NOW, 144), { kg: 80, reps: 5, sets: 3, mode: 'heavy' }, sets(3, { kg: 80, reps: 5, rir: 2 })),
          performed('squat', hoursBefore(NOW, 72), { kg: 80, reps: 5, sets: 3, mode: 'heavy' }, sets(3, { kg: 80, reps: 5, rir: 2 })),
        ]
      : [];
    const results = experiences.flatMap((exp) =>
      overrides.map((ov) => {
        const settings = ALL_ESTIMATES.map((s) => ({ ...s, experience: ov }));
        const inp = input({ profile: { experience: exp }, exerciseSettings: settings, history: hist });
        const regular = planRegular(inp);
        const extra = planExtra(inp, { minutes: 45, readiness: 'good' });
        const swap = planReplacement(inp, { from: plan('squat'), to: 'front_squat', others: [] });
        const init = initialPrescription({ exerciseId: 'bench_press', estimate: { kind: '1rm', kg: 100 }, experience: exp, mode: 'heavy', increment: 2.5 });
        const warm = warmupSuggestions({ workingLoad: 100, targetReps: 10, mode: 'moderate', category: 'barbell_compound', equipment: defaultConfiguration('squat').equipment, experience: exp, samePatternWorkDone: 0 });
        const rest = recommendRest({ category: 'barbell_compound', mode: 'heavy', strengthFocus: true, experience: exp, adaptive: true, kind: 'work', nextKind: 'work' });
        return {
          regularHash: regular.inputsHash,
          regularEx: regular.exercises.map((e) => [e.exerciseId, e.kg, e.reps, e.sets, e.setTargets, e.reasons, e.adaptive?.capacity, e.adaptive?.capacityProfile]),
          extraEx: extra.exercises.map((e) => [e.exerciseId, e.kg, e.reps, e.sets, e.reasons]),
          swapEx: swap.planned && [swap.planned.exerciseId, swap.planned.kg, swap.planned.reps, swap.planned.sets, swap.planned.reasons],
          init: [init.kg, init.reps, init.sets, init.bandMin, init.bandMax],
          warm,
          rest,
        };
      }),
    );
    const baseline = JSON.stringify(results[0]);
    for (const r of results.slice(1)) expect(JSON.stringify(r)).toBe(baseline);
  });

  it('är erfarenhetsinvariant även för sidvis och ordinal maskinprogression', () => {
    const c = defaultConfiguration('leg_press');
    c.equipment = { ...c.equipment, id: 'levels', unit: 'level', measurement: 'machine_level', increments: [1, 4, 9, 16], step: 1 };
    const h = performed('leg_press', hoursBefore(NOW, 72), { targetLoadValue: 9, reps: 7 }, sets(3, { reps: 7 }));
    h.sets.forEach((s, i) => {
      s.detail = { version: 1, configuration: c, aborted: false, rests: [], targetLoadValue: 9, performances: [{ id: String(i), side: 'both', status: 'done', repetitions: 7, loadValue: 9, secondLoadValue: null, seconds: null, rir: 2, technique: 'controlled', startedAt: null, completedAt: h.whenUtc, equipment: c.equipment, executionMode: 'bilateral', comparisonKey: comparisonKey('leg_press', c) }] };
    });
    const outs = experiences.map((exp) => configuredPrescription({ ...h.plan, state: 'restart' }, [h], c, { hoursSinceRelevant: 800, experience: exp }));
    expect(outs[1]).toEqual(outs[0]);
    expect(outs[2]).toEqual(outs[0]);
  });
});

describe('STYRKA 2.4.0 — Kärnförändring C: variation och individuell kapacitetsprofil', () => {
  it('accepterar planerat blandat arbete (t.ex. 105×4 + 90×8) utan MIXED_WORK_DOSE_HOLD', () => {
    const prev: Recommendation = { exerciseId: 'squat', kg: 105, reps: 4, sets: 3, bandMin: 3, bandMax: 6, mode: 'heavy', state: 'normal', reasons: [], engineVersion: '2.4.0', confidence: 'low' };
    const history = [
      mkExp(
        'squat',
        1,
        [{ kg: 105, reps: 4 }, { kg: 90, reps: 8 }, { kg: 90, reps: 8 }],
        [{ kg: 105, reps: 4, rir: 2, effort: 'ok' }, { kg: 90, reps: 8, rir: 2, effort: 'ok' }, { kg: 90, reps: 8, rir: 2, effort: 'ok' }],
      ),
    ];
    const next = adaptiveNext({ previous: prev, history, increment: 2.5, impactedRegion: false });
    expect(next.reasons).not.toContain('MIXED_WORK_DOSE_HOLD');
    expect(next.kg).toBeGreaterThanOrEqual(90);
    expect(next.adaptive?.capacityProfile?.observedBands).toEqual(expect.arrayContaining(['low', 'mid']));
  });

  it('väljer strategisk variation proaktivt när endast ett repetitionsintervall observerats', () => {
    const prev: Recommendation = { exerciseId: 'squat', kg: 80, reps: 7, sets: 3, bandMin: 6, bandMax: 9, mode: 'moderate', state: 'normal', reasons: [], engineVersion: '2.4.0', confidence: 'low' };
    const history = [
      mkExp('squat', 1, [{ kg: 80, reps: 7 }, { kg: 80, reps: 7 }, { kg: 80, reps: 7 }], [{ kg: 80, reps: 7, rir: null, effort: 'ok' }, { kg: 80, reps: 7, rir: null, effort: 'ok' }, { kg: 80, reps: 7, rir: null, effort: 'ok' }]),
      mkExp('squat', 5, [{ kg: 80, reps: 7 }, { kg: 80, reps: 7 }, { kg: 80, reps: 7 }], [{ kg: 80, reps: 7, rir: null, effort: 'ok' }, { kg: 80, reps: 7, rir: null, effort: 'ok' }, { kg: 80, reps: 7, rir: null, effort: 'ok' }]),
    ];
    const next = adaptiveNext({ previous: prev, history, increment: 2.5, impactedRegion: false, allowStrategicVariation: true });
    expect(next.reasons).toContain('STRATEGIC_VARIATION_PLANNED');
    expect(next.setTargets?.length).toBe(3);
    expect(next.setTargets![0].kg!).toBeGreaterThan(next.setTargets![1].kg!);
    expect(next.setTargets![0].reps).toBeLessThan(next.setTargets![1].reps);
    expect(prescriptionText({ exerciseId: 'squat', loadKind: 'external_kg', sets: next.sets, reps: next.reps, kg: next.kg, setTargets: next.setTargets })).toContain('+');
  });

  it('påstår ingen individuell uthållighetsprofil utifrån endast två set (100×8 Lagom + 125×4 Lätt)', () => {
    const history = [
      mkExp('squat', 1, [{ kg: 100, reps: 8 }, { kg: 125, reps: 4 }], [{ kg: 100, reps: 8, rir: null, effort: 'ok' }, { kg: 125, reps: 4, rir: null, effort: 'easy' }]),
    ];
    const fit = fitCapacityProfile(history, 'mass');
    expect(fit.summary.shapeIdentifiable).toBe(false);
    expect(fit.summary.shapeK).toBeNull();
    expect(fit.summary.uncertainty).toBe('high');
  });

  it('skiljer två syntetiska profiler med samma 1RM men olika formparameter k när data räcker', () => {
    const makeProfile = (trueK: number) => {
      const S = 140;
      const loadFor = (n: number, rir: number) => Math.round((S / (1 + trueK * (n + rir - 1))) / 2.5) * 2.5;
      return [
        mkExp('bench_press', 1, [{ kg: loadFor(3, 2), reps: 3 }], [{ kg: loadFor(3, 2), reps: 3, rir: 2 }]),
        mkExp('bench_press', 4, [{ kg: loadFor(4, 2), reps: 4 }], [{ kg: loadFor(4, 2), reps: 4, rir: 2 }]),
        mkExp('bench_press', 7, [{ kg: loadFor(3, 1), reps: 3 }], [{ kg: loadFor(3, 1), reps: 3, rir: 1 }]),
        mkExp('bench_press', 10, [{ kg: loadFor(10, 2), reps: 10 }], [{ kg: loadFor(10, 2), reps: 10, rir: 2 }]),
        mkExp('bench_press', 13, [{ kg: loadFor(12, 2), reps: 12 }], [{ kg: loadFor(12, 2), reps: 12, rir: 2 }]),
        mkExp('bench_press', 16, [{ kg: loadFor(11, 1), reps: 11 }], [{ kg: loadFor(11, 1), reps: 11, rir: 1 }]),
      ];
    };
    const lowK = fitCapacityProfile(makeProfile(0.022), 'mass');
    const highK = fitCapacityProfile(makeProfile(0.052), 'mass');
    expect(lowK.summary.shapeIdentifiable).toBe(true);
    expect(highK.summary.shapeIdentifiable).toBe(true);
    expect(lowK.summary.shapeK!).toBeLessThan(highK.summary.shapeK!);
    expect(predictFeasibility(lowK, 100, 12).expectedReserve).toBeGreaterThan(predictFeasibility(highK, 100, 12).expectedReserve);
  });

  it('förvränger inte k från ett trött sent set efter kort vila', () => {
    const clean = [
      mkExp('squat', 1, [{ kg: 110, reps: 4 }], [{ kg: 110, reps: 4, rir: 2 }]),
      mkExp('squat', 5, [{ kg: 105, reps: 5 }], [{ kg: 105, reps: 5, rir: 2 }]),
      mkExp('squat', 9, [{ kg: 90, reps: 10 }], [{ kg: 90, reps: 10, rir: 2 }]),
      mkExp('squat', 13, [{ kg: 87.5, reps: 11 }], [{ kg: 87.5, reps: 11, rir: 2 }]),
    ];
    const withFatigued = [
      ...clean,
      mkExp('squat', 14, [{ kg: 110, reps: 4 }, { kg: 110, reps: 4 }, { kg: 80, reps: 8 }], [
        { kg: 110, reps: 4, rir: 2 },
        { kg: 110, reps: 4, rir: 1 },
        { kg: 80, reps: 6, rir: 0, effort: 'maximal' },
      ], { shortObservedRest: true }),
    ];
    const a = fitCapacityProfile(clean, 'mass');
    const b = fitCapacityProfile(withFatigued, 'mass');
    expect(Math.abs((b.summary.shapeK ?? 0.035) - (a.summary.shapeK ?? 0.035))).toBeLessThan(0.012);
  });
});

describe('STYRKA 2.4.0 — Semantik, säkerhet och minst 2 arbetsset', () => {
  it('fabricerar aldrig kg eller 1RM för ordinal, assistans, kroppsvikt utan BW, tid eller reps', () => {
    const ex = [mkExp('leg_press', 1, [{ kg: 5, reps: 8 }], [{ kg: 5, reps: 8, rir: 2 }]), mkExp('leg_press', 4, [{ kg: 5, reps: 8 }], [{ kg: 5, reps: 8, rir: 2 }])];
    for (const model of ['ordinal', 'reps', 'duration'] as const) {
      const fit = fitCapacityProfile(ex, model);
      expect(fit.summary.estimated1RM).toBeNull();
      expect(fit.summary.heuristicRange).toBeNull();
      expect(fit.summary.shapeK).toBeNull();
    }
    expect(fitCapacityProfile(ex, 'added', { bodyweightKg: null }).summary.estimated1RM).toBeNull();
    expect(fitCapacityProfile(ex, 'assistance', { bodyweightKg: null }).summary.estimated1RM).toBeNull();
  });

  it('bevarar maxLoadKg på samtliga setTargets och prioriterar minst 2 arbetsset i ordinarie schema', () => {
    const prev: Recommendation = { exerciseId: 'squat', kg: 80, reps: 7, sets: 3, bandMin: 6, bandMax: 9, mode: 'moderate', state: 'normal', reasons: [], engineVersion: '2.4.0', confidence: 'low' };
    const history = [
      mkExp('squat', 1, [{ kg: 80, reps: 7 }, { kg: 80, reps: 7 }, { kg: 80, reps: 7 }], [{ kg: 80, reps: 7, rir: null, effort: 'ok' }, { kg: 80, reps: 7, rir: null, effort: 'ok' }, { kg: 80, reps: 7, rir: null, effort: 'ok' }]),
      mkExp('squat', 5, [{ kg: 80, reps: 7 }, { kg: 80, reps: 7 }, { kg: 80, reps: 7 }], [{ kg: 80, reps: 7, rir: null, effort: 'ok' }, { kg: 80, reps: 7, rir: null, effort: 'ok' }, { kg: 80, reps: 7, rir: null, effort: 'ok' }]),
    ];
    const capped = adaptiveNext({ previous: prev, history, increment: 2.5, impactedRegion: false, allowStrategicVariation: true, maxLoadKg: 82.5 });
    expect(capped.kg).toBeLessThanOrEqual(82.5);
    for (const t of capped.setTargets ?? []) expect(t.kg!).toBeLessThanOrEqual(82.5);

    const p = planRegular(input({ profile: { plannedSessionsPerWeek: 3, minutesPerSession: 45 }, exerciseSettings: ALL_ESTIMATES }));
    expect(p.estimatedMinutes).toBeLessThanOrEqual(p.budgetMinutes + 1);
    for (const e of p.exercises) expect(e.sets).toBeGreaterThanOrEqual(2);
  });

  it('säkerhetsregel: tunga par och svåra symtom respekteras fortfarande', () => {
    const blocked = recommendNext({
      previous: { exerciseId: 'squat', kg: 100, reps: 5, sets: 3, bandMin: 3, bandMax: 6, mode: 'heavy', state: 'normal', reasons: [], engineVersion: '2.4.0', confidence: 'low' },
      history: [],
      increment: 2.5,
      hoursSinceRelevant: 72,
      relevantSymptoms: 'swelling',
      impactedRegion: true,
    });
    expect(blocked.state).toBe('review_required');
    expect(blocked.kg).toBeNull();
    const p = planRegular(input({ exerciseSettings: ALL_ESTIMATES, restrictions: [rule({ kind: 'block_pair_heavy', exerciseA: 'squat', exerciseB: 'deadlift' })] }));
    expect(p.exercises.filter((e) => ['squat', 'deadlift'].includes(e.exerciseId) && e.mode === 'heavy').length).toBeLessThanOrEqual(1);
  });
});

const hs: Harness[] = [];
afterEach(async () => {
  for (const h of hs.splice(0)) {
    h.sync.dispose();
    await h.db.delete();
  }
});

describe('STYRKA 2.4.0 — Integrationsflöde med setvisa mål, återkoppling, synk och radering', () => {
  it('registrerar planerat blandpass, uppdaterar framtida plan + återkoppling, synkar offline och räknar om efter radering', async () => {
    const h = harness();
    hs.push(h);
    await onboard(h);
    const snap = await previewNext(h.ctx);
    const sq = snap.exercises.find((e) => e.exerciseId === 'squat')!;
    const mixed = {
      ...snap,
      exercises: [{
        ...sq,
        kg: 105,
        reps: 4,
        sets: 3,
        calibration: false,
        configuration: defaultConfiguration('squat'),
        setTargets: [
          { kg: 105, reps: 4, role: 'top' as const },
          { kg: 90, reps: 8, role: 'backoff' as const },
          { kg: 90, reps: 8, role: 'backoff' as const },
        ],
      }],
    };
    const session = await startSession(h.ctx, mixed);
    const rows = (await h.db.sets.where('sessionId').equals(session.id).toArray()).filter((s) => s.kind === 'work').sort((a, b) => a.ordinal - b.ordinal);
    expect(rows.map((r) => [r.targetGrams, r.targetReps])).toEqual([[105000, 4], [90000, 8], [90000, 8]]);
    expect(rows[0].detail?.prescriptionOrigin?.original).toMatchObject({ loadValue: 105, reps: 4 });
    expect(rows[1].detail?.prescriptionOrigin?.original).toMatchObject({ loadValue: 90, reps: 8 });

    h.server.online = false;
    await recordPerformance(h.ctx, rows[0].id, 'both', { actualGrams: 105000, actualReps: 4, perceivedEffort: 'ok', technique: 'controlled' });
    await recordPerformance(h.ctx, rows[1].id, 'both', { actualGrams: 90000, actualReps: 8, perceivedEffort: 'ok', technique: 'controlled' });
    await recordPerformance(h.ctx, rows[2].id, 'both', { actualGrams: 90000, actualReps: 8, perceivedEffort: 'ok', technique: 'controlled' });
    const fin = await finishSession(h.ctx, session.id);
    expect(fin.status).toBe('completed');

    const cmp = await compareSessionRecommendations(h.ctx, session.id);
    const fb = await savedWorkoutFeedback(h.ctx, session.id, cmp);
    expect(fb.exercises?.length).toBe(1);
    expect(cmp.decisions.some((d) => d.exerciseId === 'squat')).toBe(true);

    // Sync roundtrip preserves set-level targets & observations.
    h.server.online = true;
    await h.sync.syncNow();
    await h.sync.pull();
    expect((await h.db.sets.get(rows[0].id))?.actualGrams).toBe(105000);
    expect((await h.db.sets.get(rows[1].id))?.detail?.prescriptionOrigin?.original.loadValue).toBe(90);

    // Reopening allows deleting a logged set, which updates history and recommendations.
    await reopenSession(h.ctx, session.id);
    await deleteTrainingSet(h.ctx, rows[0].id);
    await finishSession(h.ctx, session.id);
    const histAfter = await buildHistory(h.db);
    expect(histAfter[0].sets.filter((s) => s.status === 'done').length).toBe(2);
    expect(trainingPreferences(undefined).loadRecommendationSource).toBeUndefined();
  });
});
