import { readResponse } from './answers.js';
import { createBackend, type BackendOptions } from './backends.js';
import { createBedrockFallback } from './bedrock.js';
import { decisionConfigSchema, type Decision, type DecisionConfig, type DecisionRequest, type DecisionResult } from './types.js';

// Fast typed decisions with a cascade: a decision model answers every question in
// one call, and only what it is unsure about goes to a Bedrock model.

const DEFAULT_MIN_CONFIDENCE = 0.5;
const DEFAULT_TIMEOUT_MS = 2_000;
const DEFAULT_FALLBACK_TIMEOUT_MS = 5_000;

export interface DecideOptions {
  /** Aborts the whole decision. Nothing falls back after it. */
  signal?: AbortSignal;
  /** Sent as `x-correlation-id` to backends reached over HTTP, and passed to `onError`. */
  correlationId?: string;
}

export interface DecisionClientOptions extends BackendOptions {
  /**
   * Told when a backend or the fallback fails but the decision goes on, or is about to be rejected.
   * Defaults to `console.error`.
   */
  onError?(error: unknown, context: { backend: string; correlationId?: string }): void;
}

export interface DecisionClient {
  /**
   * Answers the questions. Rejects only when nothing could be answered at all: an unsure answer is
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
    ((error: unknown, { backend: failed, correlationId }: { backend: string; correlationId?: string }) =>
      console.error(`decisions: ${failed} failed${correlationId ? ` (correlationId ${correlationId})` : ''}`, error));

  return {
    async decide({ state, questions }, { signal, correlationId } = {}) {
      signal?.throwIfAborted();
      const ids = Object.keys(questions);
      if (ids.length === 0) return { answers: {} };

      const context = (failed: string) => ({ backend: failed, ...(correlationId === undefined ? {} : { correlationId }) });
      const within = (ms: number) => {
        const timeout = AbortSignal.timeout(ms);
        return signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
      };
      /** Runs one step of the cascade; its failure is only reported, unless the caller gave up. */
      let failure: unknown;
      const attempt = async (who: string, step: () => Promise<Record<string, Decision>>) => {
        try {
          return await step();
        } catch (error) {
          signal?.throwIfAborted();
          failure = error;
          onError(error, context(who));
          return {};
        }
      };

      const answers: Record<string, Decision | undefined> = await attempt(name, async () => {
        const started = performance.now();
        const response = await backend.send(
          { state, questions },
          { signal: within(checked.backend.timeoutMs ?? DEFAULT_TIMEOUT_MS), ...(correlationId === undefined ? {} : { correlationId }) },
        );
        const latencyMs = Math.round(performance.now() - started);
        return readResponse(questions, response, { backend: name, model: backend.model, latencyMs });
      });

      const unsure = ids.filter((id) => (answers[id]?.confidence ?? -1) < thresholdFor(checked, id));
      if (fallback !== null && unsure.length > 0) {
        const again = Object.fromEntries(Object.entries(questions).filter(([id]) => unsure.includes(id)));
        const second = await attempt('bedrock', () =>
          fallback({ state, questions: again }, within(checked.fallback?.timeoutMs ?? DEFAULT_FALLBACK_TIMEOUT_MS)),
        );
        for (const [id, decision] of Object.entries(second)) {
          const first = answers[id];
          answers[id] = first === undefined ? decision : { ...decision, first };
        }
      }

      if (Object.keys(answers).length === 0)
        throw new Error('decisions: no question could be answered', failure === undefined ? {} : { cause: failure });
      return { answers };
    },
  };
}
