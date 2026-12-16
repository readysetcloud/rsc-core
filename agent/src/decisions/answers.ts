import type { Decision, DecisionQuestion } from './types.js';

// Reads what a backend sent back. Nothing in a response is trusted to match the
// question: an answer that does not fit it is treated as no answer, so it goes
// to the fallback instead of reaching code that branches on it.

type Source = Pick<Decision, 'backend' | 'model' | 'latencyMs'>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const inRange = (value: unknown, max: number): value is number =>
  typeof value === 'number' && value >= 0 && value <= max;

/** The ids a question's probabilities are keyed by. */
export function optionIds(question: DecisionQuestion): string[] {
  if (question.type === 'noul') return ['true', 'false'];
  return Object.keys(question.criteria);
}

/**
 * How concentrated the probabilities are, as TypeSafe and Strands Decider define it. Backends send
 * this for a choice or a score; a yes/no answer has none, so it is the two-option case: |2p - 1|.
 */
export function confidenceOf(question: DecisionQuestion, probabilities: Record<string, number>): number {
  const p = optionIds(question).map((id) => probabilities[id] ?? 0);
  if (p.length < 2) return 1;
  let confidence: number;
  if (question.type === 'score') {
    const mean = p.reduce((sum, pi, i) => sum + pi * i, 0);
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
    return { type: 'score', score: ids.reduce((sum, id, i) => sum + (probabilities[id] ?? 0) * i, 0), ...base };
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

  const sent = isRecord(answer.probabilities) ? answer.probabilities : {};
  const probabilities: Record<string, number> = {};
  for (const id of optionIds(question)) {
    const p = sent[id];
    if (inRange(p, 1)) probabilities[id] = p;
  }
  // Without either there is no telling how sure it was.
  if (!inRange(answer.confidence, 1) && Object.keys(probabilities).length === 0) return undefined;
  const confidence = inRange(answer.confidence, 1) ? answer.confidence : confidenceOf(question, probabilities);
  const base = { probabilities, confidence, ...source };

  if (question.type === 'score')
    return inRange(answer.score, question.criteria.length - 1) ? { type: 'score', score: answer.score, ...base } : undefined;
  return typeof answer.choice === 'string' && Object.hasOwn(question.criteria, answer.choice)
    ? { type: 'choice', choice: answer.choice, ...base }
    : undefined;
}

/** The usable answers in a `/v1/systemone` response. Throws when it is not one at all. */
export function readResponse(
  questions: Readonly<Record<string, DecisionQuestion>>,
  response: unknown,
  source: Source,
): Record<string, Decision> {
  if (!isRecord(response) || !isRecord(response.answers)) throw new Error(`${source.backend} sent no answers`);
  const named = typeof response.model === 'string' ? { ...source, model: response.model } : source;
  const decisions: Record<string, Decision> = {};
  for (const [id, question] of Object.entries(questions)) {
    const decision = readAnswer(question, response.answers[id], named);
    if (decision !== undefined) decisions[id] = decision;
  }
  return decisions;
}
