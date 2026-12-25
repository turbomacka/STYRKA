import type { Experience, Exposure, Recommendation, SetResult } from './decision_engine';
import type { PlannedSetTarget } from './model';
import {
  expectedInformationGain,
  fitCapacityProfile,
  predictFeasibility,
  type CapacityProfileSummary,
} from './capacityProfile';

/** Product heuristics, not physiological measurements. See the adaptation implementation plan. */
export const ADAPTIVE_POLICY = { version: 'ADAPTIVE/2.5.0', confirmation: 2, hardConfirmation: 3, extraReps: 2, doseRepRatio: .8, retryWins: 2 } as const;
export type TrainingLevel = { kg: number; reps: number; sets: number };
export type AdaptiveEvidence = {
  version: string;
  confirmed: TrainingLevel | null;
  attempted: TrainingLevel | null;
  chosenDose: TrainingLevel | null;
  workingDose?: TrainingLevel | null;
  trialBaseline?: TrainingLevel | null;
  chosenReason?: 'manual' | 'problem' | null;
  chosenDimensions?: Array<'load'|'reps'|'sets'>;
  capacity: { estimatedMax: number | null; observations: number; confidence: 'low' | 'medium' };
  capacityProfile?: CapacityProfileSummary;
  completedReps: number;
  decision: string;
};
export type ProgressionOptions = {
  previous: Recommendation; history: Exposure[]; capacityHistory?: Exposure[]; experience?: Experience; increment: number;
  impactedRegion: boolean; hold?: boolean; maxLoadKg?: number; minKg?: number;
  loadModel?: 'mass' | 'ordinal' | 'assistance' | 'added' | 'reps';
  availableLoads?: number[]; bodyweightKg?: number | null;
  supplied1RM?: number | null;
  allowStrategicVariation?: boolean;
  nowUtc?: string;
};
const done = (e: Exposure) => e.sets.filter(s => s.kind === 'work' && s.status === 'done' && Number.isFinite(s.actualKg) && s.actualKg >= 0 && Number.isFinite(s.actualReps) && s.actualReps > 0);
const ordinary = (e: Exposure) => done(e).filter(s=>s.role!=='extra').slice(0,e.plannedSets ?? e.sets.filter(s=>s.kind==='work'&&s.role!=='extra').length);
const same = (a: TrainingLevel, b: TrainingLevel) => Math.abs(a.kg-b.kg) < .001 && a.reps === b.reps && a.sets === b.sets;
const goodRir = (w: SetResult[]) => w.length > 0 && w.every(s => s.rir !== null && s.rir >= 2 && s.rir <= 10);
const positiveFeeling = (s:SetResult) => ['too_easy','easy','ok'].includes(s.effort??'');
const easyFeeling = (s:SetResult) => s.effort==='easy'||s.effort==='too_easy';
const conflict = (s:SetResult) => s.technique==='poor' || (easyFeeling(s) && s.rir!==null && s.rir<=1);
/** Qualitative difficulty is not an exact reserve. Keep the provenance of each hold. */
const effortHold = (w:SetResult[]): string | null => {
  if(w.some(conflict))return 'EFFORT_CONFLICT_HOLD';
  if(w.some(s=>s.effort==='too_heavy'))return 'LEGACY_TOO_HEAVY_HOLD';
  if(w.filter(s=>s.effort==='maximal'||s.rir===0).length>=Math.ceil(w.length/2))return w.some(s=>s.effort==='maximal')?'MAXIMAL_EFFORT_HOLD':'NUMERIC_RESERVE_HOLD';
  return w.filter(s=>s.rir!==null&&s.rir<=1).length>w.length/2?'NUMERIC_RESERVE_HOLD':null;
};
const highEffort = (w:SetResult[]) => effortHold(w)!==null;
const predominantlyHard = (w:SetResult[]) => w.filter(s=>s.effort==='hard').length>w.length/2;
const uniform = (w:SetResult[]) => w.length>0 && w.every(s=>s.technique!=='poor') && Math.max(...w.map(s=>s.actualKg))-Math.min(...w.map(s=>s.actualKg))<.001 && Math.max(...w.map(s=>s.actualReps))-Math.min(...w.map(s=>s.actualReps))<=1;
const isPlannedMixed = (w:SetResult[]) => w.length>=2 && w.every(s=>s.technique!=='poor') && (Math.max(...w.map(s=>s.plannedKg))-Math.min(...w.map(s=>s.plannedKg))>.001 || Math.max(...w.map(s=>s.plannedReps))-Math.min(...w.map(s=>s.plannedReps))>0);
const isTopAndBackoff = (w:SetResult[], direction: number): boolean => {
  if (w.length < 2 || !w.every(s => s.technique !== 'poor')) return false;
  const first = w[0], rest = w.slice(1);
  // Genuine descending top + backoff pattern only (never dropped last set or bumped last set).
  const firstHeavier = rest.every(s => direction * (first.actualKg - s.actualKg) > .001);
  const restUniformLoad = Math.max(...rest.map(s => s.actualKg)) - Math.min(...rest.map(s => s.actualKg)) < .001;
  const restMoreReps = rest.every(s => s.actualReps > first.actualReps);
  return firstHeavier && restUniformLoad && restMoreReps;
};
const primarySet = (w: SetResult[], direction: number): SetResult =>
  w.reduce((best, s) => direction * (s.actualKg - best.actualKg) > .001 || (Math.abs(s.actualKg - best.actualKg) <= .001 && s.actualReps > best.actualReps) ? s : best, w[0]);

function snapDown(value: number, increment: number, availableLoads?: number[], minKg = 0, maxKg = Infinity): number | null {
  const ceiling = Math.min(value, maxKg);
  if (availableLoads?.length) {
    const feasible = availableLoads.filter(x => x >= minKg && x <= ceiling + 1e-9);
    return feasible.length ? Math.max(...feasible) : null;
  }
  const snapped = +(Math.floor((ceiling + 1e-9) / increment) * increment).toFixed(3);
  return snapped >= minKg ? snapped : null;
}

function snapNextUp(baseKg: number, direction: number, increment: number, availableLoads?: number[], minKg = 0, maxKg = Infinity): number | null {
  const available = availableLoads?.filter(x => direction * (x - baseKg) > .001 && x >= minKg && x <= maxKg).sort((x, y) => direction * (x - y));
  if (availableLoads?.length) return available?.[0] ?? null;
  const cand = +(baseKg + direction * increment).toFixed(3);
  return cand >= minKg && cand <= maxKg ? cand : null;
}

/** Per-exposure robust estimate backed by the unified capacity profile; warmups never define capacity. */
export function estimateCapacity(history: Exposure[], model: ProgressionOptions['loadModel'] = 'mass', bodyweightKg?: number | null): AdaptiveEvidence['capacity'] {
  if (model !== 'mass') return { estimatedMax: null, observations: 0, confidence: 'low' };
  const fit = fitCapacityProfile(history, model, { bodyweightKg });
  const obs = fit.summary.observations;
  return {
    estimatedMax: obs >= 2 ? fit.summary.estimated1RM : null,
    observations: obs,
    confidence: obs >= 3 && fit.summary.uncertainty !== 'high' ? 'medium' : 'low',
  };
}

/** Replay currently valid observations; cached plan evidence cannot survive deletion by itself.
 * Self-rated experience is intentionally never read by this function.
 */
export function adaptiveNext(a: ProgressionOptions): Recommendation {
  const model=a.loadModel??'mass', direction=model==='assistance'?-1:1, seen=new Set<string>();
  const history=a.history.filter(e=>{if(e.exerciseId!==a.previous.exerciseId||e.id&&seen.has(e.id))return false;if(e.id)seen.add(e.id);return true;}).sort((x,y)=>x.whenUtc.localeCompare(y.whenUtc)||(x.id??'').localeCompare(y.id??''));
  const level=(w:SetResult[]):TrainingLevel=>({kg:direction===1?Math.min(...w.map(s=>s.actualKg)):Math.max(...w.map(s=>s.actualKg)),reps:Math.min(...w.map(s=>s.actualReps)),sets:w.length});
  const harder=(p:TrainingLevel,c:TrainingLevel)=>direction*(p.kg-c.kg)>.001 || (Math.abs(p.kg-c.kg)<.001&&(p.reps>c.reps||p.sets>c.sets));
  const fulfilled=(e:Exposure,w=ordinary(e))=>e.complete&&!e.voluntaryAbort&&w.length>0&&w.every(s=>s.technique!=='poor'&&s.actualReps>=s.plannedReps&&direction*(s.actualKg-s.plannedKg)>=-.001);
  const trials=new Set<number>(), successes=new Set<number>();
  const failed=new Map<string,{index:number;count:number;baseline:TrainingLevel}>(),key=(p:TrainingLevel)=>`${p.kg}:${p.reps}:${p.sets}`;
  let confirmed:TrainingLevel|null=null, working:TrainingLevel|null=null, pending:TrainingLevel|null=null, wins=0;
  let chosen:TrainingLevel|null=null, chosenReason:AdaptiveEvidence['chosenReason']=null, dimensions:NonNullable<AdaptiveEvidence['chosenDimensions']>=[], chosenAt=-1;
  let latestMissBaseline:TrainingLevel|null=null, failureAt=-1, failureCount=0, releasedAt=-1, manualAt=-1;
  let oneOffLightAt=-1, prevActualKg:number|null=null;
  for(const [index,e] of history.entries()) {
    const w=ordinary(e); if(!w.length)continue;
    const actual=level(w), prior=index>0?ordinary(history[index-1]):[];
    const repeatedPartial=a.impactedRegion&&e.finished===true&&index>0&&history[index-1].finished===true&&prior.length>0&&same(level(prior),actual);
    if(e.voluntaryAbort&&!repeatedPartial)continue;
    const consistent=uniform(w), plannedMixed=isPlannedMixed(w), full=e.complete&&!e.voluntaryAbort;
    const originalLoad=(s:SetResult)=>s.originalKg??e.originalKg??s.plannedKg;
    const originalReps=(s:SetResult)=>s.originalReps??e.plannedTargetReps;
    const planned:TrainingLevel={kg:originalLoad(w[0]),reps:originalReps(w[0]),sets:e.plannedSets??w.length};
    const declinedExistingTrial=chosen!==null&&same(actual,chosen)&&harder(planned,chosen);
    const changedLoad=consistent&&w.every(s=>Math.abs(s.actualKg-originalLoad(s))>=a.increment-.001);
    const reducedLoad=changedLoad&&w.every(s=>direction*(originalLoad(s)-s.actualKg)>0);
    const reducedSets=e.finished===true&&actual.sets<planned.sets&&w.every(s=>s.actualReps>=s.plannedReps);
    const repeatedReduction=w.every(s=>s.actualReps<Math.max(s.plannedReps,originalReps(s)))&&history.slice(Math.max(0,index-5),index).some(h=>{
      const old=ordinary(h);return old.length===w.length&&old.length>0&&same(level(old),actual)&&old.every(s=>s.technique!=='poor'&&s.actualReps<Math.max(s.plannedReps,s.originalReps??h.plannedTargetReps));
    });
    const reducedReps=consistent&&(w.every(s=>s.actualReps<=Math.max(s.plannedReps,originalReps(s))*ADAPTIVE_POLICY.doseRepRatio)||repeatedReduction);
    const problemChoice=a.impactedRegion&&(full||e.finished===true)&&consistent&&(reducedReps||reducedLoad||reducedSets);
    // Autonomy without punishment: a single substantially lighter session (>15% below confirmed, no pain/impactedRegion)
    // does not erase confirmed baseline capacity; repeating it adapts the baseline on session 2.
    const priorWasSubstantiallyLighter=prevActualKg!==null&&confirmed!==null&&prevActualKg<=confirmed.kg*0.85+0.001;
    const oneOffLighter=!a.impactedRegion&&confirmed!==null&&model==='mass'&&full&&consistent&&reducedLoad&&actual.kg<confirmed.kg*0.85-0.001&&!highEffort(w)&&w.every(positiveFeeling)&&!priorWasSubstantiallyLighter;
    if(oneOffLighter) {
      oneOffLightAt=index;
      prevActualKg=actual.kg;
      pending=null;
      wins=0;
      continue;
    }
    prevActualKg=actual.kg;
    // A changed load plus uniformly changed reps is a choice with positive/passable evidence.
    // Missing reps on the unchanged app trial are never a choice merely because it felt 'ok'.
    const manualChoice=full&&changedLoad&&(w.every(s=>s.actualReps>=Math.min(s.plannedReps,originalReps(s)))||!highEffort(w)&&(w.every(positiveFeeling)||goodRir(w)));
    const keepProblemChoice=chosenReason==='problem'&&chosen!==null&&harder(actual,chosen);
    if(problemChoice || manualChoice&&!keepProblemChoice) {
      if(!chosen||!same(chosen,actual)) {
        chosen={...actual};chosenAt=index;pending=null;wins=0;
        dimensions=[...(changedLoad?['load' as const]:[]),...(w.some(s=>s.actualReps!==originalReps(s))?['reps' as const]:[]),...(reducedSets?['sets' as const]:[])];
      }
      chosenReason=problemChoice?'problem':'manual';working={...actual};manualAt=index;
    }
    const selectedSuccess=!declinedExistingTrial&&(manualChoice || problemChoice&&full);
    const success=!declinedExistingTrial&&(fulfilled(e,w)||selectedSuccess);
    // Prefer the trial anchor only if the current history still supports it.
    const recorded=e.attemptBaseline;
    const supported=recorded&&history.slice(0,index).some(h=>{const old=ordinary(h);return old.length>0&&((uniform(old)&&same(level(old),recorded))||(isPlannedMixed(old)&&same({kg:primarySet(old,direction).actualKg,reps:primarySet(old,direction).actualReps,sets:old.length},recorded)));});
    const anchor=supported?recorded:chosen??confirmed??working;
    if(!selectedSuccess&&full&&(declinedExistingTrial||!fulfilled(e,w))&&anchor&&harder(planned,anchor)&&!plannedMixed) {
      trials.add(index);const id=key(planned),old=failed.get(id);failureCount=(old?.count??0)+1;failureAt=index;
      failed.set(id,{index,count:failureCount,baseline:{...anchor}});latestMissBaseline={...anchor};
    }
    if(success) {
      successes.add(index);
      if(!consistent) {
        if(plannedMixed && !keepProblemChoice && working===null) {
          const top=primarySet(w,direction);
          working={kg:top.actualKg,reps:top.actualReps,sets:w.length};
        }
        pending=null;wins=0;continue;
      }
      if(pending&&same(actual,pending))wins++;else{pending={...actual};wins=1;}
      // Confirmation depends on observation quality and risk, never on self-rated experience.
      // Single-set work requires 3 passes; multi-set work conservatively requires 2 comparable passes.
      const required=w.length===1?3:ADAPTIVE_POLICY.confirmation;
      if(!keepProblemChoice)working={...actual};
      if(wins>=required) {
        confirmed={...actual};
        if(chosen&&index>chosenAt&&harder(actual,chosen)) {
          // Confirming more reps does not remove an independently selected load/set limit.
          // Re-establish each changed dimension only from performance in that dimension.
          const retained=dimensions.filter(d=>d==='load'?direction*(actual.kg-chosen!.kg)<=.001:d==='reps'?actual.reps<=chosen!.reps:actual.sets<=chosen!.sets);
          if(retained.length) {
            chosen={kg:retained.includes('load')?chosen.kg:actual.kg,reps:retained.includes('reps')?chosen.reps:actual.reps,sets:retained.includes('sets')?chosen.sets:actual.sets};
            dimensions=retained;chosenAt=index;working={...chosen};
          } else {chosen=null;chosenReason=null;dimensions=[];working={...actual};}
          releasedAt=index;
        }
      }
    } else {pending=null;wins=0;}
  }
  const latest=history.at(-1),work=latest?ordinary(latest):[];
  const fit = fitCapacityProfile(a.capacityHistory ?? history, model, { bodyweightKg: a.bodyweightKg, supplied1RM: a.supplied1RM, nowUtc: a.nowUtc });
  const capacity: AdaptiveEvidence['capacity'] = {
    estimatedMax: model === 'mass' && fit.summary.observations >= 2 ? fit.summary.estimated1RM : null,
    observations: model === 'mass' ? fit.summary.observations : 0,
    confidence: model === 'mass' && fit.summary.observations >= 3 && fit.summary.uncertainty !== 'high' ? 'medium' : 'low',
  };
  let r={...a.previous,reasons:[] as string[]};
  const finish=(reason:string,attempted:TrainingLevel|null=null,baseline:TrainingLevel|null=null,setTargets?:PlannedSetTarget[]):Recommendation=>{
    let finalTargets = setTargets;
    const cap=a.maxLoadKg??Infinity;
    if(r.kg!==null&&r.kg>cap) {
      const maximum=cap,feasible=a.availableLoads?.filter(x=>x<=maximum);
      r.kg=feasible?.length?Math.max(...feasible):a.availableLoads?.length?null:Math.floor((maximum+1e-9)/a.increment)*a.increment;r.reasons.push('USER_MAX_LOAD_CAP');
    }
    if(finalTargets) {
      finalTargets=finalTargets.map(t=>{
        if(t.kg===null||t.kg<=cap)return t;
        const snapped=snapDown(cap,a.increment,a.availableLoads,a.minKg??0,cap);
        return {...t,kg:snapped};
      });
      if(finalTargets.some(t=>t.kg===null) || finalTargets.every(t=>t.kg===finalTargets![0].kg && t.reps===finalTargets![0].reps)) finalTargets=undefined;
    }
    const extraReasons = fit.summary.profileStatus === 'conflicting' && reason !== 'EFFORT_CONFLICT_HOLD' ? ['CAPACITY_PROFILE_UNCERTAIN'] : [];
    const { setTargets: _unusedTargets, ...rWithoutTargets } = r;
    void _unusedTargets;
    return {
      ...rWithoutTargets,
      ...(finalTargets ? { setTargets: finalTargets } : {}),
      reasons:[reason,...extraReasons,...r.reasons],
      adaptive:{
        version:ADAPTIVE_POLICY.version,confirmed,attempted,chosenDose:chosen,workingDose:working,trialBaseline:baseline,
        chosenReason,chosenDimensions:dimensions,capacity,capacityProfile:fit.summary,
        completedReps:latest?done(latest).reduce((n,s)=>n+s.actualReps,0):0,decision:reason,
      },
    };
  };
  if(!latest||!work.length)return finish('NO_EXPOSURE_YET');
  if(failureAt===history.length-1&&latestMissBaseline) {r={...r,...latestMissBaseline};working={...latestMissBaseline};return finish('TRIAL_RETURN_TO_CONFIRMED');}
  if(chosenReason==='problem'&&chosen)r={...r,...chosen};
  if(latest.voluntaryAbort||!latest.complete)return finish(chosen?'USER_DOSE_ADAPTED':'PARTIAL_NOT_FAILURE');
  if(work.some(s=>s.technique==='poor'))return finish('TECHNIQUE_NOT_CONTROLLED');
  const enoughEasyLatest=work.filter(easyFeeling).length>=Math.max(work.length===1?1:2,Math.ceil(work.length*2/3))&&!work.some(s=>['hard','maximal','too_heavy'].includes(s.effort??'')||(s.rir!==null&&s.rir<=1));
  if(oneOffLightAt===history.length-1&&confirmed!==null) {
    r.kg=enoughEasyLatest
      ? confirmed.kg
      : (snapDown(confirmed.kg*0.95,a.increment,a.availableLoads,a.minKg??0,a.maxLoadKg??Infinity)??confirmed.kg);
    r.reps=confirmed.reps;
    r.sets=confirmed.sets;
    return finish('ONE_OFF_LIGHTER_SESSION_KEEPS_BASELINE');
  }
  const actual=level(work),consistent=uniform(work),plannedMixed=isPlannedMixed(work),topBackoff=isTopAndBackoff(work,direction),success=successes.has(history.length-1);
  // Planned mixed sets and controlled top+backoff sets contribute observations and advance cleanly
  // without collapsing to MIXED_WORK_DOSE_HOLD or global minimum weight.
  if(!consistent && (plannedMixed&&success || (topBackoff && work.every(s=>positiveFeeling(s)||s.rir!==null&&s.rir>=2)))) {
    const primary = primarySet(work, direction);
    const baseLevel = working ?? { kg: primary.actualKg, reps: primary.actualReps, sets: work.length };
    if (chosenReason === 'problem' && chosen) {
      r = { ...r, ...chosen };
      return finish('USER_DOSE_ADAPTED');
    }
    r = { ...r, kg: baseLevel.kg, reps: baseLevel.reps, sets: r.sets };
    if (a.hold) return finish('RECOVERY_HOLD');
    if (effortHold(work)) return finish(effortHold(work)!);
    // Keep anchor stable after mixed variation; report conflicting signals transparently.
    return finish(fit.summary.profileStatus === 'conflicting' ? 'CAPACITY_PROFILE_UNCERTAIN' : plannedMixed ? 'MANUAL_WORKING_DOSE' : 'WAIT_FOR_SECOND_CONFIRMED_PASS');
  }
  if(!success) {
    if(chosen){r={...r,...chosen};return finish(chosenReason==='problem'?'USER_DOSE_ADAPTED':'MANUAL_WORKING_DOSE');}
    if(latest.shortObservedRest)return finish('SHORT_OBSERVED_REST_HOLD');
    // Mixed or lowered loads do not show lost strength at the prescribed load.
    const comparableMiss=(e:Exposure,i:number)=>e.complete&&!e.voluntaryAbort&&!e.shortObservedRest&&!successes.has(i)&&!trials.has(i)&&ordinary(e).every(s=>Math.abs(s.actualKg-s.plannedKg)<.001);
    if(history.length>=2&&history.slice(-2).every((e,i)=>comparableMiss(e,history.length-2+i))) {
      const kg=r.kg??actual.kg;
      if(model==='ordinal')r.kg=a.availableLoads?.length?(a.availableLoads.filter(x=>x<kg).sort((x,y)=>y-x)[0]??Math.min(...a.availableLoads)):Math.max(a.minKg??0,kg-a.increment);
      else if(model==='reps')r.reps=Math.max(1,r.reps-1);
      else r.kg=direction===-1?kg+a.increment:Math.max(a.minKg??0,Math.floor((kg-Math.max(a.increment,kg*.05)+1e-9)/a.increment)*a.increment);
      return finish('TWO_CONSECUTIVE_MISSES');
    }
    return finish(work.some(s=>Math.abs(s.actualKg-s.plannedKg)>.001)?'MIXED_WORK_DOSE_HOLD':'FIRST_MISS_HOLD');
  }
  if(!consistent)return finish('MIXED_WORK_DOSE_HOLD');
  if(chosenReason!=='problem')r={...r,...actual};
  if(releasedAt===history.length-1)return finish('DOSE_REESTABLISHED');
  const effortReason=effortHold(work);
  if(effortReason)return finish(effortReason);
  if(a.hold)return finish(chosenReason==='problem'?'USER_DOSE_ADAPTED':'RECOVERY_HOLD');
  if(predominantlyHard(work)) {
    // Three consecutive comparable successes at this dose support a small trial.
    // Unknown/poor technique, maximal work, a miss or a new dose resets this evidence.
    const recent=history.slice(-ADAPTIVE_POLICY.hardConfirmation);
    if(recent.length<ADAPTIVE_POLICY.hardConfirmation || !recent.every(e=>{
      const w=ordinary(e);return fulfilled(e,w)&&uniform(w)&&same(level(w),actual)&&w.every(s=>s.technique==='controlled'&&s.effort!=='maximal'&&(s.rir===null||s.rir>=2))&&!highEffort(w);
    }))return finish('HARD_EFFORT_CONFIRMATION');
  }
  const enoughEasy=work.filter(easyFeeling).length>=Math.max(work.length===1?1:2,Math.ceil(work.length*2/3))&&!work.some(s=>['hard','maximal','too_heavy'].includes(s.effort??'')||(s.rir!==null&&s.rir<=1));
  const priorSimilar=history.slice(0,-1).some(h=>{const old=ordinary(h);return old.length>0&&same(level(old),actual)&&fulfilled(h,old);});
  const quickTrial=chosenReason!=='problem'&&enoughEasy&&(work.length>1||priorSimilar)&&(chosenReason!=='manual'||manualAt===history.length-1);
  let reviewTrial=false;
  if(chosenReason==='problem'&&chosen) {
    const stable=history.slice(chosenAt+1).filter((e,i)=>successes.has(chosenAt+1+i)&&!highEffort(ordinary(e))&&uniform(ordinary(e))&&same(level(ordinary(e)),chosen!));
    reviewTrial=stable.length>=2&&(enoughEasy||goodRir(work))||stable.length>=3&&work.every(positiveFeeling);
    if(!reviewTrial)return finish('USER_DOSE_ADAPTED');
  }
  const maybeStrategicVariation = (anchorKg: number, anchorReps: number): PlannedSetTarget[] | undefined => {
    if (!a.allowStrategicVariation || model !== 'mass' || r.sets < 2 || r.mode === 'light' || a.hold || a.impactedRegion || chosenReason || failureAt >= 0) return undefined;
    if (isPlannedMixed(work) || fit.summary.profileStatus !== 'single_band' || !fit.summary.recommendedExplorationBand || fit.summary.observations < 2) return undefined;
    const probeBand = fit.summary.recommendedExplorationBand;
    if (expectedInformationGain(fit.summary, probeBand) <= 0) return undefined;
    const maxCap = a.maxLoadKg ?? Infinity;
    const minCap = a.minKg ?? 0;
    if (probeBand === 'low') {
      const probeReps = Math.min(4, Math.max(3, anchorReps - 2));
      if (probeReps >= anchorReps) return undefined;
      const step1 = snapNextUp(anchorKg, 1, a.increment, a.availableLoads, minCap, maxCap);
      const step2 = step1 !== null ? snapNextUp(step1, 1, a.increment, a.availableLoads, minCap, maxCap) : null;
      const candidates = [step2, step1].filter((x): x is number => x !== null && x > anchorKg && x <= anchorKg * 1.12 + 1e-9);
      const probeKg = candidates.find(kg => {
        const pred = predictFeasibility(fit, kg, probeReps, 0);
        return pred.feasibleProb >= 0.72 && pred.conservativeReserve >= 0.8;
      });
      if (probeKg === undefined) return undefined;
      return [
        { kg: probeKg, reps: probeReps, role: 'variation' },
        ...Array.from({ length: r.sets - 1 }, () => ({ kg: anchorKg, reps: anchorReps, role: 'anchor' as const })),
      ];
    }
    if (probeBand === 'mid') {
      const backoffReps = Math.max(7, Math.min(8, anchorReps + 3));
      const backoffKg = snapDown(anchorKg * 0.85, a.increment, a.availableLoads, minCap, maxCap);
      if (backoffKg === null || backoffKg >= anchorKg || backoffKg <= 0) return undefined;
      const pred = predictFeasibility(fit, backoffKg, backoffReps, 1);
      if (pred.feasibleProb < 0.75) return undefined;
      return [
        { kg: anchorKg, reps: anchorReps, role: 'top' },
        ...Array.from({ length: r.sets - 1 }, () => ({ kg: backoffKg, reps: backoffReps, role: 'backoff' as const })),
      ];
    }
    return undefined;
  };
  const isFreshWeightTrial = Boolean(latest.attempted && (!confirmed || Math.abs(actual.kg - confirmed.kg) > 0.001));
  const controlledOk = work.every(s => s.effort === 'ok' && s.technique === 'controlled' && (s.rir === null || s.rir >= 2));
  if(!quickTrial&&!reviewTrial&&(!confirmed||!same(actual,confirmed))) {
    if(controlledOk&&!chosenReason&&!a.hold&&!a.impactedRegion&&failureAt<0&&!isFreshWeightTrial&&actual.reps<r.bandMax&&fit.summary.observations>=2) {
      const effNow=model==='assistance'?(a.bodyweightKg??0)-actual.kg:model==='added'?(a.bodyweightKg??0)+actual.kg:actual.kg;
      const massLikeNow=model==='mass'||model==='added'||(model==='assistance'&&effNow>0);
      const retryOk=!failed.has(key({...actual,reps:actual.reps+1}));
      if(retryOk&&(!massLikeNow||predictFeasibility(fit,effNow,actual.reps+1,0).feasibleProb>=0.70)) {
        r.reps=actual.reps+1;
        return finish('DOUBLE_PROGRESS_REPS',{kg:r.kg!,reps:r.reps,sets:r.sets},{...actual});
      }
    }
    const varTargets = !chosenReason ? maybeStrategicVariation(r.kg!, r.reps) : undefined;
    if (varTargets) {
      r.kg = varTargets[0].kg;
      r.reps = varTargets[0].reps;
      return finish('STRATEGIC_VARIATION_PLANNED', null, null, varTargets);
    }
    return finish(chosenReason==='manual'?'MANUAL_WORKING_DOSE':'WAIT_FOR_SECOND_CONFIRMED_PASS');
  }
  const positiveAfter=(index:number)=>history.slice(index+1).filter((e,i)=>successes.has(index+1+i)&&!highEffort(ordinary(e))).length;
  if(failureAt>=0&&positiveAfter(failureAt)<ADAPTIVE_POLICY.retryWins+Math.min(4,failureCount-1))return finish('TRIAL_RETRY_WAIT');
  const canRetry=(target:TrainingLevel)=>{const old=failed.get(key(target));if(!old)return true;const stronger=actual.reps>old.baseline.reps||work.every(s=>s.rir!==null&&s.rir>=3);return positiveAfter(old.index)>=(old.count>=2&&!stronger?6:ADAPTIVE_POLICY.retryWins);};
  const base=chosenReason==='problem'&&chosen?chosen:actual;
  const attempt=(reason:string)=>finish(quickTrial?'EASY_SELECTED_DOSE_TRIAL':reviewTrial?'USER_DOSE_REVIEW_TRIAL':reason,{kg:r.kg!,reps:r.reps,sets:r.sets},{...base});
  const candidate=snapNextUp(base.kg,direction,a.increment,a.availableLoads,a.minKg??0,a.maxLoadKg??Infinity);
  const canMoveWeight = candidate !== null && model !== 'reps' && !(chosenReason === 'problem' && dimensions.includes('load') && !reviewTrial);
  const effective = model === 'assistance' ? (a.bodyweightKg ?? 0) - base.kg : model === 'added' ? (a.bodyweightKg ?? 0) + base.kg : base.kg;
  const candidateEffective = candidate !== null ? effective + direction * (candidate - base.kg) : effective;
  if(model==='added'&&a.bodyweightKg==null)return finish('BODYWEIGHT_UNKNOWN_HOLD');

  const isMassLike = model === 'mass' || model === 'added' || (model === 'assistance' && effective > 0);
  const epleySupportedAt = (targetReps: number): boolean => {
    if (!isMassLike) return true;
    if (!(effective > 0) || candidateEffective <= 0) return false;
    const reserve = goodRir(work) ? 1 : 0;
    const supported = effective * (1 + (Math.min(base.reps, 12) + reserve) / 30) / (1 + targetReps / 30);
    return candidateEffective <= supported + 1e-9;
  };
  const relJump = candidate !== null && effective > 0 ? Math.abs(candidateEffective - effective) / effective : Infinity;
  const hasGoodMargin = goodRir(work) || enoughEasy;
  // Prevent stimulus crash when stepping up in load (e.g. 50x10 -> 55x6, never 52.5x3; 60x6 -> 62.5x4).
  const nextStepReps = Math.max(r.bandMin, Math.min(r.bandMax, base.reps - 2));
  const isHardHold = predominantlyHard(work);
  const stepOkForReps = (targetReps: number, sameReps: boolean): boolean => {
    if (!canMoveWeight || candidate === null || !canRetry({ kg: candidate, reps: targetReps, sets: base.sets })) return false;
    if (!isMassLike) return true;
    const jumpCap = sameReps ? 0.08 : 0.10;
    if (relJump > jumpCap) return false;
    const pred = predictFeasibility(fit, candidateEffective, targetReps, 0);
    const modelOk = sameReps
      ? pred.feasibleProb >= 0.72 && pred.conservativeReserve >= 1.2
      : pred.feasibleProb >= 0.65 && pred.conservativeReserve >= 0.8;
    return modelOk || (!sameReps && epleySupportedAt(targetReps));
  };
  const allowProportionalJump =
    quickTrial && isMassLike && !a.impactedRegion && !isHardHold && !reviewTrial &&
    canMoveWeight && candidate !== null &&
    (base.reps > r.bandMax || (!chosenReason && fit.summary.observations >= 2));
  if (allowProportionalJump) {
    const propReps = base.reps > r.bandMax ? r.bandMax : nextStepReps;
    const maxJumpKg = direction === 1 ? base.kg * 1.10 + 1e-9 : base.kg * 0.90 - 1e-9;
    let bestKg: number | null = null;
    let cursor = base.kg;
    for (let step = 0; step < 3; step++) {
      const cKg = snapNextUp(cursor, direction, a.increment, a.availableLoads, a.minKg ?? 0, a.maxLoadKg ?? Infinity);
      if (cKg === null) break;
      if (direction === 1 ? cKg > maxJumpKg : cKg < maxJumpKg) break;
      cursor = cKg;
      if (!canRetry({ kg: cKg, reps: propReps, sets: base.sets })) continue;
      const cEff = model === 'assistance' ? (a.bodyweightKg ?? 0) - cKg : model === 'added' ? (a.bodyweightKg ?? 0) + cKg : cKg;
      if (!(effective > 0) || cEff <= 0) break;
      const epleyCap = effective * (1 + (Math.min(base.reps, 12) + 1) / 30) / (1 + propReps / 30);
      if (cEff > epleyCap + 1e-9) break;
      if (fit.summary.observations >= 2) {
        const pred = predictFeasibility(fit, cEff, propReps, 0);
        if (pred.feasibleProb < 0.72 || pred.conservativeReserve < 1.2) continue;
      } else if (base.reps <= r.bandMax) {
        continue;
      }
      bestKg = cKg;
    }
    if (bestKg !== null && (Math.abs(bestKg - candidate!) > 1e-9 || base.reps > r.bandMax)) {
      r.kg = bestKg;
      r.reps = propReps;
      r.reasons.push('PROPORTIONAL_EASY_LOAD_STEP');
      return attempt(model === 'assistance' ? 'ASSISTANCE_REDUCED' : 'DOUBLE_PROGRESS_WEIGHT');
    }
  }

  // Candidate 1: classic ceiling / quick-trial weight step (preserves established double-progression anchor behavior).
  const classicSupported = canMoveWeight && candidate !== null && canRetry({ kg: candidate, reps: nextStepReps, sets: base.sets }) && epleySupportedAt(nextStepReps) && nextStepReps <= base.reps;
  if (classicSupported && (base.reps >= r.bandMax || quickTrial)) {
    r.kg = candidate; r.reps = nextStepReps;
    return attempt(model === 'assistance' ? 'ASSISTANCE_REDUCED' : 'DOUBLE_PROGRESS_WEIGHT');
  }

  // Candidate 2: rep-band-independent capacity-supported weight step BEFORE hitting bandMax.
  // Prioritized for strength-focused heavy mode (and strongly supported moderate sets) when margin is clear.
  const canTryEarlyStep = canMoveWeight && candidate !== null && !a.impactedRegion && !isHardHold && !reviewTrial && (hasGoodMargin || (r.mode === 'heavy' && work.every(positiveFeeling)));
  if (canTryEarlyStep && r.mode === 'heavy' && base.reps < r.bandMax) {
    // Prefer same reps with a small supported step; otherwise fewer reps within the heavy band.
    if (stepOkForReps(base.reps, true) && hasGoodMargin && (fit.summary.observations >= 2 || epleySupportedAt(base.reps))) {
      r.kg = candidate; r.reps = base.reps;
      return attempt(model === 'assistance' ? 'ASSISTANCE_REDUCED' : 'CAPACITY_SUPPORTED_WEIGHT_STEP');
    }
    const lowerTarget = Math.max(r.bandMin, base.reps - 2);
    for (let targetReps = base.reps - 1; targetReps >= lowerTarget; targetReps--) {
      if (stepOkForReps(targetReps, false) && hasGoodMargin) {
        r.kg = candidate; r.reps = targetReps;
        return attempt(model === 'assistance' ? 'ASSISTANCE_REDUCED' : 'CAPACITY_SUPPORTED_WEIGHT_STEP');
      }
    }
    // Non-mass ordinal/assistance without bodyweight: allow step before bandMax when margin is clear.
    if (!isMassLike && base.reps >= r.bandMin + 1 && hasGoodMargin && canRetry({ kg: candidate, reps: r.bandMin, sets: base.sets })) {
      r.kg = candidate; r.reps = r.bandMin;
      return attempt(model === 'assistance' ? 'ASSISTANCE_REDUCED' : 'CAPACITY_SUPPORTED_WEIGHT_STEP');
    }
  }
  if (canTryEarlyStep && r.mode === 'moderate' && base.reps >= Math.min(r.bandMax, r.bandMin + 2) && base.reps < r.bandMax && hasGoodMargin && isMassLike) {
    if (stepOkForReps(base.reps, true)) {
      r.kg = candidate; r.reps = base.reps;
      return attempt(model === 'assistance' ? 'ASSISTANCE_REDUCED' : 'CAPACITY_SUPPORTED_WEIGHT_STEP');
    }
  }

  // Candidate 3: increase repetitions within the band.
  if (base.reps < r.bandMax) {
    if (!canRetry({ ...base, reps: base.reps + 1 })) return finish('TRIAL_RETRY_WAIT');
    const nextReps = base.reps + 1;
    const varTargets = !chosenReason && !quickTrial && !reviewTrial ? maybeStrategicVariation(r.kg!, nextReps) : undefined;
    if (varTargets && varTargets[0].kg !== null) {
      r.kg = varTargets[0].kg;
      r.reps = varTargets[0].reps;
      return finish('STRATEGIC_VARIATION_PLANNED', { kg: varTargets[0].kg, reps: varTargets[0].reps, sets: r.sets }, { ...base }, varTargets);
    }
    r.reps = nextReps;
    return attempt('DOUBLE_PROGRESS_REPS');
  }

  // Candidate 4: bounded equipment bridge reps when next weight step is too large (e.g. 20 → 25 kg).
  if (base.reps < Math.min(15, r.bandMax + ADAPTIVE_POLICY.extraReps) && !a.impactedRegion) {
    if (!canRetry({ ...base, reps: base.reps + 1 })) return finish('TRIAL_RETRY_WAIT');
    r.reps = base.reps + 1;
    return attempt('EQUIPMENT_BRIDGE_REPS');
  }
  return finish('EQUIPMENT_STEP_NOT_SUPPORTED');
}
