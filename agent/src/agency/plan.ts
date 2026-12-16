import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';

// Guided plans: a journey as data. A plan is a set of MILESTONES (states, such
// as "a bed is in the ground") that hold OBJECTIVES (the actions that get
// there). Code decides where the user is and what comes next; a model only
// words it.
//
// The rules are the agenda's (./agenda.ts): progress changes only through
// observations the host vouches for, never through what a model claims. A
// milestone is met when an authoritative read says so, and an objective settles
// on a host-confirmed fact (a tapped chip, an explicit yes, a stored record).
// Finishing every objective does not by itself meet a milestone: a host whose
// rule is "met when its objectives are done" reports that as an observation.
//
// One thing differs from the agenda. An agenda observation is a full snapshot;
// a plan's are separate facts from separate sources (a read of the user's beds,
// a confirmed answer), so staleness is judged per milestone and per objective,
// not once for the whole plan.
//
// Persist progress with `readAgentState` / `updateAgentState`
// (./state-store.ts), or any revision-checked store. Working out WHICH plan a
// user is on is opt-in and lives in ./plan-intent.ts.

/** Ids the intent questions use for their own options, so no plan or persona may take them. */
export const RESERVED_PLAN_IDS = ['none', 'stay'] as const;

const id = z
  .string()
  .max(64)
  .regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/, 'must be letters, digits, "_", "." or "-", starting with a letter or digit');
const choosableId = id.refine((v) => !(RESERVED_PLAN_IDS as readonly string[]).includes(v), 'is reserved');
const text = z.string().trim().min(1);

const quickReplySchema = z.strictObject({
  /** What the chip says, and what is sent as the user's message. */
  label: text,
  value: z.string().optional(),
  /** Host-defined, e.g. `confirm` or `not_sure`. */
  action: z.string().optional(),
});

const objectiveSchema = z.strictObject({
  /** Unique across the whole plan, so progress can be addressed by objective alone. */
  id,
  /** What to ask or suggest to move this forward. */
  prompt: text,
  /** Names of the values this objective collects; captured values under any other name are dropped. */
  captures: z.array(id).default([]),
  quickReplies: z.array(quickReplySchema).default([]),
});

const milestoneSchema = z.strictObject({
  id,
  title: text.optional(),
  /** The state that must be true, in words: "The user has at least one bed with soil in it". */
  check: text,
  /** Milestones that must be met first. */
  dependsOn: z.array(id).default([]),
  /** A hint for the host: the existing data that can answer `check` without asking. Never read here. */
  derivedFrom: text.optional(),
  objectives: z.array(objectiveSchema).default([]),
});

const personaSchema = z.strictObject({ id: choosableId, description: text });

function duplicates(values: readonly string[]): string[] {
  return [...new Set(values.filter((v, i) => values.indexOf(v) !== i))];
}

/** The milestones that can never come up, because they are in, or behind, a dependency cycle. */
function unreachable(milestones: readonly { id: string; dependsOn: readonly string[] }[]): string[] {
  const done = new Set<string>();
  let left = [...milestones];
  for (;;) {
    const ready = left.filter((m) => m.dependsOn.every((d) => done.has(d)));
    if (ready.length === 0) return left.map((m) => m.id);
    for (const m of ready) done.add(m.id);
    left = left.filter((m) => !done.has(m.id));
  }
}

/** Validates a plan. `definePlan` is this with types; use the schema directly on untyped data. */
export const planSchema = z
  .strictObject({
    id: choosableId,
    title: text.optional(),
    /** When this plan fits, for intent classification. Without it the plan is never a classification option. */
    description: text.optional(),
    /** The kinds of user the plan is for, for intent classification. */
    personas: z.array(personaSchema).optional(),
    /** In order of preference: the first unmet one whose dependencies are met is the next step. */
    milestones: z.array(milestoneSchema).min(1),
  })
  .superRefine((plan, ctx) => {
    const issue = (message: string, path: string) => ctx.addIssue({ code: 'custom', message, path: [path] });
    const milestoneIds = plan.milestones.map((m) => m.id);
    for (const d of duplicates(milestoneIds)) issue(`duplicate milestone id "${d}"`, 'milestones');
    for (const d of duplicates(plan.milestones.flatMap((m) => m.objectives.map((o) => o.id))))
      issue(`duplicate objective id "${d}" (objective ids are unique across the plan)`, 'milestones');
    for (const d of duplicates(plan.personas?.map((p) => p.id) ?? [])) issue(`duplicate persona id "${d}"`, 'personas');
    const unknown = plan.milestones.flatMap((m) =>
      m.dependsOn.filter((d) => !milestoneIds.includes(d)).map((d) => `milestone "${m.id}" depends on unknown milestone "${d}"`),
    );
    for (const message of unknown) issue(message, 'milestones');
    // Only meaningful once every dependency exists.
    const stuck = unknown.length === 0 ? unreachable(plan.milestones) : [];
    if (stuck.length > 0) issue(`milestone dependencies form a cycle: ${stuck.join(', ')}`, 'milestones');
  });

/** A plan as written: fields with defaults may be left out. */
export type PlanInput = z.input<typeof planSchema>;
/** A validated plan. */
export type Plan = z.output<typeof planSchema>;
export type PlanMilestone = Plan['milestones'][number];
export type PlanObjective = PlanMilestone['objectives'][number];
export type PlanPersona = NonNullable<Plan['personas']>[number];
export type QuickReply = PlanObjective['quickReplies'][number];

/** Validates a plan and fills in its defaults. Throws a `ZodError` when it is not valid. */
export function definePlan(plan: PlanInput): Plan {
  return planSchema.parse(plan);
}

export const OBJECTIVE_STATUSES = ['open', 'done', 'skipped', 'n/a'] as const;
export type ObjectiveStatus = (typeof OBJECTIVE_STATUSES)[number];

export interface MilestoneProgress {
  met: boolean;
  /** When `met` last took its current value. */
  since: string;
  /** The newest observation of it; older ones are ignored. */
  observedAt: string;
}

export interface ObjectiveProgress {
  status: ObjectiveStatus;
  captured: Record<string, unknown>;
  /** When `status` last took its current value. */
  since: string;
  /** The newest observation of it; older ones are ignored. */
  observedAt: string;
}

export interface PlanProgress {
  schemaVersion: 1;
  planId: string;
  /** The persona the user was matched to, when the host records one. */
  personaId: string | null;
  /** By id; one never observed is absent, which means unmet. */
  milestones: Record<string, MilestoneProgress>;
  /** By id; one never observed is absent, which means open. */
  objectives: Record<string, ObjectiveProgress>;
}

export function emptyPlanProgress(plan: Pick<Plan, 'id'>, personaId: string | null = null): PlanProgress {
  return { schemaVersion: 1, planId: plan.id, personaId, milestones: {}, objectives: {} };
}

/** One fact the host verified. `at` is when the read started, or when the user confirmed. */
export type PlanObservation =
  | { kind: 'milestone'; id: string; at: string; met: boolean }
  /** `open` returns to a skipped objective. `captured` is merged over what was captured before. */
  | { kind: 'objective'; id: string; at: string; status: ObjectiveStatus; captured?: Record<string, unknown> };

function assertSamePlan(plan: Plan, progress: PlanProgress | null | undefined): void {
  if (progress && progress.planId !== plan.id)
    throw new Error(`progress is for plan "${progress.planId}", not "${plan.id}"`);
}

/** Own properties only: an id such as "constructor" must not find the prototype's. */
function entry<T>(record: Record<string, T> | undefined, key: string): T | undefined {
  return record !== undefined && Object.hasOwn(record, key) ? record[key] : undefined;
}

/** Only the values the objective still declares: a revised plan may have dropped one, and it must not linger. */
function declared(objective: PlanObjective, captured: Record<string, unknown> | undefined): Record<string, unknown> {
  const kept: Record<string, unknown> = {};
  for (const name of objective.captures) {
    const value = entry(captured, name);
    if (value !== undefined) kept[name] = value;
  }
  return kept;
}

function applyObjective(
  objective: PlanObjective,
  previous: ObjectiveProgress | undefined,
  seen: Extract<PlanObservation, { kind: 'objective' }>,
): ObjectiveProgress {
  return {
    status: seen.status,
    captured: { ...previous?.captured, ...declared(objective, seen.captured) },
    since: previous?.status === seen.status ? previous.since : seen.at,
    observedAt: seen.at,
  };
}

/**
 * Pure reconciliation of a plan's progress against what the host observed. Replaying observations
 * changes nothing (and returns `progress` itself, so `updateAgentState` writes nothing); one older
 * than what is already known about that milestone or objective is ignored; a newer one wins, even
 * when it un-meets a milestone. Within one call the order of `observations` does not matter, except
 * that the last of several with the same `at` wins. Ids the plan does not have are ignored, so
 * progress survives a plan being revised; a captured value its objective no longer declares is removed.
 */
export function reconcilePlan(plan: Plan, progress: PlanProgress, observations: readonly PlanObservation[]): PlanProgress {
  assertSamePlan(plan, progress);
  for (const o of observations)
    if (Number.isNaN(Date.parse(o.at))) throw new Error(`observation of ${o.kind} "${o.id}" has an invalid time: ${o.at}`);
  const milestoneIds = new Set(plan.milestones.map((m) => m.id));
  const objectivesById = new Map(plan.milestones.flatMap((m) => m.objectives).map((o) => [o.id, o]));
  const milestones = { ...progress.milestones };
  const objectives = { ...progress.objectives };
  for (const o of objectivesById.values()) {
    const known = entry(objectives, o.id);
    if (known !== undefined) objectives[o.id] = { ...known, captured: declared(o, known.captured) };
  }
  const stale = (o: PlanObservation, known: { observedAt: string } | undefined) =>
    known !== undefined && Date.parse(o.at) < Date.parse(known.observedAt);

  for (const o of [...observations].sort((a, b) => Date.parse(a.at) - Date.parse(b.at))) {
    if (o.kind === 'milestone') {
      const previous = entry(milestones, o.id);
      if (!milestoneIds.has(o.id) || stale(o, previous)) continue;
      milestones[o.id] = { met: o.met, since: previous?.met === o.met ? previous.since : o.at, observedAt: o.at };
    } else {
      const objective = objectivesById.get(o.id);
      const previous = entry(objectives, o.id);
      if (objective === undefined || stale(o, previous)) continue;
      objectives[o.id] = applyObjective(objective, previous, o);
    }
  }

  // By value, not key order: a progress document read back from DynamoDB need not keep it.
  const unchanged = isDeepStrictEqual(milestones, progress.milestones) && isDeepStrictEqual(objectives, progress.objectives);
  return unchanged ? progress : { ...progress, milestones, objectives };
}

const isMet = (progress: PlanProgress | null | undefined, milestoneId: string) =>
  entry(progress?.milestones, milestoneId)?.met === true;

export interface PlanStep {
  milestone: PlanMilestone;
  /**
   * The milestone's first open objective; `done`, `skipped` and `n/a` ones are passed over. Null
   * when none is left but the milestone has not been observed met: check it, or reopen a skipped one.
   */
  objective: PlanObjective | null;
  /** That objective's quick replies. */
  quickReplies: QuickReply[];
}

/**
 * The first unmet milestone whose dependencies are met, and its next open objective. Null means the
 * plan is complete: dependencies cannot form a cycle, so while any milestone is unmet one is reachable.
 */
export function nextStep(plan: Plan, progress: PlanProgress | null | undefined): PlanStep | null {
  assertSamePlan(plan, progress);
  const milestone = plan.milestones.find((m) => !isMet(progress, m.id) && m.dependsOn.every((d) => isMet(progress, d)));
  if (milestone !== undefined) {
    const objective =
      milestone.objectives.find((o) => (entry(progress?.objectives, o.id)?.status ?? 'open') === 'open') ?? null;
    return { milestone, objective, quickReplies: objective?.quickReplies ?? [] };
  }
  // A milestone un-met after one that depends on it was met is still reachable, so this is completion.
  return null;
}

/**
 * The plan as prompt lines: one per milestone with where it stands, one per objective already
 * settled or partly answered (with its captured values, so the model does not ask again), and the
 * next objective. Captured values are JSON-encoded, but they are still the user's words: data for
 * the prompt, not instructions.
 */
export function planLines(plan: Plan, progress: PlanProgress | null | undefined): string[] {
  const step = nextStep(plan, progress);
  const lines: string[] = [];
  for (const m of plan.milestones) {
    const known = entry(progress?.milestones, m.id);
    const waiting = m.dependsOn.filter((d) => !isMet(progress, d));
    const state = known?.met
      ? `met since ${known.since}`
      : m.id === step?.milestone.id
        ? 'current'
        : waiting.length > 0
          ? `waiting on ${waiting.join(', ')}`
          : 'not met';
    lines.push(`[${m.id}] ${m.title === undefined ? '' : `${m.title}: `}${m.check} (${state})`);
    for (const o of m.objectives) {
      const seen = entry(progress?.objectives, o.id);
      const captured = Object.entries(declared(o, seen?.captured)).map(([name, value]) => `${name}=${JSON.stringify(value)}`);
      if (seen !== undefined && (seen.status !== 'open' || captured.length > 0))
        lines.push(`  [${o.id}] ${seen.status}${captured.length > 0 ? ` (${captured.join(', ')})` : ''}`);
      if (o.id === step?.objective?.id) lines.push(`  [${o.id}] next: ${o.prompt}`);
    }
  }
  return lines;
}
