import { nextStep, type Plan, type PlanProgress } from './plan.js';

// Which plan is the user on? Opt-in: a host that already knows passes the plan
// to `nextStep` and never comes here.
//
// Plan definitions double as the options of a fast typed decision. This module
// only builds the questions and reads the answers; it makes no call. Questions
// use the `/v1/systemone` shape (an object of named `choice` questions), so they
// can go to a decision model as they are, next to any questions of the host's
// own, with the host supplying the `state` (the user's message).

/** A `choice` question: exactly the fields decision backends accept. */
export interface ChoiceQuestion {
  type: 'choice';
  instructions: string;
  /** Option id to what picking it means. */
  criteria: Record<string, string>;
}

/** The part of a decision result read here. Answers to a host's own questions may sit beside these. */
export interface DecisionAnswer {
  type?: string;
  choice?: string;
  /** 0 to 1. How it is computed differs by backend, so tune `minConfidence` to yours. */
  confidence?: number;
  probabilities?: Record<string, number>;
}

const PLAN = 'plan';
const SWITCH = 'switch';
const personaQuestion = (planId: string) => `persona.${planId}`;
// Both are in RESERVED_PLAN_IDS, so they cannot collide with a plan or persona.
const NONE = 'none';
const STAY = 'stay';

export const DEFAULT_MIN_CONFIDENCE = 0.5;

const label = (plan: Plan) => plan.title ?? plan.id;

/** `definePlan` sees one plan at a time; with a shared id, the plan described and the plan chosen could differ. */
function assertUniquePlans(plans: readonly Plan[]): void {
  const seen = new Set<string>();
  for (const { id } of plans) {
    if (seen.has(id)) throw new Error(`two plans share the id "${id}"`);
    seen.add(id);
  }
}

/** The plan in progress: known, and not yet complete. */
function activePlan(plans: readonly Plan[], progress: PlanProgress | null | undefined): Plan | null {
  const plan = plans.find((p) => p.id === progress?.planId);
  return plan !== undefined && nextStep(plan, progress) !== null ? plan : null;
}

type DescribedPlan = Plan & { description: string };

/** The plans a user could be starting or switching to: only those that describe themselves. */
function candidatePlans(plans: readonly Plan[], active: Plan | null): DescribedPlan[] {
  return plans.filter((p): p is DescribedPlan => p.description !== undefined && p.id !== active?.id);
}

/**
 * The question that matches a user to one of a known plan's personas, keyed `persona.<planId>`;
 * empty when the plan has none. Ask it once the plan is settled: after a confirmed switch, or when
 * the host chose the plan itself. Read the answer with `resolvePersona`.
 */
export function personaQuestions(plan: Plan): Record<string, ChoiceQuestion> {
  if (plan.personas === undefined || plan.personas.length === 0) return {};
  return {
    [personaQuestion(plan.id)]: {
      type: 'choice',
      instructions: `If the user is on the plan "${label(plan)}", which of these describes them best?`,
      criteria: {
        ...Object.fromEntries(plan.personas.map((p) => [p.id, p.description])),
        [NONE]: 'None of these, or not clear yet',
      },
    },
  };
}

/**
 * The questions that work out the user's intent, keyed by question id.
 *
 * With no plan in progress: `plan` (which one, or none), and `persona.<planId>` for each candidate
 * that has personas, since questions are answered together and cannot depend on each other. With a
 * plan in progress: only `switch` (stay, or which other plan); once a switch is confirmed, ask
 * `personaQuestions` for the new plan. Empty when there is nothing to decide. Throws when two plans
 * share an id.
 */
export function classifyQuestions(
  plans: readonly Plan[],
  progress: PlanProgress | null | undefined,
): Record<string, ChoiceQuestion> {
  assertUniquePlans(plans);
  const active = activePlan(plans, progress);
  const candidates = candidatePlans(plans, active);
  if (candidates.length === 0) return {};
  const options = Object.fromEntries(candidates.map((p) => [p.id, p.description]));
  if (active !== null) {
    return {
      [SWITCH]: {
        type: 'choice',
        instructions: `The user is working on "${label(active)}". Do they now want to work on a different plan instead?`,
        criteria: {
          [STAY]: `No: they are continuing${active.description === undefined ? '' : ` (${active.description})`}, or talking about something else`,
          ...options,
        },
      },
    };
  }
  return Object.assign(
    {
      [PLAN]: {
        type: 'choice',
        instructions: 'Which plan fits what the user wants to do?',
        criteria: { ...options, [NONE]: 'None of these plans fits' },
      },
    },
    ...candidates.map(personaQuestions),
  );
}

export interface PlanCandidate {
  planId: string;
  /** The plan's title, or its id: a chip's label. */
  label: string;
  /** Null when the backend gave none. */
  probability: number | null;
}

export type PlanIntent =
  /**
   * `switched`: this is a different plan from the one in progress. Confirm with the user before moving
   * them. `personaId` is null then unless a persona was asked too: follow up with `personaQuestions`.
   */
  | { type: 'plan'; planId: string; personaId: string | null; switched: boolean }
  /** Not sure: ask the user, offering these, most likely first. Includes the plan in progress. */
  | { type: 'ask'; candidates: PlanCandidate[] }
  /** Confidently none of the plans, or there were none to choose from. */
  | { type: 'none' };

export interface ResolveIntentOptions {
  /** The same plans and progress `classifyQuestions` was given: answers alone cannot name the plan in progress. */
  plans: readonly Plan[];
  progress: PlanProgress | null | undefined;
  /** Below this, `ask` (default 0.5). Applied to the final answers, after any cascade. */
  minConfidence?: number;
}

const sure = (answer: DecisionAnswer | undefined, minConfidence: number) => (answer?.confidence ?? 0) >= minConfidence;

/** The persona a `personaQuestions` answer names, or null when it is unsure, missing, or none of them. */
export function resolvePersona(
  plan: Plan,
  answers: Readonly<Record<string, DecisionAnswer | undefined>>,
  minConfidence: number = DEFAULT_MIN_CONFIDENCE,
): string | null {
  const answer = answers[personaQuestion(plan.id)];
  if (!sure(answer, minConfidence)) return null;
  return plan.personas?.find((p) => p.id === answer?.choice)?.id ?? null;
}

/**
 * Maps decision results back to a plan and persona. An unsure, missing or unrecognized plan answer
 * is `ask`, except that a missing `switch` answer keeps the user on the plan in progress: a failed
 * decision is no sign of drift. An unsure persona is null and never holds up the plan. Throws when
 * two plans share an id.
 */
export function resolveIntent(
  answers: Readonly<Record<string, DecisionAnswer | undefined>>,
  { plans, progress, minConfidence = DEFAULT_MIN_CONFIDENCE }: ResolveIntentOptions,
): PlanIntent {
  assertUniquePlans(plans);
  const active = activePlan(plans, progress);
  const candidates = candidatePlans(plans, active);
  const answer = answers[active === null ? PLAN : SWITCH];

  if (active !== null && (candidates.length === 0 || answer === undefined || (answer.choice === STAY && sure(answer, minConfidence))))
    return { type: 'plan', planId: active.id, personaId: progress?.personaId ?? null, switched: false };
  if (candidates.length === 0) return { type: 'none' };
  if (sure(answer, minConfidence)) {
    if (active === null && answer?.choice === NONE) return { type: 'none' };
    const chosen = candidates.find((p) => p.id === answer?.choice);
    if (chosen !== undefined)
      return {
        type: 'plan',
        planId: chosen.id,
        personaId: resolvePersona(chosen, answers, minConfidence),
        switched: active !== null,
      };
  }

  const probabilities = new Map(Object.entries(answer?.probabilities ?? {}));
  const candidate = (plan: Plan, option: string): PlanCandidate => ({
    planId: plan.id,
    label: label(plan),
    probability: probabilities.get(option) ?? null,
  });
  return {
    type: 'ask',
    candidates: [...(active === null ? [] : [candidate(active, STAY)]), ...candidates.map((p) => candidate(p, p.id))].sort(
      (a, b) => (b.probability ?? 0) - (a.probability ?? 0),
    ),
  };
}
