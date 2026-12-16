// Strands-free decisions subpath (@readysetcloud/agent/decisions): fast typed
// decisions (yes/no, choose one, score) from a swappable decision model, with a
// Bedrock model behind it for the answers it is unsure about.

export {
  createDecisionClient,
  type DecideOptions,
  type DecisionClient,
  type DecisionClientOptions,
} from './client.js';
export { DecisionError, type DecisionErrorCode } from './errors.js';
export type { ApiKey, BackendOptions } from './backends.js';
export {
  decisionConfigSchema,
  type ChoiceQuestion,
  type Decision,
  type DecisionBackendConfig,
  type DecisionConfig,
  type DecisionFallbackConfig,
  type DecisionQuestion,
  type DecisionRequest,
  type DecisionResult,
  type DecisionState,
  type NoulQuestion,
  type ScoreQuestion,
} from './types.js';
