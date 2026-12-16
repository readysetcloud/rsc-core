import { DecisionError } from './errors.js';
import type { Decision, DecisionQuestion } from './types.js';

// Reads what a backend sent back. Nothing in a response is trusted to match the
// question: an answer that does not fit it is treated as no answer, so it goes
// to the fallback instead of reaching code that branches on it.

type Source = Pick<Decision, 'backend' | 'model' | 'latencyMs'>;

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const inRange = (value: unknown, max: number): value is number =>
  typeof value === 'number' && value >= 0 && value <= max;

/** The ids a question's probabilities are keyed by. */
export function optionIds(question: DecisionQuestion): string[] {
  if (question.type === 'noul') return ['true', 'false'];
  return Object.keys(question.criteria);
}

/**
 * A probability for every option, or undefined when any is missing or is not one. A partial set must
 * not pass: what is missing would read as zero, and make the rest look certain.
 */
export function readProbabilities(question: DecisionQuestion, sent: unknown): Record<string, number> | undefined {
  if (!isRecord(sent)) return undefined;
  const probabilities: Record<string, number> = {};
  for (const id of optionIds(question)) {
    const p = Object.hasOwn(sent, id) ? sent[id] : undefined;
    if (!inRange(p, 1)) return undefined;
    probabilities[id] = p;
  }
  return probabilities;
}

// Backends round what they send, so a sound distribution can miss these by a little.
const SUM_TOLERANCE = 0.05;
const TOP_TOLERANCE = 0.01;
// Wide on purpose: vLLM's documented example has a score 0.2 away from its own probabilities.
const SCORE_TOLERANCE = 0.5;

const expectedLevel = (question: DecisionQuestion, probabilities: Record<string, number>) =>
  optionIds(question).reduce((sum, id, i) => sum + (probabilities[id] ?? 0) * i, 0);

/**
 * How concentrated the probabilities are, as TypeSafe and Strands Decider define it. Backends send
 * this for a choice or a score; a yes/no answer has none, so it is the two-option case: |2p - 1|.
 */
export function confidenceOf(question: DecisionQuestion, probabilities: Record<string, number>): number {
  const p = optionIds(question).map((id) => probabilities[id] ?? 0);
  if (p.length < 2) return 1;
  let confidence: number;
  if (question.type === 'score') {
    const mean = expectedLevel(question, probabilities);
    const sigma = Math.sqrt(p.reduce((sum, pi, i) => sum + pi * (i - mean) ** 2, 0));
    confidence = 1 - sigma / ((p.length - 1) / 2);
  } else {
    confidence = (p.length * Math.max(...p) - 1) / (p.length - 1);
  }
  return Math.min(1, Math.max(0, confidence));
}

/** The decision a set of probabilities amounts to. */
export function decisionFrom(
  question: DecisionQuestion,
  probabilities: Record<string, number>,
  source: Source,
): Decision {
  const base = { probabilities, confidence: confidenceOf(question, probabilities), ...source };
  const ids = optionIds(question);
  if (question.type === 'noul') return { type: 'noul', noul: probabilities.true ?? 0, ...base };
  if (question.type === 'score')
    return { type: 'score', score: expectedLevel(question, probabilities), ...base };
  const choice = ids.reduce((best, id) => ((probabilities[id] ?? 0) > (probabilities[best] ?? 0) ? id : best));
  return { type: 'choice', choice, ...base };
}

function readAnswer(question: DecisionQuestion, answer: unknown, source: Source): Decision | undefined {
  if (!isRecord(answer) || answer.type !== question.type) return undefined;

  if (question.type === 'noul') {
    if (!inRange(answer.noul, 1)) return undefined;
    const decision = decisionFrom(question, { true: answer.noul, false: 1 - answer.noul }, source);
    return inRange(answer.confidence, 1) ? { ...decision, confidence: answer.confidence } : decision;
  }

  const probabilities = readProbabilities(question, answer.probabilities);
  if (probabilities === undefined) return undefined;
  const values = Object.values(probabilities);
  if (Math.abs(values.reduce((sum, p) => sum + p, 0) - 1) > SUM_TOLERANCE) return undefined;
  const confidence = inRange(answer.confidence, 1) ? answer.confidence : confidenceOf(question, probabilities);
  const base = { probabilities, confidence, ...source };

  // The answer has to be the one its probabilities point to.
  if (question.type === 'score') {
    const { score } = answer;
    if (!inRange(score, question.criteria.length - 1)) return undefined;
    if (Math.abs(score - expectedLevel(question, probabilities)) > SCORE_TOLERANCE) return undefined;
    return { type: 'score', score, ...base };
  }
  const { choice } = answer;
  if (typeof choice !== 'string' || !Object.hasOwn(probabilities, choice)) return undefined;
  if ((probabilities[choice] ?? 0) < Math.max(...values) - TOP_TOLERANCE) return undefined;
  return { type: 'choice', choice, ...base };
}

/** The usable answers in a `/v1/systemone` response. Throws when it is not one at all. */
export function readResponse(
  questions: Readonly<Record<string, DecisionQuestion>>,
  response: unknown,
  source: Source,
): Record<string, Decision> {
  if (!isRecord(response) || !isRecord(response.answers)) throw new DecisionError(source.backend, 'invalid_response');
  const named = typeof response.model === 'string' ? { ...source, model: response.model } : source;
  const decisions: Record<string, Decision> = {};
  for (const [id, question] of Object.entries(questions)) {
    const decision = readAnswer(question, response.answers[id], named);
    if (decision !== undefined) decisions[id] = decision;
  }
  return decisions;
}
