import { beforeEach, describe, expect, it, vi } from 'vitest';
import { guidedPlanTurn } from '../agency/guided-turn.js';
import { definePlan } from '../agency/plan.js';
import { confidenceOf } from './answers.js';
import { createDecisionClient, type DecisionClientOptions } from './client.js';
import { DecisionError } from './errors.js';
import type { DecisionConfig, DecisionQuestion } from './types.js';

const aws = vi.hoisted(() => ({
  lambda: vi.fn(), sagemaker: vi.fn(), bedrock: vi.fn(), clients: [] as unknown[],
}));
const fake = (send: (input: unknown, options: unknown) => unknown) =>
  class {
    constructor(config: unknown) { aws.clients.push(config); }
    send(command: { input: unknown }, options: unknown) { return send(command.input, options); }
  };
const command = () => class { constructor(public input: unknown) {} };
vi.mock('@aws-sdk/client-lambda', () => ({ LambdaClient: fake((i, o) => aws.lambda(i, o)), InvokeCommand: command() }));
vi.mock('@aws-sdk/client-sagemaker-runtime', () => ({ SageMakerRuntimeClient: fake((i, o) => aws.sagemaker(i, o)), InvokeEndpointCommand: command() }));
vi.mock('@aws-sdk/client-bedrock-runtime', () => ({ BedrockRuntimeClient: fake((i, o) => aws.bedrock(i, o)), ConverseCommand: command() }));

beforeEach(() => {
  vi.resetAllMocks();
  aws.clients.length = 0;
});

// The request and response are the example in Liquid's API reference, which
// implements TypeSafe's API. Strands Decider's schema.py has the same shapes.
const state = 'Help! My payouts have been failing for 3 days.';
const questions = {
  department: { type: 'choice', instructions: 'Which team?', criteria: { billing: 'Payments', technical: 'Bugs', sales: 'Pricing' } },
  is_urgent: { type: 'noul', instructions: 'Does this convey urgency?' },
  frustration: { type: 'score', instructions: 'How frustrated?', criteria: ['Calm', 'Frustrated', 'Very angry'] },
} satisfies Record<string, DecisionQuestion>;
const documented = {
  model: 'served-model',
  answers: {
    department: { type: 'choice', choice: 'technical', probabilities: { billing: 0.31, technical: 0.67, sales: 0.02 }, confidence: 0.5 },
    is_urgent: { type: 'noul', noul: 0.95 },
    frustration: {
      type: 'score', score: 1.05, legend: { 0: 'Calm', 1: 'Frustrated', 2: 'Very angry' },
      probabilities: { 0: 0, 1: 0.95, 2: 0.05 }, confidence: 0.92,
    },
  },
  usage: { input_tokens: 912, output_tokens: 0 },
};
const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

function setup(config: DecisionConfig, response: unknown = documented, options: DecisionClientOptions = {}) {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json(response));
  const onError = vi.fn<NonNullable<DecisionClientOptions['onError']>>();
  const client = createDecisionClient(config, {
    fetch, onError, apiKeys: { jev: 'jev-key', liquid: async () => 'liquid-key' }, allowedHosts: ['decider.internal:8000'], ...options,
  });
  return { client, fetch, onError };
}
const jev: DecisionConfig = { backend: { type: 'jev' } };

describe('backend contracts', () => {
  const answers = (backend: string) => ({
    department: {
      type: 'choice', choice: 'technical', probabilities: { billing: 0.31, technical: 0.67, sales: 0.02 }, confidence: 0.5,
      backend, model: 'served-model', latencyMs: expect.any(Number),
    },
    is_urgent: {
      type: 'noul', noul: 0.95, probabilities: { true: 0.95, false: expect.closeTo(0.05) }, confidence: expect.closeTo(0.9),
      backend, model: 'served-model', latencyMs: expect.any(Number),
    },
    frustration: {
      type: 'score', score: 1.05, probabilities: { 0: 0, 1: 0.95, 2: 0.05 }, confidence: 0.92,
      backend, model: 'served-model', latencyMs: expect.any(Number),
    },
  });

  it.each<[string, DecisionConfig['backend'], string, string | null, string | undefined]>([
    ['jev', { type: 'jev' }, 'https://api.typesafe.ai/v1/systemone', 'Bearer jev-key', 'jev-latest'],
    ['liquid', { type: 'liquid', model: 'd1.2' }, 'https://api.liquid.ai/decisions/v1/systemone', 'Bearer liquid-key', 'd1.2'],
    ['strands-decider', { type: 'strands-decider', url: 'http://decider.internal:8000/' }, 'http://decider.internal:8000/v1/systemone', null, undefined],
  ])('%s over HTTP', async (name, backend, url, authorization, model) => {
    const { client, fetch } = setup({ backend });
    const result = await client.decide({ state, questions }, { correlationId: 'c-1' });
    expect(result.answers).toEqual(answers(name));

    const [calledUrl, init] = fetch.mock.calls[0]!;
    const headers = new Headers(init?.headers);
    expect(calledUrl).toBe(url);
    expect(init).toMatchObject({ method: 'POST', redirect: 'error' });
    expect(headers.get('authorization')).toBe(authorization);
    expect(headers.get('content-type')).toBe('application/json');
    expect(headers.get('x-correlation-id')).toBe('c-1');
    expect(JSON.parse(String(init?.body))).toEqual({ ...(model ? { model } : {}), state, questions });
  });

  it('strands-decider by direct Lambda invoke', async () => {
    aws.lambda.mockResolvedValue({ Payload: bytes(documented) });
    const { client, fetch } = setup({ backend: { type: 'strands-decider', functionName: 'decider:live', region: 'us-west-2' } });
    expect((await client.decide({ state, questions })).answers).toEqual(answers('strands-decider'));
    const [input] = aws.lambda.mock.calls[0]!;
    expect(input).toEqual({ FunctionName: 'decider:live', Payload: expect.any(String) });
    expect(JSON.parse(input.Payload)).toEqual({ state, questions });
    expect(aws.clients).toEqual([{ maxAttempts: 1, region: 'us-west-2' }]);
    expect(fetch).not.toHaveBeenCalled();
    await client.decide({ state, questions });
    expect(aws.clients).toHaveLength(1);
  });

  it('strands-decider on a SageMaker endpoint', async () => {
    aws.sagemaker.mockResolvedValue({ Body: bytes(documented) });
    const { client } = setup({ backend: { type: 'strands-decider', endpointName: 'decider' } });
    expect((await client.decide({ state, questions })).answers).toEqual(answers('strands-decider'));
    const [input] = aws.sagemaker.mock.calls[0]!;
    expect(input).toMatchObject({ EndpointName: 'decider', ContentType: 'application/json' });
    expect(JSON.parse(input.Body)).toEqual({ state, questions });
  });

  it('reports a Lambda function error as a failure', async () => {
    aws.lambda.mockResolvedValue({ FunctionError: 'Unhandled', Payload: bytes({ errorMessage: state }) });
    const { client } = setup({ backend: { type: 'strands-decider', functionName: 'f' } });
    const error = await client.decide({ state, questions }).catch((e: Error) => e);
    expect(error).toMatchObject({ code: 'unanswered', cause: { backend: 'strands-decider', code: 'request_failed' } });
  });

  it('keeps the confidence vLLM gives a yes/no answer', async () => {
    const { client } = setup(jev, { answers: { is_urgent: { type: 'noul', noul: 0.02, probabilities: { yes: 0.02, no: 0.98 }, confidence: 0.7 } } });
    const { answers: got } = await client.decide({ state, questions: { is_urgent: questions.is_urgent } });
    expect(got.is_urgent).toMatchObject({ noul: 0.02, confidence: 0.7, model: 'jev-latest' });
  });

  it('sends only the documented question fields', async () => {
    const { client, fetch } = setup(jev);
    await client.decide({ state, questions: { is_urgent: { ...questions.is_urgent, note: 'mine' } as DecisionQuestion } });
    expect(JSON.parse(String(fetch.mock.calls[0]![1]?.body)).questions).toEqual({ is_urgent: questions.is_urgent });
  });
});

describe('confidence', () => {
  it('matches the published formulas', () => {
    expect(confidenceOf(questions.department, { billing: 0.31, technical: 0.67, sales: 0.02 })).toBeCloseTo(0.505);
    expect(confidenceOf(questions.department, { billing: 1 / 3, technical: 1 / 3, sales: 1 / 3 })).toBeCloseTo(0);
    expect(confidenceOf(questions.is_urgent, { true: 0.1, false: 0.9 })).toBeCloseTo(0.8);
    expect(confidenceOf(questions.frustration, { 0: 0, 1: 1, 2: 0 })).toBe(1);
    expect(confidenceOf(questions.frustration, { 0: 0.5, 1: 0, 2: 0.5 })).toBeCloseTo(0);
  });
});

describe('cascade', () => {
  const pick = { type: 'choice', instructions: 'Which?', criteria: { yes: 'Yes', no: 'No' } } satisfies DecisionQuestion;
  const says = (confidence: number) => ({ type: 'choice', choice: 'yes', confidence, probabilities: { yes: (1 + confidence) / 2, no: (1 - confidence) / 2 } });
  const bedrockSays = (input: unknown) =>
    aws.bedrock.mockResolvedValue({ output: { message: { content: [{ text: 'ok' }, { toolUse: { name: 'answer', input } }] } } });
  const config: DecisionConfig = { ...jev, fallback: { modelId: 'small' }, minConfidence: 0.6 };

  it.each([
    ['above', 0.61, 'jev'],
    ['at', 0.6, 'jev'],
    ['below', 0.59, 'bedrock'],
  ])('%s the threshold, %d is answered by %s', async (_where, confidence, backend) => {
    bedrockSays({ q0: { o0: 0.1, o1: 0.9 } });
    const { client } = setup(config, { answers: { q: says(confidence) } });
    const { answers } = await client.decide({ state, questions: { q: pick } });
    expect(answers.q?.backend).toBe(backend);
    expect(aws.bedrock).toHaveBeenCalledTimes(backend === 'bedrock' ? 1 : 0);
  });

  it('sends on only what is unsure, and keeps the first answer for the log', async () => {
    bedrockSays({ q0: { o0: 0.2, o1: 0.6 } });
    const { client } = setup(config, { answers: { sure: says(0.9), unsure: says(0.1) } });
    const { answers } = await client.decide({ state, questions: { sure: pick, unsure: { ...pick, instructions: 'Really?' } } });
    expect(answers.sure).toMatchObject({ backend: 'jev', choice: 'yes' });
    expect(answers.unsure).toEqual({
      type: 'choice', choice: 'no', probabilities: { yes: expect.closeTo(0.25), no: expect.closeTo(0.75) }, confidence: expect.closeTo(0.5),
      backend: 'bedrock', model: 'small', latencyMs: expect.any(Number),
      first: expect.objectContaining({ backend: 'jev', choice: 'yes', confidence: 0.1 }),
    });
    const [input] = aws.bedrock.mock.calls[0]!;
    expect(input.messages[0].content[0].text).toContain('Really?');
    expect(input.messages[0].content[0].text).not.toContain('Which?');
    expect(input.toolConfig.toolChoice).toEqual({ tool: { name: 'answer' } });
  });

  it('reads thresholds by question, and by the part of its id before the dot', async () => {
    bedrockSays({ q0: { o0: 1, o1: 0 } });
    const thresholds = { strict: 0.95, persona: 0.2 };
    const { client } = setup({ ...config, thresholds }, { answers: { strict: says(0.9), 'persona.garden': says(0.3), other: says(0.7) } });
    const { answers } = await client.decide({ state, questions: { strict: pick, 'persona.garden': pick, other: pick } });
    expect(Object.entries(answers).map(([id, a]) => [id, a?.backend])).toEqual([['strict', 'bedrock'], ['persona.garden', 'jev'], ['other', 'jev']]);
  });

  it('asks the fallback every question type', async () => {
    bedrockSays({ q0: { o0: 0.1, o1: 0.8, o2: 0.1 }, q1: { o0: 0.9, o1: 0.1 }, q2: { o0: 0, o1: 0.5, o2: 0.5 } });
    const { client } = setup(config, { answers: {} });
    const { answers } = await client.decide({ state: { message: 'hi' }, questions });
    expect(answers.department).toMatchObject({ choice: 'technical' });
    expect(answers.is_urgent).toMatchObject({ noul: expect.closeTo(0.9) });
    expect(answers.frustration).toMatchObject({ score: expect.closeTo(1.5) });
    expect(aws.bedrock.mock.calls[0]![0].messages[0].content[0].text).toContain('{"message":"hi"}');
  });

  it.each([
    ['is missing', undefined],
    ['names an option that was not offered', { ...says(0.9), choice: 'toString' }],
    ['is of another type', { type: 'noul', noul: 0.9 }],
    ['has no sign of how sure it is', { type: 'choice', choice: 'yes' }],
  ])('falls back when an answer %s', async (_what, answer) => {
    bedrockSays({ q0: { o0: 0, o1: 1 } });
    const { client } = setup(config, { answers: { q: answer } });
    expect((await client.decide({ state, questions: { q: pick } })).answers.q).toMatchObject({ backend: 'bedrock', choice: 'no' });
  });

  it('falls back for everything when the backend fails, without leaking the message', async () => {
    bedrockSays({ q0: { o0: 1, o1: 0 } });
    const { client, onError } = setup(config, {}, { fetch: async () => new Response(`bad: ${state}`, { status: 429 }) });
    expect((await client.decide({ state, questions: { q: pick } }, { correlationId: 'c-2' })).answers.q?.backend).toBe('bedrock');
    expect(onError).toHaveBeenCalledExactlyOnceWith(new DecisionError('jev', 'request_failed', 429), { backend: 'jev', correlationId: 'c-2' });
  });

  it('falls back when the backend is too slow', async () => {
    bedrockSays({ q0: { o0: 1, o1: 0 } });
    const hangs: typeof fetch = (_url, init) => new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal?.reason)));
    const { client } = setup({ ...config, backend: { type: 'jev', timeoutMs: 10 } }, {}, { fetch: hangs });
    expect((await client.decide({ state, questions: { q: pick } })).answers.q?.backend).toBe('bedrock');
  });

  it('keeps an unsure answer when the fallback fails or there is none', async () => {
    aws.bedrock.mockRejectedValue(new Error('throttled'));
    const failing = setup(config, { answers: { q: says(0.1) } });
    expect((await failing.client.decide({ state, questions: { q: pick } })).answers.q).toMatchObject({ backend: 'jev', confidence: 0.1 });
    expect(failing.onError).toHaveBeenCalledWith(new DecisionError('bedrock', 'request_failed'), { backend: 'bedrock' });
    const alone = setup({ ...jev, minConfidence: 0.6 }, { answers: { q: says(0.1) } });
    expect((await alone.client.decide({ state, questions: { q: pick } })).answers.q).toMatchObject({ confidence: 0.1 });
  });

  it('rejects when nobody answered, and does not fall back once the caller gave up', async () => {
    aws.bedrock.mockRejectedValue(new Error('throttled'));
    await expect(setup(config, {}).client.decide({ state, questions: { q: pick } })).rejects.toThrow('no question could be answered');
    aws.bedrock.mockClear();
    const controller = new AbortController();
    const { client, onError } = setup(config, {}, { fetch: async () => { controller.abort(new Error('gone')); throw new Error('x'); } });
    await expect(client.decide({ state, questions: { q: pick } }, { signal: controller.signal })).rejects.toThrow('gone');
    expect(aws.bedrock).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it('makes no call without questions', async () => {
    const { client, fetch } = setup(config);
    expect(await client.decide({ state, questions: {} })).toEqual({ answers: {} });
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('config', () => {
  it('changes the backend and thresholds as data', async () => {
    const stored = ['{"backend":{"type":"jev"}}', '{"backend":{"type":"liquid"},"minConfidence":0.9}'];
    const urls: unknown[] = [];
    for (const row of stored) {
      const { client, fetch } = setup(JSON.parse(row));
      await client.decide({ state, questions });
      urls.push(fetch.mock.calls[0]![0]);
    }
    expect(urls).toEqual(['https://api.typesafe.ai/v1/systemone', 'https://api.liquid.ai/decisions/v1/systemone']);
  });

  it.each([
    ['a host that is not allowed', { type: 'strands-decider', url: 'https://evil.example' }, /not in allowedHosts/],
    ['an allowed host in the credentials', { type: 'strands-decider', url: 'https://decider.internal:8000@evil.example' }, /not in allowedHosts/],
    ['two ways to reach a decider', { type: 'strands-decider', functionName: 'f', endpointName: 'e' }, /exactly one/],
    ['no way to reach a decider', { type: 'strands-decider' }, /exactly one/],
    ['a URL for a hosted backend', { type: 'jev', url: 'https://evil.example' }, /url/],
    ['an unknown backend', { type: 'other' }, /Invalid/],
  ])('refuses %s', (_what, backend, message) => {
    expect(() => setup({ backend } as DecisionConfig)).toThrow(message);
  });

  it('refuses every URL without an allowlist, and a hosted backend without a key', () => {
    expect(() => createDecisionClient({ backend: { type: 'strands-decider', url: 'http://decider.internal:8000' } })).toThrow(/not in allowedHosts/);
    expect(() => createDecisionClient(jev)).toThrow(/needs an API key/);
  });
});

it('plugs into guidedPlanTurn as it is', async () => {
  const plan = definePlan({ id: 'okra', description: 'Grow okra', milestones: [{ id: 'm', check: 'c', objectives: [{ id: 'sow', prompt: 'Sow.' }] }] });
  const { client, fetch } = setup(jev, { answers: { plan: { type: 'choice', choice: 'okra', probabilities: { okra: 0.9, none: 0.1 }, confidence: 0.8 } } });
  const onPlan = vi.fn();
  const hook = guidedPlanTurn({ plans: [plan], planId: null, readProgress: async () => null, decisions: { decide: client.decide, onPlan } });
  const guidance = await hook({ sessionId: 's', request: 'okra please', correlationId: 'c-3', signal: new AbortController().signal });
  expect(onPlan).toHaveBeenCalledWith({ planId: 'okra', personaId: null }, expect.anything());
  expect(guidance && guidance.context?.join('\n')).toContain('[sow] next');
  expect(new Headers(fetch.mock.calls[0]![1]?.headers).get('x-correlation-id')).toBe('c-3');
});

describe('what a provider sends is not trusted', () => {
  const pick = { type: 'choice', instructions: 'Which?', criteria: { a: 'A', b: 'B' } } satisfies DecisionQuestion;
  const rate = { type: 'score', instructions: 'How?', criteria: ['Low', 'Mid', 'High'] } satisfies DecisionQuestion;
  const config: DecisionConfig = { ...jev, fallback: { modelId: 'small' } };
  const bedrockSays = (input: unknown) =>
    aws.bedrock.mockResolvedValue({ output: { message: { content: [{ toolUse: { name: 'answer', input } }] } } });

  it.each<[string, DecisionQuestion, unknown]>([
    ['every option certain', pick, { type: 'choice', choice: 'a', probabilities: { a: 1, b: 1 } }],
    ['the same, with a confidence', pick, { type: 'choice', choice: 'a', probabilities: { a: 1, b: 1 }, confidence: 1 }],
    ['an option missing', pick, { type: 'choice', choice: 'a', probabilities: { a: 1 }, confidence: 1 }],
    ['no probabilities', pick, { type: 'choice', choice: 'a', confidence: 1 }],
    ['a probability that is not one', pick, { type: 'choice', choice: 'a', probabilities: { a: 1.5, b: -0.5 }, confidence: 1 }],
    ['too little in all', pick, { type: 'choice', choice: 'a', probabilities: { a: 0.5, b: 0.1 }, confidence: 1 }],
    ['a choice its probabilities reject', pick, { type: 'choice', choice: 'a', probabilities: { a: 0.1, b: 0.9 }, confidence: 1 }],
    ['only the first level', rate, { type: 'score', score: 0, probabilities: { 0: 1 } }],
    ['levels that are all zero', rate, { type: 'score', score: 0, probabilities: { 0: 0, 1: 0, 2: 0 } }],
    ['a score its probabilities reject', rate, { type: 'score', score: 2, probabilities: { 0: 1, 1: 0, 2: 0 }, confidence: 1 }],
  ])('falls back on %s', async (_what, question, answer) => {
    bedrockSays({ q0: { o0: 0, o1: 1, o2: 0 } });
    const { client } = setup(config, { answers: { q: answer } });
    const { answers } = await client.decide({ state, questions: { q: question } });
    expect(answers.q).toMatchObject({ backend: 'bedrock' });
    expect(answers.q?.first).toBeUndefined();
  });

  it('accepts rounding, and the score in the vLLM docs', async () => {
    const { client } = setup(config, { answers: {
      third: { type: 'choice', choice: 'b', probabilities: { a: 0.33, b: 0.33, c: 0.33 }, confidence: 0.9 },
      tone: { type: 'score', score: 0.6, probabilities: { 0: 0.7, 1: 0.2, 2: 0.1 }, confidence: 0.65 },
    } });
    const third = { ...pick, criteria: { a: 'A', b: 'B', c: 'C' } };
    const { answers } = await client.decide({ state, questions: { third, tone: rate } });
    expect(answers).toMatchObject({ third: { backend: 'jev', choice: 'b' }, tone: { backend: 'jev', score: 0.6 } });
  });

  it.each([
    ['leaves an option out', { q0: { o0: 1 } }],
    ['gives something that is not a probability', { q0: { o0: 1, o1: 'no' } }],
    ['gives nothing any weight', { q0: { o0: 0, o1: 0 } }],
    ['answers with something else', { q0: 'a' }],
  ])('does not take the fallback for an answer when it %s', async (_what, input) => {
    bedrockSays(input);
    const unsure = { type: 'choice', choice: 'a', probabilities: { a: 0.55, b: 0.45 }, confidence: 0.1 };
    const { client } = setup(config, { answers: { q: unsure } });
    expect((await client.decide({ state, questions: { q: pick } })).answers.q).toMatchObject({ backend: 'jev', confidence: 0.1 });
    await expect(setup(config, { answers: {} }).client.decide({ state, questions: { q: pick } })).rejects.toThrow('no question could be answered');
  });
});

describe('deadlines and cancellation', () => {
  const q = { q: { type: 'noul', instructions: 'Yes?' } } satisfies Record<string, DecisionQuestion>;
  const config: DecisionConfig = { backend: { type: 'jev', timeoutMs: 20 }, fallback: { modelId: 'small', timeoutMs: 20 } };
  const never = () => new Promise<never>(() => {});
  const bedrockAnswers = () =>
    aws.bedrock.mockResolvedValue({ output: { message: { content: [{ toolUse: { name: 'answer', input: { q0: { o0: 1, o1: 0 } } } }] } } });

  it.each<[string, DecisionClientOptions]>([
    ['a key that never comes', { apiKeys: { jev: never } }],
    ['a fetch that ignores its signal', { fetch: never }],
  ])('gives up on %s', async (_what, options) => {
    bedrockAnswers();
    const { client, onError } = setup(config, {}, options);
    expect((await client.decide({ state, questions: q })).answers.q?.backend).toBe('bedrock');
    expect(onError).toHaveBeenCalledExactlyOnceWith(new DecisionError('jev', 'timeout'), { backend: 'jev' });
  });

  it('sends nothing when the key comes too late', async () => {
    bedrockAnswers();
    let supply!: (key: string) => void;
    const { client, fetch } = setup(config, {}, { apiKeys: { jev: () => new Promise((resolve) => { supply = resolve; }) } });
    await client.decide({ state, questions: q });
    supply('late');
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(fetch).not.toHaveBeenCalled();
  });

  it('gives up on a fallback that ignores its signal', async () => {
    aws.bedrock.mockImplementation(never);
    const { client, onError } = setup(config, { answers: {} });
    await expect(client.decide({ state, questions: q })).rejects.toMatchObject({ code: 'unanswered', cause: { code: 'timeout' } });
    expect(onError).toHaveBeenCalledWith(new DecisionError('bedrock', 'timeout'), { backend: 'bedrock' });
  });

  it('rejects at once when the caller aborts, even if the backend then answers', async () => {
    const controller = new AbortController();
    let respond!: () => void;
    const { client, onError } = setup({ ...config, backend: { type: 'jev' } }, {}, {
      fetch: () => new Promise((resolve) => { respond = () => resolve(Response.json({ answers: { q: { type: 'noul', noul: 1 } } })); }),
    });
    const decision = client.decide({ state, questions: q }, { signal: controller.signal });
    await vi.waitFor(() => expect(respond).toBeDefined());
    controller.abort(new Error('gone'));
    await expect(decision).rejects.toThrow('gone');
    respond();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(aws.bedrock).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it('discards an answer that arrives as the caller aborts', async () => {
    const controller = new AbortController();
    const { client } = setup(config, {}, {
      fetch: async () => ({ ok: true, text: async () => { controller.abort(new Error('gone')); return '{"answers":{"q":{"type":"noul","noul":1}}}'; } }) as Response,
    });
    await expect(client.decide({ state, questions: q }, { signal: controller.signal })).rejects.toThrow('gone');
  });
});

describe('privacy of errors', () => {
  const SECRET = 'SENTINEL private message';
  const q = { q: { type: 'noul', instructions: 'Yes?' } } satisfies Record<string, DecisionQuestion>;
  const decider = (via: object) => ({ backend: { type: 'strands-decider', ...via } }) as DecisionConfig;
  const raw = (text: string) => new TextEncoder().encode(text);
  const leak = () => Object.assign(new Error(SECRET), { $metadata: { httpStatusCode: 403 }, $response: { body: SECRET } });
  /** Everything a logger could print: messages, stacks, causes and own fields. */
  const printed = (value: unknown): string => {
    if (!(value instanceof Error)) return JSON.stringify(value) ?? '';
    return [value.message, value.stack, JSON.stringify(value), value.cause === undefined ? '' : printed(value.cause)].join();
  };

  it.each<[string, DecisionConfig, DecisionClientOptions, () => void]>([
    ['a malformed body', jev, { fetch: async () => new Response(SECRET) }, () => {}],
    ['an error body', jev, { fetch: async () => new Response(SECRET, { status: 422 }) }, () => {}],
    ['a failed fetch', jev, { fetch: async () => { throw leak(); } }, () => {}],
    ['a failed key supplier', jev, { apiKeys: { jev: () => { throw leak(); } } }, () => {}],
    ['a malformed Lambda payload', decider({ functionName: 'f' }), {}, () => aws.lambda.mockResolvedValue({ Payload: raw(SECRET) })],
    ['a Lambda function error', decider({ functionName: 'f' }), {}, () => aws.lambda.mockResolvedValue({ FunctionError: SECRET, Payload: raw(SECRET) })],
    ['a malformed SageMaker body', decider({ endpointName: 'e' }), {}, () => aws.sagemaker.mockResolvedValue({ Body: raw(SECRET) })],
    ['an AWS SDK error', decider({ endpointName: 'e' }), {}, () => aws.sagemaker.mockRejectedValue(leak())],
  ])('%s is reported without its content', async (_what, config, options, arrange) => {
    arrange();
    aws.bedrock.mockRejectedValue(leak());
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const onError of [vi.fn(), undefined]) {
      const { client } = setup({ ...config, fallback: { modelId: 'small' } }, {}, { ...options, onError });
      const thrown = await client.decide({ state: SECRET, questions: q }).catch((error: unknown) => error);
      expect(thrown).toBeInstanceOf(DecisionError);
      expect(printed(thrown)).not.toContain('SENTINEL');
      const reported = onError === undefined ? log.mock.calls.flat() : onError.mock.calls.flat();
      expect(reported.length).toBeGreaterThan(0);
      expect(reported.map(printed).join()).not.toContain('SENTINEL');
    }
    log.mockRestore();
  });

  it('keeps the status of an AWS error', async () => {
    aws.sagemaker.mockRejectedValue(leak());
    const { client, onError } = setup(decider({ endpointName: 'e' }));
    await client.decide({ state, questions: q }).catch(() => {});
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ code: 'request_failed', status: 403 }), expect.anything());
  });
});
