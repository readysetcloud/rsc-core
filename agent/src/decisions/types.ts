import { z } from 'zod';
import type { ChoiceQuestion } from '../agency/plan-intent.js';

// The `/v1/systemone` question and answer shapes, and the config that picks who
// answers them. The config is data: it can sit in a session's row, so changing
// the backend or a threshold is not a deploy. It never holds a secret.

export type { ChoiceQuestion };

/** Yes or no. */
export interface NoulQuestion {
  type: 'noul';
  instructions: string;
  /** What yes and no mean here, when that is not obvious. */
  criteria?: { true?: string; false?: string };
}

/** Where something sits on an ordered scale of 2 to 10 levels, lowest first. */
export interface ScoreQuestion {
  type: 'score';
  instructions: string;
  criteria: string[];
}

export type DecisionQuestion = NoulQuestion | ChoiceQuestion | ScoreQuestion;

/** The content the questions are about. */
export type DecisionState = string | Record<string, unknown> | unknown[];

export interface DecisionRequest {
  state: DecisionState;
  /** Named questions, answered together in one call. */
  questions: Readonly<Record<string, DecisionQuestion>>;
}

interface DecisionBase {
  /** Option id, `true`/`false`, or level index, to how likely it is. */
  probabilities: Record<string, number>;
  /**
   * 0 to 1: how concentrated the probabilities are. NOT the chance of being right, and not computed
   * the same way by every backend, so tune thresholds to the one you use.
   */
  confidence: number;
  /** Who answered: `jev`, `liquid`, `strands-decider` or `bedrock`. */
  backend: string;
  /** The model that answered, as it named itself when it did. */
  model: string;
  /** How long the call that gave this answer took. Questions asked together share it. */
  latencyMs: number;
  /** The decision model's own answer, when it was not confident enough and Bedrock answered instead. */
  first?: Decision;
}

export type Decision = DecisionBase &
  (
    | { type: 'choice'; choice: string }
    /** `noul` is how likely yes is. */
    | { type: 'noul'; noul: number }
    /** `score` is the expected level, so it can fall between two. */
    | { type: 'score'; score: number }
  );

export interface DecisionResult {
  /** By question id. A question nobody gave a usable answer to is missing. */
  answers: Record<string, Decision | undefined>;
}

const timeoutMs = z.number().int().positive().optional();
const model = z.string().min(1).optional();
const probability = z.number().min(0).max(1);

const backendSchema = z.discriminatedUnion('type', [
  /** TypeSafe Jev. `model` defaults to `jev-latest`. */
  z.strictObject({ type: z.literal('jev'), model, timeoutMs }),
  /** Liquid d1. `model` defaults to `d1:latest`. */
  z.strictObject({ type: z.literal('liquid'), model, timeoutMs }),
  /** A Strands Decider you host, reached in exactly one of three ways. */
  z
    .strictObject({
      type: z.literal('strands-decider'),
      model,
      timeoutMs,
      /** A server's base URL. Its host must be in the client's `allowedHosts`. */
      url: z.url({ protocol: /^https?$/ }).optional(),
      /** A Lambda function's name or ARN. Its GPU deployment has no URL, only direct invokes. */
      functionName: z.string().min(1).optional(),
      /** A SageMaker endpoint's name. */
      endpointName: z.string().min(1).optional(),
      region: z.string().min(1).optional(),
    })
    .refine((b) => [b.url, b.functionName, b.endpointName].filter((v) => v !== undefined).length === 1, {
      message: 'give exactly one of url, functionName and endpointName',
    }),
]);

export const decisionConfigSchema = z.strictObject({
  backend: backendSchema,
  /** The Bedrock model that answers what the backend is unsure about, or everything when it fails. */
  fallback: z.strictObject({ modelId: z.string().min(1), region: z.string().min(1).optional(), timeoutMs }).optional(),
  /** Answers below this go to the fallback (default 0.5). */
  minConfidence: probability.optional(),
  /** Per question, by id. `persona` also covers `persona.anything`. */
  thresholds: z.record(z.string(), probability).optional(),
});

export type DecisionConfig = z.infer<typeof decisionConfigSchema>;
export type DecisionBackendConfig = DecisionConfig['backend'];
export type DecisionFallbackConfig = NonNullable<DecisionConfig['fallback']>;
