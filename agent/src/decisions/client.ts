import { readResponse } from './answers.js';
import { createBackend, type BackendOptions } from './backends.js';
import { createBedrockFallback } from './bedrock.js';
import { DecisionError, toDecisionError } from './errors.js';
import { decisionConfigSchema, type Decision, type DecisionConfig, type DecisionRequest, type DecisionResult } from './types.js';

// Fast typed decisions with a cascade: a decision model answers every question in
// one call, and only what it is unsure about goes to a Bedrock model.

const DEFAULT_MIN_CONFIDENCE = 0.5;
const DEFAULT_TIMEOUT_MS = 2_000;
const DEFAULT_FALLBACK_TIMEOUT_MS = 5_000;

export interface DecideOptions {
  /** Aborts the whole decision: it rejects at once, and nothing falls back or is returned after it. */
  signal?: AbortSignal;
  /** Sent as `x-correlation-id` to backends reached over HTTP, and passed to `onError`. */
  correlationId?: string;
}

export interface DecisionClientOptions extends BackendOptions {
  /**
   * Told when a backend or the fallback fails but the decision goes on, or is about to be rejected.
   * Defaults to `console.error`. The error is safe to log: see `DecisionError`.
   */
  onError?(error: DecisionError, context: { backend: string; correlationId?: string }): void;
}

export interface DecisionClient {
  /**
   * Answers the questions. Rejects only when aborted or when nothing could be answered at all: an unsure answer is
   * returned with its low confidence, for the caller to weigh.
   */
  decide(request: DecisionRequest, options?: DecideOptions): Promise<DecisionResult>;
}

/** `persona` also covers `persona.<anything>`, so a threshold need not name every plan. */
function thresholdFor(config: DecisionConfig, id: string): number {
  const { thresholds = {}, minConfidence = DEFAULT_MIN_CONFIDENCE } = config;
  for (const key of [id, id.split('.')[0] ?? id]) if (Object.hasOwn(thresholds, key)) return thresholds[key] ?? minConfidence;
  return minConfidence;
}

/**
 * Runs a step that may ignore its signal, and stops waiting for it at the deadline or when the caller
 * gives up. Covers all of the step: fetching a key can hang as well as the request can.
 */
async function withDeadline<T>(
  backend: string,
  ms: number,
  caller: AbortSignal | undefined,
  step: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let giveUp!: (reason: unknown) => void;
  const stopped = new Promise<never>((_, reject) => {
    giveUp = reject;
  });
  const stop = (reason: unknown) => {
    controller.abort(reason);
    giveUp(reason);
  };
  const onCallerAbort = () => stop(caller?.reason);
  const timer = setTimeout(() => stop(new DecisionError(backend, 'timeout')), ms);
  caller?.addEventListener('abort', onCallerAbort, { once: true });
  try {
    return await Promise.race([step(controller.signal), stopped]);
  } finally {
    clearTimeout(timer);
    caller?.removeEventListener('abort', onCallerAbort);
  }
}

/**
 * Builds a client from a config. Throws when the config is invalid, a key is missing, or a URL is not
 * allowed, so a bad config shows up when a session starts rather than on every turn.
 */
export function createDecisionClient(config: DecisionConfig, options: DecisionClientOptions = {}): DecisionClient {
  const checked = decisionConfigSchema.parse(config);
  const backend = createBackend(checked.backend, options);
  const fallback = checked.fallback === undefined ? null : createBedrockFallback(checked.fallback);
  const name = checked.backend.type;
  const onError =
    options.onError ??
    ((error: DecisionError, { backend: failed, correlationId }: { backend: string; correlationId?: string }) =>
      console.error(`decisions: ${failed} failed${correlationId ? ` (correlationId ${correlationId})` : ''}: ${error.message}`));

  return {
    async decide({ state, questions }, { signal, correlationId } = {}) {
      signal?.throwIfAborted();
      const ids = Object.keys(questions);
      if (ids.length === 0) return { answers: {} };

      const context = (failed: string) => ({ backend: failed, ...(correlationId === undefined ? {} : { correlationId }) });
      /** Runs one step of the cascade; its failure is only reported, unless the caller gave up. */
      let failure: DecisionError | undefined;
      const attempt = async (
        who: string,
        ms: number,
        step: (within: AbortSignal) => Promise<Record<string, Decision>>,
      ): Promise<Record<string, Decision>> => {
        let decisions: Record<string, Decision> = {};
        try {
          decisions = await withDeadline(who, ms, signal, step);
        } catch (error) {
          signal?.throwIfAborted();
          failure = toDecisionError(error, who);
          onError(failure, context(who));
        }
        // A step can finish in spite of the abort. Its answer is no longer wanted.
        signal?.throwIfAborted();
        return decisions;
      };

      const answers: Record<string, Decision | undefined> = await attempt(name, checked.backend.timeoutMs ?? DEFAULT_TIMEOUT_MS, async (within) => {
        const started = performance.now();
        const response = await backend.send(
          { state, questions },
          { signal: within, ...(correlationId === undefined ? {} : { correlationId }) },
        );
        const latencyMs = Math.round(performance.now() - started);
        return readResponse(questions, response, { backend: name, model: backend.model, latencyMs });
      });

      const unsure = ids.filter((id) => (answers[id]?.confidence ?? -1) < thresholdFor(checked, id));
      if (fallback !== null && unsure.length > 0) {
        const again = Object.fromEntries(Object.entries(questions).filter(([id]) => unsure.includes(id)));
        const second = await attempt('bedrock', checked.fallback?.timeoutMs ?? DEFAULT_FALLBACK_TIMEOUT_MS, (within) =>
          fallback({ state, questions: again }, within),
        );
        for (const [id, decision] of Object.entries(second)) {
          const first = answers[id];
          answers[id] = first === undefined ? decision : { ...decision, first };
        }
      }

      if (Object.keys(answers).length === 0)
        throw new DecisionError('decisions', 'unanswered', undefined, failure);
      return { answers };
    },
  };
}
