import type { Exposure } from './decision_engine';
import type { PerceivedEffort } from './model';

/**
 * Pure, deterministic, experience-invariant capacity curve estimator.
 * Uses a regularized 2D grid over (S, k) where W_max(n) = S / (1 + k * (n - 1)).
 * Product heuristic inspired by active information gathering, NOT a validated clinical
 * or physiological prediction model. Posterior spans are heuristic, not frequentist CIs.
 */
export const CAPACITY_MODEL_VERSION = 'CAPACITY/1.0.0' as const;

export type LoadModel = 'mass' | 'ordinal' | 'assistance' | 'added' | 'reps' | 'duration';
export type RepBand = 'low' | 'mid' | 'high';

export type CapacityObservation = {
  exposureKey: string;
  sessionId: string;
  whenUtc: string;
  setIndex: number;
  role: 'ordinary' | 'extra';
  load: number;
  rawLoad: number;
  reps: number;
  effort: PerceivedEffort | null;
  rir: number | null;
  technique: 'controlled' | 'uncertain' | 'poor';
  shortRest: boolean;
  completedTarget: boolean;
  failedAttempt: boolean;
  band: RepBand;
  exposureSetCount: number;
};

export type BandAnchor = {
  load: number;
  reps: number;
  whenUtc: string;
  count: number;
};

export type CapacityProfileSummary = {
  modelVersion: typeof CAPACITY_MODEL_VERSION;
  loadModel: LoadModel;
  estimated1RM: number | null;
  heuristicRange: { low: number; high: number; kind: 'heuristic_posterior_span' } | null;
  shapeK: number | null;
  shapeIdentifiable: boolean;
  profileStatus: 'insufficient' | 'single_band' | 'conflicting' | 'individualized';
  uncertainty: 'high' | 'medium' | 'low';
  observations: number;
  observedBands: RepBand[];
  bandAnchors: Partial<Record<RepBand, BandAnchor>>;
  recommendedExplorationBand: RepBand | null;
};

export type CapacityModel = {
  summary: CapacityProfileSummary;
  sGrid: number[];
  kGrid: number[];
  /** Row-major flattened posterior weights of length sGrid.length * kGrid.length. */
  weights: number[];
  sMean: number | null;
  kMean: number;
  kEffective: number;
  kSd: number;
};

const K_MIN = 0.018;
const K_STEP = 0.004;
const K_COUNT = 11; // 0.018 .. 0.058
const K_PRIOR_MEAN = 0.035;
const K_PRIOR_SD = 0.010;
const S_COUNT = 25;
const MAX_FIT_EXPOSURES = 16;

const round3 = (n: number) => +n.toFixed(3);

export function repBandOf(reps: number): RepBand {
  if (reps <= 5) return 'low';
  if (reps <= 9) return 'mid';
  return 'high';
}

export function isParametricLoadModel(model: LoadModel): boolean {
  return model === 'mass' || model === 'added' || model === 'assistance';
}

function effectiveLoadOf(rawLoad: number, model: LoadModel, bodyweightKg?: number | null): number | null {
  if (!Number.isFinite(rawLoad)) return null;
  if (model === 'mass') return rawLoad > 0 ? rawLoad : null;
  if (model === 'added') return bodyweightKg != null && Number.isFinite(bodyweightKg) && bodyweightKg > 0 && rawLoad >= 0 ? bodyweightKg + rawLoad : null;
  if (model === 'assistance') return bodyweightKg != null && Number.isFinite(bodyweightKg) && bodyweightKg - rawLoad > 0 ? bodyweightKg - rawLoad : null;
  return rawLoad >= 0 ? rawLoad : null;
}

export type ExtractOptions = {
  bodyweightKg?: number | null;
};

/** Extract clean, deduplicated observations from exposures; excludes warmups, skipped and poor-technique sets. */
export function extractCapacityObservations(history: Exposure[], loadModel: LoadModel, opts: ExtractOptions = {}): CapacityObservation[] {
  const direction = loadModel === 'assistance' ? -1 : 1;
  const seen = new Set<string>();
  const sorted = history
    .filter((e) => {
      if (e.id && seen.has(e.id)) return false;
      if (e.id) seen.add(e.id);
      return true;
    })
    .sort((a, b) => a.whenUtc.localeCompare(b.whenUtc) || (a.id ?? '').localeCompare(b.id ?? ''));

  const out: CapacityObservation[] = [];
  for (const [expIdx, e] of sorted.entries()) {
    const work = e.sets.filter(
      (s) =>
        s.kind === 'work' &&
        s.status === 'done' &&
        Number.isFinite(s.actualKg) &&
        s.actualKg >= 0 &&
        Number.isFinite(s.actualReps) &&
        s.actualReps > 0,
    );
    if (!work.length) continue;
    const exposureKey = e.id ?? `${e.whenUtc}#${expIdx}`;
    const validSets = work.filter((s) => s.technique !== 'poor');
    if (!validSets.length) continue;

    work.forEach((s, setIndex) => {
      if (s.technique === 'poor') return;
      const eff = effectiveLoadOf(s.actualKg, loadModel, opts.bodyweightKg);
      if (isParametricLoadModel(loadModel) && (loadModel === 'mass' || opts.bodyweightKg != null) && eff === null) return;
      const completedTarget =
        s.actualReps >= s.plannedReps && direction * (s.actualKg - s.plannedKg) >= -0.001;
      const failedAttempt =
        e.complete &&
        !e.voluntaryAbort &&
        !e.shortObservedRest &&
        !completedTarget &&
        s.actualReps < s.plannedReps &&
        direction * (s.actualKg - s.plannedKg) >= -0.001;
      const effort: PerceivedEffort | null = s.effort ?? null;
      const rir: number | null = s.rir !== null && Number.isFinite(s.rir) && s.rir >= 0 && s.rir <= 5 ? s.rir : null;
      out.push({
        exposureKey,
        sessionId: e.id ?? exposureKey,
        whenUtc: e.whenUtc,
        setIndex,
        role: s.role === 'extra' ? 'extra' : 'ordinary',
        load: eff ?? s.actualKg,
        rawLoad: s.actualKg,
        reps: s.actualReps,
        effort,
        rir,
        technique: s.technique,
        shortRest: Boolean(e.shortObservedRest),
        completedTarget,
        failedAttempt,
        band: repBandOf(s.actualReps),
        exposureSetCount: validSets.length,
      });
    });
  }
  return out;
}

function effortInterval(effort: PerceivedEffort | null): { lo: number; hi: number; sigma: number } {
  switch (effort) {
    case 'maximal':
      return { lo: 0, hi: 0.8, sigma: 1.0 };
    case 'hard':
      return { lo: 0.5, hi: 3.0, sigma: 1.5 };
    case 'ok':
      return { lo: 1.5, hi: 4.5, sigma: 1.8 };
    case 'easy':
      return { lo: 3.0, hi: 7.0, sigma: 2.0 };
    case 'too_easy':
      return { lo: 4.5, hi: Number.POSITIVE_INFINITY, sigma: 2.0 };
    case 'too_heavy':
      return { lo: -0.5, hi: 1.0, sigma: 1.2 };
    default:
      return { lo: 0, hi: 10, sigma: 3.5 };
  }
}

function computeBandAnchors(obs: CapacityObservation[], loadModel: LoadModel): Partial<Record<RepBand, BandAnchor>> {
  const anchors: Partial<Record<RepBand, BandAnchor>> = {};
  const direction = loadModel === 'assistance' ? -1 : 1;
  const seenExposure = new Set<string>();
  for (const o of obs) {
    const band = o.band;
    const existing = anchors[band];
    const expBandKey = `${o.exposureKey}:${band}`;
    const isNewExposure = !seenExposure.has(expBandKey);
    if (isNewExposure) seenExposure.add(expBandKey);
    if (!existing) {
      anchors[band] = { load: o.rawLoad, reps: o.reps, whenUtc: o.whenUtc, count: 1 };
      continue;
    }
    const moreRecent = o.whenUtc > existing.whenUtc;
    const sameTimeStronger =
      o.whenUtc === existing.whenUtc &&
      (direction * (o.rawLoad - existing.load) > 0.001 || (Math.abs(o.rawLoad - existing.load) < 0.001 && o.reps > existing.reps));
    anchors[band] = {
      load: moreRecent || sameTimeStronger ? o.rawLoad : existing.load,
      reps: moreRecent || sameTimeStronger ? o.reps : existing.reps,
      whenUtc: moreRecent ? o.whenUtc : existing.whenUtc,
      count: existing.count + (isNewExposure ? 1 : 0),
    };
  }
  return anchors;
}

function recommendExplorationBand(status: CapacityProfileSummary['profileStatus'], observedBands: RepBand[], exposureCount: number): RepBand | null {
  if (status !== 'single_band' || exposureCount < 2) return null;
  if (observedBands.includes('low') && !observedBands.includes('mid') && !observedBands.includes('high')) return 'mid';
  if (!observedBands.includes('low') && (observedBands.includes('mid') || observedBands.includes('high'))) return 'low';
  return null;
}

export type FitOptions = {
  bodyweightKg?: number | null;
  supplied1RM?: number | null;
  nowUtc?: string;
};

/** Build a regularized capacity model from exposure history. Never reads self-rated experience. */
export function fitCapacityProfile(history: Exposure[], loadModel: LoadModel = 'mass', opts: FitOptions = {}): CapacityModel {
  const obs = extractCapacityObservations(history, loadModel, { bodyweightKg: opts.bodyweightKg });
  const kGrid = Array.from({ length: K_COUNT }, (_, i) => +(K_MIN + i * K_STEP).toFixed(4));
  const anchors = computeBandAnchors(obs, loadModel);
  const observedBands = (['low', 'mid', 'high'] as RepBand[]).filter((b) => anchors[b] !== undefined);
  const uniqueExposures = new Set(obs.map((o) => o.exposureKey));
  const exposureCount = uniqueExposures.size;

  const nonParametric = (reasonStatus?: CapacityProfileSummary['profileStatus']): CapacityModel => ({
    summary: {
      modelVersion: CAPACITY_MODEL_VERSION,
      loadModel,
      estimated1RM: null,
      heuristicRange: null,
      shapeK: null,
      shapeIdentifiable: false,
      profileStatus: reasonStatus ?? (exposureCount < 2 ? 'insufficient' : observedBands.length === 1 ? 'single_band' : 'insufficient'),
      uncertainty: 'high',
      observations: exposureCount,
      observedBands,
      bandAnchors: anchors,
      recommendedExplorationBand: null,
    },
    sGrid: [],
    kGrid,
    weights: [],
    sMean: null,
    kMean: K_PRIOR_MEAN,
    kEffective: K_PRIOR_MEAN,
    kSd: K_PRIOR_SD,
  });

  // Never fabricate kg/1RM for ordinal levels, reps-only, duration or unknown bodyweight.
  if (!isParametricLoadModel(loadModel)) return nonParametric();
  if ((loadModel === 'added' || loadModel === 'assistance') && opts.bodyweightKg == null) return nonParametric();

  const validObs = obs.filter((o) => Number.isFinite(o.load) && o.load > 0);
  const supplied = opts.supplied1RM != null && Number.isFinite(opts.supplied1RM) && opts.supplied1RM > 0 ? opts.supplied1RM : null;
  if (!validObs.length) return nonParametric('insufficient');

  // Robust outlier guard: when ≥ 3 exposures exist, ignore extreme single-exposure typos/spikes
  // whose implied 1RM deviates > 55% from the exposure median.
  const impliedForObs = (o: CapacityObservation) => {
    const reserve = o.rir !== null ? o.rir : o.effort === 'maximal' ? 0 : o.effort === 'hard' ? 1.5 : o.effort === 'ok' ? 2.5 : o.effort === 'easy' ? 4 : o.effort === 'too_easy' ? 5 : 2;
    return o.load * (1 + K_PRIOR_MEAN * (o.reps + reserve - 1));
  };
  let fitObs = validObs;
  if (exposureCount >= 3) {
    const byExp = new Map<string, number[]>();
    for (const o of validObs) {
      const list = byExp.get(o.exposureKey) ?? [];
      list.push(impliedForObs(o));
      byExp.set(o.exposureKey, list);
    }
    const expMedians = [...byExp.entries()].map(([key, vals]) => {
      vals.sort((a, b) => a - b);
      return { key, med: vals[Math.floor((vals.length - 1) / 2)] };
    });
    const sortedMeds = expMedians.map((x) => x.med).sort((a, b) => a - b);
    const globalMed = sortedMeds[Math.floor((sortedMeds.length - 1) / 2)];
    const keepKeys = new Set(
      expMedians.filter((x) => globalMed > 0 && x.med >= globalMed * 0.45 && x.med <= globalMed * 1.55).map((x) => x.key),
    );
    const filtered = validObs.filter((o) => keepKeys.has(o.exposureKey));
    if (filtered.length >= 1) fitObs = filtered;
  }

  // Limit grid-fit loop to the most recent exposures (outlier guard already applied; total `observations` stays full).
  if (exposureCount > MAX_FIT_EXPOSURES) {
    const recentKeys = new Set([...new Set(fitObs.map((o) => o.exposureKey))].slice(-MAX_FIT_EXPOSURES));
    fitObs = fitObs.filter((o) => recentKeys.has(o.exposureKey));
  }

  const minLoad = Math.min(...fitObs.map((o) => o.load));
  const maxLoad = Math.max(...fitObs.map((o) => o.load));
  const sLowBound = Math.max(1, Math.min(0.95 * minLoad, supplied ? 0.8 * supplied : Infinity));
  const sHighBound = Math.max(minLoad * 1.4, 2.3 * maxLoad, supplied ? 1.25 * supplied : 0);
  const sStep = (sHighBound - sLowBound) / (S_COUNT - 1);
  const sGrid = Array.from({ length: S_COUNT }, (_, i) => +(sLowBound + i * sStep).toFixed(3));

  const latestTs = opts.nowUtc && Number.isFinite(Date.parse(opts.nowUtc))
    ? Date.parse(opts.nowUtc)
    : Math.max(...fitObs.map((o) => Date.parse(o.whenUtc)).filter(Number.isFinite));

  // Precompute flat per-observation constants outside the S × k loop for zero-allocation evaluation.
  const obsCount = fitObs.length;
  const invLoad = new Float64Array(obsCount);
  const obsReps = new Float64Array(obsCount);
  const obsFatigue = new Float64Array(obsCount);
  const obsInvLowerScale = new Float64Array(obsCount);
  const obsEffLo = new Float64Array(obsCount);
  const obsEffHi = new Float64Array(obsCount);
  const obsInvEffScale = new Float64Array(obsCount);
  const obsKind = new Uint8Array(obsCount); // 0 = interval/effort, 1 = rir, 2 = failedAttempt
  const obsRir = new Float64Array(obsCount);
  const obsWeight = new Float64Array(obsCount);
  for (let t = 0; t < obsCount; t++) {
    const o = fitObs[t];
    const clusterW = 1 / Math.sqrt(Math.max(1, o.exposureSetCount));
    const roleW = o.role === 'extra' ? 0.5 : 1.0;
    const techW = o.technique === 'uncertain' ? 0.7 : 1.0;
    const ts = Date.parse(o.whenUtc);
    const ageDays = Number.isFinite(latestTs) && Number.isFinite(ts) ? Math.max(0, (latestTs - ts) / 86_400_000) : 0;
    obsWeight[t] = clusterW * roleW * techW * Math.max(0.15, Math.exp(-ageDays / 45));
    invLoad[t] = 1 / o.load;
    obsReps[t] = o.reps;
    obsFatigue[t] = Math.min(o.setIndex, 3) * (o.shortRest ? 1.25 : 0.75);
    const scale = o.setIndex >= 2 || o.shortRest ? 1.6 : 1.0;
    obsInvLowerScale[t] = 1 / (1.1 * scale);
    if (o.failedAttempt) {
      obsKind[t] = 2;
      obsInvEffScale[t] = 1 / (1.8 * scale);
    } else if (o.rir !== null) {
      obsKind[t] = 1;
      obsRir[t] = o.rir;
      obsInvEffScale[t] = 1 / ((1.4 + 0.12 * o.reps) * scale);
    } else {
      obsKind[t] = 0;
      const iv = effortInterval(o.effort);
      obsEffLo[t] = iv.lo;
      obsEffHi[t] = iv.hi;
      obsInvEffScale[t] = 1 / (iv.sigma * scale);
    }
  }
  const invK = new Float64Array(K_COUNT);
  const kPrior = new Float64Array(K_COUNT);
  for (let j = 0; j < K_COUNT; j++) {
    invK[j] = 1 / kGrid[j];
    const zk = (kGrid[j] - K_PRIOR_MEAN) / K_PRIOR_SD;
    kPrior[j] = -0.5 * zk * zk;
  }

  // Evaluate log-posterior on S × k grid.
  const logPost = new Float64Array(S_COUNT * K_COUNT);
  let maxLog = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < S_COUNT; i++) {
    const s = sGrid[i];
    const suppliedPrior = supplied ? -0.375 * ((s - supplied) / (0.18 * supplied)) ** 2 : 0;
    const rowOff = i * K_COUNT;
    for (let j = 0; j < K_COUNT; j++) {
      const ik = invK[j];
      let lp = suppliedPrior + kPrior[j];
      for (let t = 0; t < obsCount; t++) {
        const m = 1 + (s * invLoad[t] - 1) * ik - obsFatigue[t] - obsReps[t];
        let ll = 0;
        if (m < -0.5) {
          const z = (m + 0.5) * obsInvLowerScale[t];
          ll = -1.5 * Math.log(1 + (z * z) / 3);
        }
        const kind = obsKind[t];
        if (kind === 2) {
          if (m > 0.5) {
            const z = (m - 0.5) * obsInvEffScale[t];
            ll += -1.5 * Math.log(1 + (z * z) / 3);
          }
        } else if (kind === 1) {
          const z = (m - obsRir[t]) * obsInvEffScale[t];
          ll += -1.5 * Math.log(1 + (z * z) / 3);
        } else if (m < obsEffLo[t]) {
          const z = (obsEffLo[t] - m) * obsInvEffScale[t];
          ll += -1.5 * Math.log(1 + (z * z) / 3);
        } else if (m > obsEffHi[t]) {
          const z = (m - obsEffHi[t]) * obsInvEffScale[t];
          ll += -1.5 * Math.log(1 + (z * z) / 3);
        }
        lp += obsWeight[t] * ll;
      }
      logPost[rowOff + j] = lp;
      if (lp > maxLog) maxLog = lp;
    }
  }

  let totalW = 0;
  const weights = new Array<number>(S_COUNT * K_COUNT);
  for (let idx = 0; idx < logPost.length; idx++) {
    const w = Math.exp(logPost[idx] - maxLog);
    weights[idx] = w;
    totalW += w;
  }
  if (!(totalW > 0) || !Number.isFinite(totalW)) return nonParametric('insufficient');
  for (let idx = 0; idx < weights.length; idx++) weights[idx] /= totalW;

  // Posterior marginals for S and k.
  const sMarginal = new Array<number>(S_COUNT).fill(0);
  const kMarginal = new Array<number>(K_COUNT).fill(0);
  for (let i = 0; i < S_COUNT; i++) {
    for (let j = 0; j < K_COUNT; j++) {
      const w = weights[i * K_COUNT + j];
      sMarginal[i] += w;
      kMarginal[j] += w;
    }
  }

  const sMean = sGrid.reduce((acc, s, i) => acc + s * sMarginal[i], 0);
  const kMean = kGrid.reduce((acc, k, j) => acc + k * kMarginal[j], 0);
  const kVar = kGrid.reduce((acc, k, j) => acc + kMarginal[j] * (k - kMean) ** 2, 0);
  const kSd = Math.sqrt(Math.max(0, kVar));

  const quantileS = (q: number): number => {
    let cdf = 0;
    for (let i = 0; i < S_COUNT; i++) {
      cdf += sMarginal[i];
      if (cdf >= q) return sGrid[i];
    }
    return sGrid[S_COUNT - 1];
  };
  const sLow = quantileS(0.10);
  const sHigh = quantileS(0.90);

  // Count distinct fresh controlled exposures per rep band.
  const freshByBand: Record<RepBand, Set<string>> = { low: new Set(), mid: new Set(), high: new Set() };
  const freshObs: CapacityObservation[] = [];
  for (const o of validObs) {
    if (o.setIndex === 0 && !o.shortRest && o.technique === 'controlled' && !o.failedAttempt && o.role === 'ordinary') {
      freshByBand[o.band].add(o.exposureKey);
      freshObs.push(o);
    }
  }
  const bandsWithEnough = (['low', 'mid', 'high'] as RepBand[]).filter((b) => freshByBand[b].size >= 2);
  const freshTotal = new Set(freshObs.map((o) => o.exposureKey)).size;

  // Detect conflicting signals across recent fresh observations or qualitative/numeric disagreement.
  let conflicting = false;
  const recentFresh = freshObs.slice(-8);
  for (const o of recentFresh) {
    if (o.rir !== null && (o.effort === 'easy' || o.effort === 'too_easy') && o.rir <= 1) {
      conflicting = true;
      break;
    }
    const nPred = 1 + (sMean / o.load - 1) / kMean;
    const expected = o.rir !== null ? o.rir : effortInterval(o.effort);
    if (typeof expected === 'number') {
      if (Math.abs(nPred - o.reps - expected) > 3.5) {
        conflicting = true;
        break;
      }
    } else if (o.effort !== null) {
      const m = nPred - o.reps;
      if (m < expected.lo - 3.5 || (Number.isFinite(expected.hi) && m > expected.hi + 3.5)) {
        conflicting = true;
        break;
      }
    }
  }
  // Cross-band conflict: compare two most recent observations from different bands under default k0.
  if (!conflicting && recentFresh.length >= 2) {
    const impliedS = recentFresh.map((o) => {
      const reserveMid = o.rir !== null ? o.rir : o.effort === 'maximal' ? 0 : o.effort === 'hard' ? 1.5 : o.effort === 'ok' ? 2.5 : o.effort === 'easy' ? 4 : o.effort === 'too_easy' ? 5 : 2;
      return { band: o.band, est: o.load * (1 + K_PRIOR_MEAN * (o.reps + reserveMid - 1)) };
    });
    const minEst = Math.min(...impliedS.map((x) => x.est));
    const maxEst = Math.max(...impliedS.map((x) => x.est));
    if (observedBands.length >= 2 && minEst > 0 && (maxEst - minEst) / minEst > 0.22 && bandsWithEnough.length < 2) {
      conflicting = true;
    }
  }

  const shapeIdentifiable = bandsWithEnough.length >= 2 && freshTotal >= 4 && !conflicting && kSd < 0.85 * K_PRIOR_SD;
  const kEffective = shapeIdentifiable ? kMean : K_PRIOR_MEAN;

  const profileStatus: CapacityProfileSummary['profileStatus'] =
    exposureCount < 2
      ? 'insufficient'
      : conflicting
        ? 'conflicting'
        : shapeIdentifiable
          ? 'individualized'
          : observedBands.length <= 1
            ? 'single_band'
            : 'insufficient';

  const relSpread = sMean > 0 ? (sHigh - sLow) / sMean : 1;
  const uncertainty: CapacityProfileSummary['uncertainty'] =
    exposureCount < 2 || conflicting || relSpread > 0.24
      ? 'high'
      : exposureCount >= 4 && shapeIdentifiable && relSpread < 0.14
        ? 'low'
        : 'medium';

  const exploration = recommendExplorationBand(profileStatus, observedBands, exposureCount);

  return {
    summary: {
      modelVersion: CAPACITY_MODEL_VERSION,
      loadModel,
      estimated1RM: exposureCount >= 2 ? round3(sMean) : null,
      heuristicRange: exposureCount >= 2 ? { low: round3(sLow), high: round3(sHigh), kind: 'heuristic_posterior_span' } : null,
      shapeK: shapeIdentifiable ? round3(kMean) : null,
      shapeIdentifiable,
      profileStatus,
      uncertainty,
      observations: exposureCount,
      observedBands,
      bandAnchors: anchors,
      recommendedExplorationBand: exploration,
    },
    sGrid,
    kGrid,
    weights,
    sMean: round3(sMean),
    kMean,
    kEffective,
    kSd,
  };
}

/** Predict feasibility and expected/conservative reserve for a candidate (effectiveLoad, reps, setIndex). */
export function predictFeasibility(
  model: CapacityModel,
  effectiveLoad: number,
  reps: number,
  setIndex = 0,
): { feasibleProb: number; expectedReserve: number; conservativeReserve: number; expectedLoadAtReps: number } {
  if (!model.weights.length || !(effectiveLoad > 0) || !(reps > 0)) {
    return { feasibleProb: 0, expectedReserve: -10, conservativeReserve: -10, expectedLoadAtReps: 0 };
  }
  const fatigue = Math.min(setIndex, 3) * 0.75;
  const sLen = model.sGrid.length;
  const kLen = model.kGrid.length;
  const useFixedK = !model.summary.shapeIdentifiable;
  const reserves: Array<{ r: number; w: number }> = [];
  let feasibleProb = 0;
  let expectedReserve = 0;
  let expectedLoadAtReps = 0;

  for (let i = 0; i < sLen; i++) {
    const s = model.sGrid[i];
    for (let j = 0; j < kLen; j++) {
      const w = model.weights[i * kLen + j];
      if (w < 1e-8) continue;
      const k = useFixedK ? model.kEffective : model.kGrid[j];
      const nMax = 1 + (s / effectiveLoad - 1) / k;
      const reserve = nMax - fatigue - reps;
      // Smooth feasibility transition across ~0.5 rep boundary to avoid grid step artifacts.
      const prob = 1 / (1 + Math.exp(-reserve / 0.6));
      feasibleProb += w * prob;
      expectedReserve += w * reserve;
      expectedLoadAtReps += w * (s / (1 + k * (reps - 1)));
      reserves.push({ r: reserve, w });
    }
  }

  reserves.sort((a, b) => a.r - b.r);
  let cdf = 0;
  let conservativeReserve = reserves[0]?.r ?? -10;
  for (const item of reserves) {
    cdf += item.w;
    if (cdf >= 0.20) {
      conservativeReserve = item.r;
      break;
    }
  }

  return {
    feasibleProb: +feasibleProb.toFixed(4),
    expectedReserve: round3(expectedReserve),
    conservativeReserve: round3(conservativeReserve),
    expectedLoadAtReps: round3(expectedLoadAtReps),
  };
}

/** Bounded [0, 1] indicator for how informative probing a candidate rep band is for upcoming decisions. */
export function expectedInformationGain(profile: CapacityProfileSummary, candidateBand: RepBand): number {
  if (profile.profileStatus === 'single_band' && profile.recommendedExplorationBand === candidateBand) {
    return 1.0;
  }
  if (profile.profileStatus === 'conflicting') {
    return 0.5;
  }
  if (profile.profileStatus === 'insufficient' && !profile.observedBands.includes(candidateBand)) {
    return 0.4;
  }
  return 0;
}
