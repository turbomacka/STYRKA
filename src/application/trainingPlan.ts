import { STARTING_LOAD_VERSION } from '../domain/startingLoad';
/**
 * ÄA-PLAN-001 "Min träningsplan": levande framtidsplan, planrevisioner, träningsdagbok och anteckningar.
 *
 * Inga nya träningsregler: framtidssekvensen tas fram genom att anropa den befintliga, deterministiska planeraren
 * (`planRegular`) för kommande rotationsplatser. Struktur och preliminära belastningsförslag sparas med versionsmärkt källa. Nästa pass rekommenderas alltid live av befintlig `previewNext` (samma som Idag).
 * Genomförda pass och set läses ur befintliga tabeller och ändras aldrig härifrån.
 */
import type { ExerciseId, LoadDisplayBasis, LoadKind } from '../domain/catalog';
import { exercise, CATALOG_VERSION } from '../domain/catalog';
import { ENGINE_VERSION, type Mode } from '../domain/decision_engine';
import { hashOf, uuidFromSeed } from '../domain/hash';
import { PLANNER_VERSION, RULESET_VERSION, type PlanStatus, type PlannerInput, type PlanSnapshot, type PlannedExercise, type Role, type WarningCode } from '../domain/model';
import { SUBSTITUTION_CATALOG_VERSION } from '../domain/substitutionCatalog';
import { planRegular, TEMPLATE_VERSION, type PlanningHorizonContext } from '../planner/planner';
import type { LocalNote, LocalPlanRevision, LocalSession, LocalSessionExercise, LocalSet } from '../storage/db';
import { noteRow, planRevisionRow } from '../server/mapping';
import { AppError, outbox, type AppContext } from './context';
import { buildPlannerInput } from './plannerInput';
import { deletedWorkouts } from './deleteWorkout';
import { comparisonKey, defaultConfiguration } from '../domain/trainingFlow';
import { prescriptionSignature } from '../domain/prescriptionDisplay';

/** Standardhorisont och val (§3.3). Lagrad horisont per revision; längre visning beräknas utan ny revision. */
export const PLAN_HORIZONS = [12, 36, 72] as const;
export const DEFAULT_HORIZON = 36;
export const STORED_HORIZON = 72;
/** Pass 2–3 i sekvensen visas som "preliminära" (§4 p.2); övriga strukturella (§4 p.3). */
const PROVISIONAL_SLOTS = 2;
/** Stable, frequency-based planning assumptions. Future slots are never observations. */
export const FUTURE_HORIZON_VERSION = 'FUTURE/2.1.0';
export const NOTE_MAX_LENGTH = 2000;

export type SlotStatus = 'ready' | 'provisional' | 'structural';

export type PlanSlotExercise = {
  /** Complete, preliminary prescription at this slot's documented time assumption. */
  targetLoadValue?: number | null;
  targetSecondLoadValue?: number | null;
  sideTargets?: PlannedExercise['sideTargets'];
  setTargets?: PlannedExercise['setTargets'];
  configuration?: PlannedExercise['configuration'];
  kg?: number | null;
  targetSeconds?: number | null;
  reasons?: string[];
  recommendation?: import('../domain/model').PlannedExercise['recommendation'];
  exerciseId: ExerciseId;
  variantKey: string;
  role: Role;
  mode: Mode;
  sets: number;
  reps: number;
  bandMin: number;
  bandMax: number;
  loadKind: LoadKind;
  loadBasis: LoadDisplayBasis | null;
  /** Kalibreringsläge: ingen vikt finns att beräkna ännu (§4 p.1, PL04). */
  calibration: boolean;
  substitutionFrom: ExerciseId | null;
};

export type PlanSlot = {
  assumedAtUtc?: string;
  catchUp?: PlanSnapshot['catchUp'];
  slotSequence: number;
  plannedSlotId: string;
  programId: string | null;
  rotationIndex: number;
  templateKey: string | null;
  /** "Ungefär vecka X" räknat från nu; inget datum, aldrig "missat" (PL17). */
  approxWeek: number;
  estimatedMinutes: number;
  status: SlotStatus;
  planStatus: PlanStatus;
  exercises: PlanSlotExercise[];
  removed: Array<{ exerciseId: ExerciseId; reason: string }>;
  warnings: WarningCode[];
};

export const slotId = (userId: string, sequence: number) => uuidFromSeed(`slot|${userId}|${sequence}`);
export const noteIdFor = (userId: string, t: { targetType: 'slot'; slotSequence: number } | { targetType: 'session'; sessionId: string }) =>
  uuidFromSeed(t.targetType === 'slot' ? `note|${userId}|slot|${t.slotSequence}` : `note|${userId}|session|${t.sessionId}`);

const FINISHED = new Set(['completed', 'partial', 'abandoned']);

/**
 * Löpande ordinarie passnummer (stabil passplats över planrevisioner och programversioner). Ett ordinarie pass räknas
 * när det flyttade rotationen: första avslutade (genomfört/delvis) pass med utfört arbetsset per programplats, samt
 * spontanpass som användaren uttryckligen räknat som ordinarie. Spontanpass i övrigt får inget nummer (§5.4).
 */
export async function ordinarySequence(ctx: AppContext): Promise<Map<string, number>> {
  const { db } = ctx;
  const sessions = (await db.sessions.toArray()).filter((s) => FINISHED.has(s.status) || s.firstCountedAt || s.countsAsPlannedAt);
  const doneBySession = new Set((await db.sets.toArray()).filter((x) => x.status === 'done' && !x.deleted && x.kind === 'work').map((x) => x.sessionId));
  const seen = new Set<string>();
  const counted: Array<{ id: string; at: string }> = [];
  const countedAt = (s: LocalSession) => s.firstCountedAt ?? s.finishedAt ?? '';
  const byFinish = [...sessions].sort((a, b) => countedAt(a).localeCompare(countedAt(b)) || a.id.localeCompare(b.id));
  for (const s of byFinish) {
    if (s.kind === 'planned' && (s.firstCountedAt || (s.status === 'completed' || s.status === 'partial') && doneBySession.has(s.id))) {
      const key = `${s.programId}|${s.rotationIndex}`;
      if (seen.has(key)) continue;
      seen.add(key);
      counted.push({ id: s.id, at: countedAt(s) });
    } else if (s.kind === 'extra' && s.countsAsPlannedAt) {
      counted.push({ id: s.id, at: s.countsAsPlannedAt });
    }
  }
  counted.sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
  const deleted = (await deletedWorkouts(db)).filter((d) => d.sequence !== null);
  const reserved = new Set(deleted.map((d) => d.sequence));
  const result = new Map(deleted.map((d) => [d.id, d.sequence!]));
  let sequence = 1;
  for (const c of counted) {
    while (reserved.has(sequence)) sequence++;
    result.set(c.id, sequence++);
  }
  return result;
}

export type PlanInputs = { input: PlannerInput; programId: string | null; rotationIndex: number; frequency: number; baseSequence: number; parts: Record<string, string>; inputsHash: string };

/** Konsekvent indata för framtidsplanen. Pågående pass ingår inte (deras accepterade plan ändras aldrig tyst, PL25). */
export async function planInputs(ctx: AppContext): Promise<PlanInputs> {
  const { db, userId } = ctx;
  const program = (await db.programs.where('active').equals(1).toArray())[0];
  const raw = await buildPlannerInput(db, userId, ctx.clock.now());
  const history = raw.history.filter((h) => FINISHED.has(h.sessionStatus));
  const lastWork = history.reduce((m, h) => (h.whenUtc > m ? h.whenUtc : m), '');
  const anchor = lastWork || program?.createdAt || (await db.profile.get(userId))?.onboardingCompletedAt || '2026-01-01T00:00:00.000Z';
  const nowUtc = new Date(Date.parse(anchor) + 7 * 86400000 / Math.max(1, raw.profile.plannedSessionsPerWeek)).toISOString();
  const input: PlannerInput = { ...raw, nowUtc, history, rotationIndex: program?.rotationIndex ?? 0 };
  const seq = await ordinarySequence(ctx);
  const sessions = await db.sessions.toArray();
  const extras = sessions.filter((s) => s.kind === 'extra' && FINISHED.has(s.status)).map((s) => `${s.id}|${s.countsAsPlannedAt ?? ''}`).sort();
  const { substitutions, equipmentProfiles, experience: _inertExp, ...profileRest } = input.profile; void _inertExp;
  const inertSettings = input.exerciseSettings.map(({ experience: _inertSe, ...rest }) => { void _inertSe; return rest; });
  const parts: Record<string, string> = {
    ...(input.catchUp ? { catchUp: hashOf(input.catchUp) } : {}),
    ordinary: hashOf([...seq.keys()].sort()),
    counted: hashOf(sessions.filter((s) => s.countsAsPlannedAt).map((s) => s.id).sort()),
    extra: hashOf(extras),
    profile: hashOf({ profileRest, minutes: input.minutes ?? null, programId: program?.id ?? null }),
    substitutions: hashOf({ substitutions, equipmentProfiles: equipmentProfiles ?? {} }),
    restrictions: hashOf(input.restrictions),
    symptoms: hashOf(input.symptoms),
    settings: hashOf(inertSettings),
    history: hashOf(history),
    versions: hashOf([ENGINE_VERSION, PLANNER_VERSION, RULESET_VERSION, CATALOG_VERSION, SUBSTITUTION_CATALOG_VERSION, TEMPLATE_VERSION, STARTING_LOAD_VERSION, FUTURE_HORIZON_VERSION]),
  };
  return { input, programId: program?.id ?? null, rotationIndex: program?.rotationIndex ?? 0, frequency: input.profile.plannedSessionsPerWeek, baseSequence: seq.size + 1, parts, inputsHash: hashOf({ parts, rotation: program?.rotationIndex ?? 0 }) };
}

/** Shared horizon for saved slots and feedback; planned exposure never enters performed history. */
export function futurePlanningHorizon(input: PlannerInput, count: number): PlanSnapshot[] {
  const plans:PlanSnapshot[]=[];
  const plannedExposure:NonNullable<PlanningHorizonContext['plannedExposure']>=[];
  const spacing=7*86400000/Math.max(1,input.profile.plannedSessionsPerWeek);
  for(let k=0;k<count;k++) {
    const nowUtc=new Date(Date.parse(input.nowUtc)+k*spacing).toISOString();
    const plan=planRegular({...input,nowUtc,rotationIndex:input.rotationIndex+k},{plannedExposure:plannedExposure.filter(p=>Date.parse(nowUtc)-Date.parse(p.whenUtc)<=14*86400000)});
    plans.push(plan);
    plannedExposure.push(...plan.exercises.map(e=>({exerciseId:e.exerciseId,whenUtc:nowUtc,sets:e.sets,mode:e.mode})));
  }
  return plans;
}
export type FuturePlanningResult={input:PlannerInput; plans:PlanSnapshot[]; revisionId:string};
function computeSlots(ctx: AppContext, pi: PlanInputs, count: number, offset = 0, supplied?:PlanSnapshot[]): PlanSlot[] {
  const plans=supplied??futurePlanningHorizon(pi.input,offset+count);
  return plans.slice(offset,offset+count).map((plan,index)=>{
    const k=offset+index,sequence=pi.baseSequence+k;
    return {
      ...(plan.catchUp?{catchUp:plan.catchUp}:{}), assumedAtUtc:plan.generatedAtUtc,
      slotSequence:sequence,plannedSlotId:slotId(ctx.userId,sequence),programId:pi.programId,
      rotationIndex:pi.rotationIndex+k,templateKey:plan.templateKey,
      approxWeek:Math.floor(k/Math.max(1,pi.frequency))+1,estimatedMinutes:Math.round(plan.estimatedMinutes),
      status:k===0?'ready':k<=PROVISIONAL_SLOTS?'provisional':'structural',planStatus:plan.status,
      exercises:plan.exercises.map(e=>({...e,variantKey:e.variantKey??'default',loadBasis:e.loadBasis??null})),
      removed:plan.removed,warnings:plan.warnings,
    };
  });
}

const CHANGE_ORDER = ['SESSION_COMPLETED', 'EXTRA_COUNTED_AS_PLANNED', 'EXTRA_SESSION_COMPLETED', 'CATCH_UP_CHANGED', 'SUBSTITUTION_CHANGED', 'PROFILE_CHANGED', 'RESTRICTION_CHANGED', 'SYMPTOM_CHANGED', 'EXERCISE_SETTINGS_CHANGED', 'ALGORITHM_VERSION_CHANGED', 'HISTORY_CHANGED'] as const;
const PART_CHANGE: Record<string, (typeof CHANGE_ORDER)[number]> = {
  catchUp: 'CATCH_UP_CHANGED',
  ordinary: 'SESSION_COMPLETED',
  counted: 'EXTRA_COUNTED_AS_PLANNED',
  extra: 'EXTRA_SESSION_COMPLETED',
  substitutions: 'SUBSTITUTION_CHANGED',
  profile: 'PROFILE_CHANGED',
  restrictions: 'RESTRICTION_CHANGED',
  symptoms: 'SYMPTOM_CHANGED',
  settings: 'EXERCISE_SETTINGS_CHANGED',
  versions: 'ALGORITHM_VERSION_CHANGED',
  history: 'HISTORY_CHANGED',
};
/** Ändringar som alltid ger en spårbar revision (§5.2), även om kommande pass råkar bli oförändrade. */
const ALWAYS_REVISE = new Set(['SESSION_COMPLETED', 'EXTRA_COUNTED_AS_PLANNED', 'EXTRA_SESSION_COMPLETED', 'SUBSTITUTION_CHANGED', 'PROFILE_CHANGED', 'RESTRICTION_CHANGED', 'SYMPTOM_CHANGED', 'ALGORITHM_VERSION_CHANGED', 'HISTORY_CHANGED', 'EXERCISE_SETTINGS_CHANGED']);

export const CHANGE_TYPE_SV: Record<string, string> = {
  CATCH_UP_CHANGED: 'Val efter överhoppad övning ändrat',
  INITIAL: 'Första planen',
  SESSION_COMPLETED: 'Ordinarie pass genomfört',
  EXTRA_COUNTED_AS_PLANNED: 'Spontanpass räknat som ordinarie',
  EXTRA_SESSION_COMPLETED: 'Spontanpass genomfört',
  SUBSTITUTION_CHANGED: 'Övningsval ändrat framöver',
  PROFILE_CHANGED: 'Inställningar ändrade',
  RESTRICTION_CHANGED: 'Begränsningar ändrade',
  SYMPTOM_CHANGED: 'Besvär rapporterade eller lösta',
  EXERCISE_SETTINGS_CHANGED: 'Övningsinställningar ändrade',
  ALGORITHM_VERSION_CHANGED: 'Ny regelversion',
  HISTORY_CHANGED: 'Träningshistorik ändrad',
};

const slotShape = (s: PlanSlot) => JSON.stringify([s.templateKey, s.estimatedMinutes, s.exercises.map((e) => [prescriptionSignature(e),e.mode,e.reasons])]);

function summarize(changeTypes: string[], prev: LocalPlanRevision | null, slots: PlanSlot[]): string {
  const parts: string[] = [];
  if (changeTypes.includes('CATCH_UP_CHANGED')) {
    const c = slots[0]?.catchUp;
    parts.push(c ? `${exercise(c.exerciseId).nameSv} prioriteras i nästa pass efter ditt val. ${exercise(c.replacesExerciseId).nameSv} utgår ur det passet.` : 'Grundplanen används utan den tidigare prioriteringen.');
  }
  const base = slots[0]?.slotSequence ?? 1;
  if (changeTypes.includes('SESSION_COMPLETED') || changeTypes.includes('EXTRA_COUNTED_AS_PLANNED')) parts.push(`Planen gäller nu från pass ${base}.`);
  if (prev) {
    const old = new Map((prev.slots as PlanSlot[]).map((s) => [s.slotSequence, slotShape(s)]));
    const changed = slots.filter((s) => old.has(s.slotSequence) && old.get(s.slotSequence) !== slotShape(s)).length;
    parts.push(changed ? `${changed} kommande pass ändrade (övningar, set eller tid).` : 'Passens struktur och preliminära rekommendationer är oförändrade.');
  }
  return [changeTypes.map((c) => CHANGE_TYPE_SV[c] ?? c).join(', ') + '.', ...parts].join(' ');
}

/**
 * Revisioner, senaste först. Ordningen följer revisionskedjan (`previousRevisionId`), så att två revisioner med samma
 * tidsstämpel ändå ordnas rätt; vid förgrening (två enheter) avgör tid och därefter id.
 */
export async function planRevisions(ctx: AppContext): Promise<LocalPlanRevision[]> {
  const all = await ctx.db.planRevisions.toArray();
  const byId = new Map(all.map((r) => [r.id, r]));
  const depth = new Map<string, number>();
  const depthOf = (r: LocalPlanRevision): number => {
    const known = depth.get(r.id);
    if (known !== undefined) return known;
    depth.set(r.id, 0);
    const prev = r.previousRevisionId ? byId.get(r.previousRevisionId) : undefined;
    const d = prev ? depthOf(prev) + 1 : 0;
    depth.set(r.id, d);
    return d;
  };
  return all.sort((a, b) => depthOf(b) - depthOf(a) || b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
}

export async function latestRevision(ctx: AppContext): Promise<LocalPlanRevision | null> {
  return (await planRevisions(ctx))[0] ?? null;
}

const locks = new WeakMap<object, Promise<LocalPlanRevision | null>>();

/**
 * Omplanering (§5.3): skapar en ny, oföränderlig revision endast när indata ändrats. Att öppna planen eller expandera
 * rader ändrar ingen indata och ger därför ingen revision (PL16). Samma indata ⇒ samma innehåll och samma id.
 */
export type RefreshOptions = {
  /** Uttryckliga användarbeslut som ska synas i revisionens orsakskoder (t.ex. USER_ACCEPTED_BALANCE_SUGGESTION). */
  extraReasons?: string[];
  onProgress?: (completed: 'inputs' | 'computed' | 'saved') => void;
  /** Delivers exactly the same assumptions and applied plans used for the revision. */
  onPlanningResult?: (result:FuturePlanningResult)=>void;
};

export function refreshFuturePlan(ctx: AppContext, opts: RefreshOptions = {}): Promise<LocalPlanRevision | null> {
  const running = locks.get(ctx.db);
  if (running) return running.then(() => refreshFuturePlanNow(ctx, opts));
  const p = refreshFuturePlanNow(ctx, opts).finally(() => locks.delete(ctx.db));
  locks.set(ctx.db, p);
  return p;
}

async function refreshFuturePlanNow(ctx: AppContext, opts: RefreshOptions = {}): Promise<LocalPlanRevision | null> {
  const { db, userId } = ctx;
  if (!(await db.profile.get(userId))?.onboardingCompletedAt) return null;
  const pi = await planInputs(ctx);
  opts.onProgress?.('inputs');
  const latest = await latestRevision(ctx);
  const deliverCached=()=>{if(opts.onPlanningResult&&latest)opts.onPlanningResult({input:pi.input,plans:futurePlanningHorizon(pi.input,Math.max(2,pi.frequency*2)),revisionId:latest.id});};
  if (latest && latest.inputsHash === pi.inputsHash) { opts.onProgress?.('computed'); opts.onProgress?.('saved'); deliverCached(); return latest; }
  const checked = (await db.meta.get(`planChecked:${latest?.id ?? ''}`))?.value;
  if (latest && checked === pi.inputsHash) { opts.onProgress?.('computed'); opts.onProgress?.('saved'); deliverCached(); return latest; }
  const changeTypes = latest ? CHANGE_ORDER.filter((c) => Object.entries(PART_CHANGE).some(([part, t]) => t === c && latest.inputParts[part] !== pi.parts[part])) : [];
  // Ett genomfört spontanpass räknat som ordinarie redovisas som det, inte dessutom som "ordinarie pass genomfört".
  const types: string[] = changeTypes.includes('EXTRA_COUNTED_AS_PLANNED') ? changeTypes.filter((c) => c !== 'SESSION_COMPLETED' && c !== 'EXTRA_SESSION_COMPLETED') : [...changeTypes];
  const plans=futurePlanningHorizon(pi.input,STORED_HORIZON);
  const slots = computeSlots(ctx, pi, STORED_HORIZON,0,plans);
  const contentHash = hashOf(slots);
  opts.onProgress?.('computed');
  if (latest && latest.contentHash === contentHash && !types.some((t) => ALWAYS_REVISE.has(t))) {
    // Ingen relevant förändring av kommande pass: ingen ny revision, men kom ihåg kontrollen.
    await db.meta.put({ key: `planChecked:${latest.id}`, value: pi.inputsHash });
    opts.onProgress?.('saved');
    opts.onPlanningResult?.({input:pi.input,plans,revisionId:latest.id});
    return latest;
  }
  const changeType = latest ? (types[0] ?? 'HISTORY_CHANGED') : 'INITIAL';
  const rev: LocalPlanRevision = {
    id: uuidFromSeed(`planrev|${userId}|${latest?.id ?? 'none'}|${pi.inputsHash}`),
    programId: pi.programId,
    previousRevisionId: latest?.id ?? null,
    baseSequence: pi.baseSequence,
    horizon: STORED_HORIZON,
    changeType,
    reasonCodes: [...(latest ? types : ['INITIAL']), ...(opts.extraReasons ?? [])],
    summary: (opts.extraReasons?.includes('USER_ACCEPTED_BALANCE_SUGGESTION') ? 'Balansförslag godkänt av dig. ' : '') + (latest ? summarize(types.length ? types : ['HISTORY_CHANGED'], latest, slots) : `Första planen: ${STORED_HORIZON} kommande ordinarie pass från pass ${pi.baseSequence}.`),
    inputsHash: pi.inputsHash,
    inputParts: pi.parts,
    contentHash,
    engineVersion: ENGINE_VERSION,
    plannerVersion: PLANNER_VERSION,
    rulesetVersion: RULESET_VERSION,
    catalogVersion: CATALOG_VERSION,
    substitutionCatalogVersion: SUBSTITUTION_CATALOG_VERSION,
    slots,
    createdAt: ctx.clock.now(),
    syncState: 'queued',
  };
  await db.transaction('rw', [db.planRevisions, db.outbox], async () => {
    if (await db.planRevisions.get(rev.id)) return;
    await db.planRevisions.add(rev);
    await db.outbox.add(outbox(ctx, rev.id, { type: 'upsert', table: 'plan_revisions', row: planRevisionRow(userId, rev), immutable: true }));
  });
  ctx.onQueued?.();
  opts.onProgress?.('saved');
  opts.onPlanningResult?.({input:pi.input,plans,revisionId:rev.id});
  return (await db.planRevisions.get(rev.id)) ?? rev;
}

/**
 * Framtidsplan för vald horisont (§3.3). Med `asOfRevision` visas en äldre revision oförändrad (PL15). Längre än den
 * lagrade horisonten beräknas ur samma indata utan att skapa någon revision eller några poster.
 */
export async function getFuturePlan(ctx: AppContext, count: number, asOfRevision?: string): Promise<{ revision: LocalPlanRevision; slots: PlanSlot[]; current: boolean } | null> {
  if (!Number.isInteger(count) || count < 1 || count > 1000) throw new AppError('VALIDATION_ERROR', 'count');
  if (asOfRevision) {
    const r = await ctx.db.planRevisions.get(asOfRevision);
    if (!r) throw new AppError('NOT_FOUND');
    return { revision: r, slots: (r.slots as PlanSlot[]).slice(0, count), current: r.id === (await latestRevision(ctx))?.id };
  }
  const revision = (await refreshFuturePlan(ctx)) ?? null;
  if (!revision) return null;
  let slots = (revision.slots as PlanSlot[]).slice(0, count);
  if (count > revision.horizon) {
    const pi = await planInputs(ctx);
    if (pi.inputsHash === revision.inputsHash) slots = [...slots, ...computeSlots(ctx, pi, count - revision.horizon, revision.horizon)];
  }
  return { revision, slots, current: true };
}

/**
 * Simulering utan sidoeffekter (ÄA-BAL-001 förhandsvisning): samma framtidssekvens som planen men med ändrade
 * användarval i profilen. Använder befintliga planeraren oförändrad; skapar inga revisioner eller poster.
 */
export async function simulateFutureSlots(ctx: AppContext, count: number, profileChanges: Partial<PlannerInput['profile']> = {}): Promise<PlanSlot[]> {
  const pi = await planInputs(ctx);
  const input = { ...pi.input, profile: { ...pi.input.profile, ...profileChanges } };
  return computeSlots(ctx, { ...pi, input }, count);
}

// ---------------------------------------------------------------------------
// Genomförda pass (journal) – läses ur befintliga tabeller, ändras aldrig härifrån
// ---------------------------------------------------------------------------

export type HistoryStatus = 'completed' | 'partial' | 'abandoned';
export type WorkoutSummary = {
  session: LocalSession;
  /** Löpande ordinarie passnummer; null för spontanpass som inte räknats som ordinarie. */
  sequence: number | null;
  durationMinutes: number | null;
  doneWorkSets: number;
  exerciseIds: ExerciseId[];
};

export async function getWorkoutHistory(ctx: AppContext, opts: { before?: string; limit?: number } = {}): Promise<{ items: WorkoutSummary[]; next: string | null }> {
  const { db } = ctx;
  const limit = opts.limit ?? 30;
  const seq = await ordinarySequence(ctx);
  const all = (await db.sessions.toArray()).filter((s) => FINISHED.has(s.status)).sort((a, b) => (b.startedAt ?? '').localeCompare(a.startedAt ?? '') || b.id.localeCompare(a.id));
  const start = opts.before ? all.findIndex((s) => `${s.startedAt}|${s.id}` === opts.before) + 1 : 0;
  const page = all.slice(start, start + limit);
  const items: WorkoutSummary[] = [];
  for (const s of page) {
    const exs = await db.sessionExercises.where('sessionId').equals(s.id).toArray();
    const sets = (await db.sets.where('sessionId').equals(s.id).toArray()).filter((x) => !x.deleted && x.kind === 'work' && x.status === 'done');
    const minutes = s.startedAt && s.finishedAt ? Math.max(0, Math.round((Date.parse(s.finishedAt) - Date.parse(s.startedAt)) / 60_000)) : null;
    items.push({ session: s, sequence: seq.get(s.id) ?? null, durationMinutes: minutes, doneWorkSets: sets.length, exerciseIds: [...new Set(exs.sort((a, b) => a.orderIndex - b.orderIndex).filter((e) => !e.replacedById || sets.some((x) => x.sessionExerciseId === e.id)).map((e) => e.exerciseId))] });
  }
  const last = page[page.length - 1];
  return { items, next: start + limit < all.length && last ? `${last.startedAt}|${last.id}` : null };
}

export type WorkoutDetail = {
  session: LocalSession;
  exercises: Array<{ sessionExercise: LocalSessionExercise; replaced: boolean; sets: LocalSet[] }>;
};

/** Verkliga set per övning, inklusive utbytta övningar som hann få set (oförändrade). */
export async function getWorkoutDetail(ctx: AppContext, sessionId: string): Promise<WorkoutDetail> {
  const { db } = ctx;
  const session = await db.sessions.get(sessionId);
  if (!session) throw new AppError('NOT_FOUND');
  const exs = (await db.sessionExercises.where('sessionId').equals(sessionId).toArray()).sort((a, b) => a.orderIndex - b.orderIndex);
  const sets = (await db.sets.where('sessionId').equals(sessionId).toArray()).filter((x) => !x.deleted);
  return {
    session,
    exercises: exs
      .map((e) => ({ sessionExercise: e, replaced: !!e.replacedById, sets: sets.filter((x) => x.sessionExerciseId === e.id).sort((a, b) => (a.kind === b.kind ? a.ordinal - b.ordinal : a.kind === 'warmup' ? -1 : 1)) }))
      .filter((x) => !x.replaced || x.sets.some((s) => s.status === 'done' || s.detail?.performances.some((p) => p.status === 'done'))),
  };
}

/** Senast verifierade arbetsvikt (referens, aldrig prognos – §4 p.2). */
export async function lastPerformed(ctx: AppContext, exerciseId: ExerciseId, variantKey = 'default'): Promise<{ grams: number | null; reps: number | null; seconds: number | null; at: string } | null> {
  const { db } = ctx;
  const exIds = new Set((await db.sessionExercises.where('exerciseId').equals(exerciseId).toArray()).filter((e) => variantKey.startsWith('flow:') || e.variantKey === variantKey).map((e) => e.id));
  const sets = (await db.sets.where('exerciseId').equals(exerciseId).toArray()).filter((s) => exIds.has(s.sessionExerciseId) && s.status === 'done' && !s.deleted && s.kind === 'work' && s.occurredAt);
  const key = variantKey.startsWith('flow:') ? variantKey.slice(5) : comparisonKey(exerciseId, defaultConfiguration(exerciseId));
  const comparable = sets.filter((s) => !s.detail ? !variantKey.startsWith('flow:') : s.detail.performances.every((p) => p.status === 'done' && p.comparisonKey === key && p.equipment.unit === 'kg' && p.equipment.basis !== 'independent'));
  if (!comparable.length) return null;
  const last = comparable.sort((a, b) => (b.occurredAt ?? '').localeCompare(a.occurredAt ?? ''))[0];
  return { grams: last.actualGrams, reps: last.actualReps, seconds: last.actualSeconds, at: last.occurredAt! };
}

// ---------------------------------------------------------------------------
// Anteckningar (§6.1)
// ---------------------------------------------------------------------------

export type NoteTarget = { targetType: 'slot'; slotSequence: number } | { targetType: 'session'; sessionId: string };

export async function getNote(ctx: AppContext, target: NoteTarget): Promise<LocalNote | undefined> {
  return ctx.db.notes.get(noteIdFor(ctx.userId, target));
}

/**
 * Sparar (eller tömmer = raderar innehållet i) en privat anteckning lokalt först, med köpost i samma transaktion.
 * Synk sker villkorat mot senast kända serverrevision; samtidiga ändringar ger konflikt, aldrig tyst överskrivning.
 */
export async function saveNote(ctx: AppContext, target: NoteTarget, body: string): Promise<LocalNote> {
  if (typeof body !== 'string' || body.length > NOTE_MAX_LENGTH) throw new AppError('VALIDATION_ERROR', 'note');
  if (target.targetType === 'slot' && (!Number.isInteger(target.slotSequence) || target.slotSequence < 1)) throw new AppError('VALIDATION_ERROR', 'slotSequence');
  const { db } = ctx;
  if (target.targetType === 'session' && !(await db.sessions.get(target.sessionId))) throw new AppError('NOT_FOUND');
  const id = noteIdFor(ctx.userId, target);
  let out!: LocalNote;
  await db.transaction('rw', [db.notes, db.outbox, db.sessions], async () => {
    if (target.targetType === 'session' && !(await db.sessions.get(target.sessionId))) throw new AppError('NOT_FOUND');
    const cur = await db.notes.get(id);
    if (cur && cur.body === body) {
      out = cur;
      return;
    }
    out = {
      id,
      targetType: target.targetType,
      slotSequence: target.targetType === 'slot' ? target.slotSequence : null,
      sessionId: target.targetType === 'session' ? target.sessionId : null,
      body,
      revision: cur?.revision ?? 0,
      updatedAt: ctx.clock.now(),
      syncState: cur?.syncState === 'conflict' ? 'conflict' : 'queued',
    };
    await db.notes.put(out);
    await db.outbox.add(outbox(ctx, id, { type: 'note', noteId: id, row: noteRow(ctx.userId, out) }));
  });
  ctx.onQueued?.();
  return out;
}

export async function listNotes(ctx: AppContext): Promise<LocalNote[]> {
  return (await ctx.db.notes.toArray()).filter((n) => n.body.length > 0);
}
