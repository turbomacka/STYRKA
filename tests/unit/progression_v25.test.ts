import { describe, expect, it } from 'vitest';
import { ADAPTIVE_POLICY, adaptiveNext } from '../../src/domain/adaptiveProgression';
import { ENGINE_VERSION, type Exposure, type Recommendation } from '../../src/domain/decision_engine';
import { PLANNER_VERSION, RULESET_VERSION, type PlannedExercise } from '../../src/domain/model';
import { prescribe } from '../../src/domain/prescription';
import { displayIntensityLabel } from '../../src/domain/prescriptionDisplay';
import { assessRecovery, RECOVERY_POLICY } from '../../src/domain/recoveryPolicy';
import { base, exposure } from './adaptiveFixtures';
import { est, hoursBefore, NOW, performed, sets } from './helpers';

const planned = (overrides: Partial<PlannedExercise> = {}): PlannedExercise => ({
  exerciseId: 'squat',
  loadKind: 'external_kg',
  role: 'main',
  mode: 'heavy',
  sets: 3,
  reps: 5,
  bandMin: 3,
  bandMax: 6,
  kg: 80,
  targetSeconds: null,
  state: 'normal',
  reasons: [],
  confidence: 'low',
  engineVersion: ENGINE_VERSION,
  calibration: false,
  incrementKg: 2.5,
  estimatedOneRM: 100,
  substitutionFrom: null,
  substitutionReason: null,
  acceptedByUserAt: null,
  ...overrides,
});

describe('STYRKA v2.5.0 — version constants', () => {
  it('exposes consistent v2.5.0 / RECOVERY 3.3.0 versions', () => {
    expect(ENGINE_VERSION).toBe('2.5.0');
    expect(RULESET_VERSION).toBe('STYRKA-RULES/2.5.0');
    expect(PLANNER_VERSION).toBe('STYRKA-PLANNER/2.5.0');
    expect(ADAPTIVE_POLICY.version).toBe('ADAPTIVE/2.5.0');
    expect(RECOVERY_POLICY.version).toBe('RECOVERY/3.3.0');
  });
});

describe('STYRKA v2.5.0 — honest intensity labels (displayIntensityLabel)', () => {
  it('labels calibration, restart, recovery, and starting load explicitly', () => {
    expect(displayIntensityLabel(planned({ calibration: true, mode: 'heavy' }))).toBe('Kalibrering');
    expect(displayIntensityLabel(planned({ state: 'restart', mode: 'heavy' }))).toBe('Omstart');
    expect(displayIntensityLabel(planned({ reasons: ['RESTART_AFTER_13D'], mode: 'heavy' }))).toBe('Omstart');
    expect(displayIntensityLabel(planned({ reasons: ['TEMPORARY_LOAD_REDUCED'], mode: 'heavy' }))).toBe('Återhämtning');
    expect(displayIntensityLabel(planned({ reasons: ['RECOVERY_MODE_REDUCED'], mode: 'heavy' }))).toBe('Återhämtning');
    expect(displayIntensityLabel(planned({ reasons: ['STARTING_LOAD_TRANSFER'], mode: 'heavy' }))).toBe('Startvikt');
  });

  it('never labels heavy mode as Tung when load is substantially below capacity or high reps', () => {
    expect(displayIntensityLabel(planned({ mode: 'heavy', kg: 55, reps: 6, estimatedOneRM: 100 }))).toBe('Lätt');
    expect(displayIntensityLabel(planned({ mode: 'heavy', kg: 68, reps: 5, estimatedOneRM: 100 }))).toBe('Medel');
    expect(displayIntensityLabel(planned({ mode: 'heavy', kg: 80, reps: 5, estimatedOneRM: 100 }))).toBe('Tung');
    expect(displayIntensityLabel(planned({ mode: 'heavy', kg: 80, reps: 8, estimatedOneRM: 100 }))).toBe('Medel');
    expect(displayIntensityLabel(planned({ mode: 'heavy', kg: 80, reps: 10, estimatedOneRM: 100 }))).toBe('Lätt');
  });
});

describe('STYRKA v2.5.0 — APRE proportional easy steps & no stimulus crash', () => {
  it('steps 50 kg x 10 easy in heavy [3,6] to 55 kg x 6 (never crashing to 52.5 kg x 3)', () => {
    const prev: Recommendation = {
      exerciseId: 'squat', kg: 50, reps: 10, sets: 3, bandMin: 3, bandMax: 6,
      mode: 'heavy', state: 'normal', reasons: [], engineVersion: ENGINE_VERSION, confidence: 'low',
    };
    const e: Exposure = exposure(prev, { kg: 50, reps: 10, rir: null }, 0);
    e.sets.forEach((s) => { s.effort = 'easy'; });
    const next = adaptiveNext({ previous: prev, history: [e], increment: 2.5, impactedRegion: false });
    expect([next.kg, next.reps]).toEqual([55, 6]);
    expect(next.reasons).toContain('EASY_SELECTED_DOSE_TRIAL');
    expect(next.reasons).toContain('PROPORTIONAL_EASY_LOAD_STEP');
  });

  it('prevents steep 6 -> 3 rep drop on weight step (60 kg x 6 in [3,6] steps to 62.5 kg x 4)', () => {
    const prev: Recommendation = {
      exerciseId: 'squat', kg: 60, reps: 6, sets: 3, bandMin: 3, bandMax: 6,
      mode: 'heavy', state: 'normal', reasons: [], engineVersion: ENGINE_VERSION, confidence: 'low',
    };
    const h = [0, 1].map((i) => {
      const e = exposure(prev, { kg: 60, reps: 6, rir: 3 }, i);
      e.sets.forEach((s) => { s.effort = 'ok'; });
      return e;
    });
    const next = adaptiveNext({ previous: prev, history: h, increment: 2.5, impactedRegion: false });
    expect([next.kg, next.reps]).toEqual([62.5, 4]);
  });
});

describe('STYRKA v2.5.0 — autonomy without punishment (one-off lighter session)', () => {
  it('keeps confirmed baseline after one substantially lighter session without pain, adapts on 2nd', () => {
    const prev: Recommendation = { ...base, kg: 80, reps: 5, sets: 3, bandMin: 3, bandMax: 6, mode: 'heavy' };
    const h: Exposure[] = [
      exposure(prev, { kg: 80, reps: 5, rir: 2 }, 0),
      exposure(prev, { kg: 80, reps: 5, rir: 2 }, 1),
    ];
    const light = exposure(prev, { kg: 55, reps: 5, rir: null }, 2);
    light.sets.forEach((s) => { s.effort = 'easy'; });
    const afterOne = adaptiveNext({ previous: prev, history: [...h, light], increment: 2.5, impactedRegion: false });
    expect(afterOne.reasons[0]).toBe('ONE_OFF_LIGHTER_SESSION_KEEPS_BASELINE');
    expect(afterOne.kg).toBe(80);
    expect(afterOne.reps).toBe(5);

    const lightOk = exposure(prev, { kg: 55, reps: 5, rir: null }, 2);
    lightOk.sets.forEach((s) => { s.effort = 'ok'; });
    const afterOneOk = adaptiveNext({ previous: prev, history: [...h, lightOk], increment: 2.5, impactedRegion: false });
    expect(afterOneOk.reasons[0]).toBe('ONE_OFF_LIGHTER_SESSION_KEEPS_BASELINE');
    expect(afterOneOk.kg).toBe(75); // floor(80 * 0.95 / 2.5) * 2.5

    const light2 = exposure(prev, { kg: 55, reps: 5, rir: null }, 3);
    light2.sets.forEach((s) => { s.effort = 'ok'; });
    const afterTwo = adaptiveNext({ previous: prev, history: [...h, light, light2], increment: 2.5, impactedRegion: false });
    expect(afterTwo.kg).toBe(55);
  });

  it('still adapts immediately on session 1 when impactedRegion is true', () => {
    const prev: Recommendation = { ...base, kg: 80, reps: 5, sets: 3, bandMin: 3, bandMax: 6, mode: 'heavy' };
    const h: Exposure[] = [
      exposure(prev, { kg: 80, reps: 5, rir: 2 }, 0),
      exposure(prev, { kg: 80, reps: 5, rir: 2 }, 1),
    ];
    const light = exposure(prev, { kg: 55, reps: 5, rir: null }, 2);
    light.sets.forEach((s) => { s.effort = 'ok'; });
    const next = adaptiveNext({ previous: prev, history: [...h, light], increment: 2.5, impactedRegion: true });
    expect(next.kg).toBe(55);
    expect(next.reasons[0]).toBe('USER_DOSE_ADAPTED');
  });
});

describe('STYRKA v2.5.0 — cross-mode shared capacity & smart derivation', () => {
  it('does not cut load by 15% when deriving light mode from 50 kg x 10 easy', () => {
    const h = [performed('squat', hoursBefore(NOW, 72), { kg: 77.5, reps: 4, sets: 3, mode: 'heavy' }, sets(3, { kg: 50, reps: 10, plannedReps: 4, rir: null, perceivedEffort: 'easy' }))];
    const p = prescribe({
      exerciseId: 'squat', mode: 'light', sets: 2, role: 'main', settings: est('squat', 100),
      history: h, gate: { hoursSinceRelevant: 72, relevantSymptoms: 'none', impactedRegion: false },
      bodyweightKg: null, nowUtc: NOW,
    });
    expect(p.kg).toBe(50);
    expect(p.reps).toBe(11);
    expect(p.reasons).toContain('EASY_SELECTED_DOSE_TRIAL');
  });

  it('steps heavy mode proportionally upward from easy light-mode work while respecting maxLoadKg', () => {
    const h = [
      performed('squat', hoursBefore(NOW, 144), { kg: 50, reps: 12, sets: 2, mode: 'light' }, sets(2, { kg: 50, reps: 12, plannedReps: 12, rir: null, perceivedEffort: 'easy' })),
      performed('squat', hoursBefore(NOW, 72), { kg: 50, reps: 12, sets: 2, mode: 'light' }, sets(2, { kg: 50, reps: 12, plannedReps: 12, rir: null, perceivedEffort: 'easy' })),
    ];
    const p = prescribe({
      exerciseId: 'squat', mode: 'heavy', sets: 3, role: 'main', settings: null,
      history: h, gate: { hoursSinceRelevant: 72, relevantSymptoms: 'none', impactedRegion: false },
      bodyweightKg: null, nowUtc: NOW,
    });
    expect(p.kg).toBeGreaterThan(50);
    expect(p.kg).toBeLessThanOrEqual(57.5);
    expect(p.reps).toBe(4);

    const capped = prescribe({
      exerciseId: 'squat', mode: 'heavy', sets: 3, role: 'main', settings: est('squat', 100, { maxLoadKg: 52.5 }),
      history: h, gate: { hoursSinceRelevant: 72, relevantSymptoms: 'none', impactedRegion: false },
      bodyweightKg: null, nowUtc: NOW,
    });
    expect(capped.kg).toBeLessThanOrEqual(52.5);
  });

  it('allows controlled ok rep progression after 1 session when backed by cross-mode history', () => {
    const h = [
      performed('squat', hoursBefore(NOW, 144), { kg: 60, reps: 10, sets: 2, mode: 'light' }, sets(2, { kg: 60, reps: 10, plannedReps: 10, rir: 3, perceivedEffort: 'ok' })),
      performed('squat', hoursBefore(NOW, 72), { kg: 75, reps: 4, sets: 3, mode: 'heavy' }, sets(3, { kg: 75, reps: 4, plannedReps: 4, rir: 3, perceivedEffort: 'ok' })),
    ];
    const p = prescribe({
      exerciseId: 'squat', mode: 'heavy', sets: 3, role: 'main', settings: est('squat', 100),
      history: h, gate: { hoursSinceRelevant: 72, relevantSymptoms: 'none', impactedRegion: false },
      bodyweightKg: null, nowUtc: NOW, allowStrategicVariation: false,
    });
    expect(p.kg).toBe(75);
    expect(p.reps).toBe(5);
    expect(p.reasons).toContain('DOUBLE_PROGRESS_REPS');
  });
});

describe('STYRKA v2.5.0 — calibrated recovery & no double reduction', () => {
  it('does not brake a normal single 3 x 8 ok session after 48 hours', () => {
    const h = [performed('squat', hoursBefore(NOW, 48), { kg: 75, reps: 8, sets: 3, mode: 'moderate', estimatedOneRM: 100 }, sets(3, { kg: 75, reps: 8, rir: 2, perceivedEffort: 'ok' }))];
    const rec = assessRecovery('squat', h, NOW);
    expect(rec.version).toBe('RECOVERY/3.3.0');
    expect(rec.modeCap).toBeNull();
  });

  it('does not stack TEMPORARY_LOAD_REDUCED on top of RECOVERY_MODE_REDUCED for moderate cap', () => {
    const h = [performed('squat', hoursBefore(NOW, 24), { kg: 80, reps: 5, sets: 3, mode: 'heavy' }, sets(3, { kg: 80, reps: 5, rir: 2, perceivedEffort: 'ok' }))];
    const p = prescribe({
      exerciseId: 'squat', mode: 'moderate', sets: 3, role: 'main', settings: null,
      history: h, temporaryReasons: ['RECOVERY_MODE_REDUCED'],
      gate: {
        hoursSinceRelevant: 24, relevantSymptoms: 'none', impactedRegion: false,
        recovery: { version: RECOVERY_POLICY.version, modeCap: 'moderate', activeHours: 24, reason: 'RECOVERY_MATCHED_WORK' },
      },
      bodyweightKg: null, nowUtc: NOW, allowStrategicVariation: false,
    });
    expect(p.reasons).not.toContain('TEMPORARY_LOAD_REDUCED');
  });
});
