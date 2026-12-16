import { describe, it, expect, vi } from 'vitest';
import type { QuickReply } from '../protocol.js';
import type { TurnGuidance, TurnInput } from '../turn-types.js';
import { GUIDED_ACTIONS, guidedPlanTurn, type GuidedDecisions, type GuidedTurnOptions } from './guided-turn.js';
import { definePlan, emptyPlanProgress, reconcilePlan, type Plan, type PlanProgress } from './plan.js';
import type { DecisionAnswer } from './plan-intent.js';

const at = '2026-10-07T12:00:00Z';
const sunChips: QuickReply[] = [{ label: 'Full sun', value: '8' }, { label: 'Not sure', action: 'not_sure' }];
const garden = definePlan({
  id: 'garden',
  title: 'Plan my first garden',
  description: 'Starting a first garden',
  personas: [{ id: 'balcony', description: 'Grows in containers' }],
  milestones: [
    { id: 'spot', check: 'A spot is chosen', objectives: [{ id: 'sun', prompt: 'Ask how sunny it is.', quickReplies: sunChips }] },
    { id: 'bed', check: 'A bed is in the ground', dependsOn: ['spot'], objectives: [{ id: 'bed-type', prompt: 'Help them pick a bed.' }] },
  ],
});
const okra = definePlan({
  id: 'okra',
  title: 'Grow okra',
  description: 'Growing out okra seeds',
  milestones: [{ id: 'seeds', check: 'Seeds are sown', objectives: [{ id: 'sow', prompt: 'Help them sow.', quickReplies: [{ label: 'Sown' }] }] }],
});
const plans = [garden, okra];

const turn = (extra: Partial<TurnInput> = {}): TurnInput => ({
  sessionId: 's', request: 'hello', correlationId: 'c-1', signal: new AbortController().signal, ...extra,
});
const matched = emptyPlanProgress(garden, 'balcony');

function setup(options: Partial<GuidedTurnOptions> = {}, answers?: Record<string, DecisionAnswer>) {
  const errors: unknown[] = [];
  const readProgress = vi.fn(async (_plan: Plan, _turn: TurnInput): Promise<PlanProgress | null> => null);
  const decisions = {
    decide: vi.fn<GuidedDecisions['decide']>(async () => ({ answers: answers ?? {} })),
    onPlan: vi.fn<GuidedDecisions['onPlan']>(),
  };
  const onProposal = vi.fn<NonNullable<GuidedTurnOptions['onProposal']>>();
  const hook = guidedPlanTurn({
    plans, planId: 'garden', readProgress, onProposal, onError: (e) => void errors.push(e),
    ...(answers === undefined ? {} : { decisions }),
    ...options,
  });
  const run = async (input: Partial<TurnInput> = {}) => {
    const guidance = ((await hook(turn(input))) ?? null) as TurnGuidance | null;
    return { guidance, context: guidance?.context?.join('\n') ?? '', labels: guidance?.suggestions?.map((s) => s.label) ?? [] };
  };
  return { run, readProgress, decisions, onProposal, errors };
}

describe('guidedPlanTurn without a decision client', () => {
  it('steers to the next step of the plan the host names', async () => {
    const { run, readProgress } = setup();
    const { guidance, context } = await run();
    expect(context).toContain('Plan my first garden');
    expect(context).toContain('[sun] next: Ask how sunny it is.');
    expect(guidance?.suggestions).toEqual(sunChips);
    expect(readProgress).toHaveBeenCalledTimes(1);
    expect(readProgress.mock.calls[0]).toEqual([garden, expect.objectContaining({ correlationId: 'c-1' })]);
  });

  it('follows progress as the host reads it', async () => {
    const progress = reconcilePlan(garden, emptyPlanProgress(garden), [{ kind: 'milestone', id: 'spot', at, met: true }]);
    const { context } = await setup({ readProgress: async () => progress }).run();
    expect(context).toContain('[bed-type] next: Help them pick a bed.');
  });

  it('helps when the user taps "Not sure"', async () => {
    const { guidance, context } = await setup().run({ request: 'Not sure', reply: sunChips[1] });
    expect(context).toContain('not sure about [sun]');
    expect(guidance?.suggestions).toEqual(sunChips);
  });

  it('asks whether an unverified milestone is true once its objectives are settled', async () => {
    const progress = reconcilePlan(garden, emptyPlanProgress(garden), [{ kind: 'objective', id: 'sun', at, status: 'done' }]);
    const { context, labels } = await setup({ readProgress: async () => progress }).run();
    expect(context).toContain('Ask the user whether this is true yet: A spot is chosen');
    expect(labels).toEqual([]);
  });

  it('says so when the plan is complete, and stays out of the way when there is none', async () => {
    const done = reconcilePlan(okra, emptyPlanProgress(okra), [{ kind: 'milestone', id: 'seeds', at, met: true }]);
    expect((await setup({ planId: 'okra', readProgress: async () => done }).run()).context).toContain('completed every milestone');
    expect((await setup({ planId: null }).run()).guidance).toBeNull();
  });

  it('fails, so the turn degrades, when it cannot know where the user is', async () => {
    await expect(setup({ readProgress: async () => { throw new Error('down'); } }).run()).rejects.toThrow('down');
    await expect(setup({ planId: async () => 'retired' }).run()).rejects.toThrow('unknown plan "retired"');
  });
});

describe('guidedPlanTurn with a decision client', () => {
  const sure = (choice: string): DecisionAnswer => ({ choice, confidence: 0.9 });
  const onGarden = { readProgress: async () => matched };

  it('asks everything in one call, carrying the correlation id', async () => {
    const { run, decisions } = setup({}, {});
    await run({ request: 'six hours or so' });
    expect(decisions.decide).toHaveBeenCalledTimes(1);
    const [request, input] = decisions.decide.mock.calls[0]!;
    expect(Object.keys(request.questions).sort()).toEqual(['objective', 'persona.garden', 'switch']);
    expect(request.state).toEqual({ message: 'six hours or so', currentTask: 'Ask how sunny it is.' });
    expect(input.correlationId).toBe('c-1');
  });

  it('proposes a finished objective and offers to confirm it, recording nothing', async () => {
    const { run, onProposal } = setup(onGarden, { switch: sure('stay'), objective: sure('done') });
    const { guidance, context } = await run();
    expect(onProposal).toHaveBeenCalledWith({ planId: 'garden', objectiveId: 'sun', status: 'done' }, expect.objectContaining({ correlationId: 'c-1' }));
    expect(guidance?.suggestions?.map((s) => [s.action, s.value])).toEqual([[GUIDED_ACTIONS.confirm, 'sun'], [GUIDED_ACTIONS.decline, 'sun']]);
    expect(context).toContain('Ask them to confirm it');
    // Still the current step: only the host's record moves it on.
    expect(context).toContain('[sun] next:');
  });

  it('offers no confirm chip when the host could not keep the proposal', async () => {
    const { run, onProposal, errors } = setup(onGarden, { switch: sure('stay'), objective: sure('done') });
    onProposal.mockRejectedValueOnce(new Error('table down'));
    expect((await run()).guidance?.suggestions).toEqual(sunChips);
    expect(errors).toEqual([new Error('table down')]);
  });

  it('proposes nothing on an unsure answer, and helps on "not sure"', async () => {
    const unsure = setup(onGarden, { switch: sure('stay'), objective: { choice: 'done', confidence: 0.3 } });
    expect((await unsure.run()).guidance?.suggestions).toEqual(sunChips);
    expect(unsure.onProposal).not.toHaveBeenCalled();
    expect((await setup(onGarden, { switch: sure('stay'), objective: sure('not_sure') }).run()).context).toContain('not sure about [sun]');
  });

  it('starts the plan the user describes, reads that plan, and tells the host', async () => {
    const { run, decisions, readProgress } = setup({ planId: null }, { plan: sure('garden'), 'persona.garden': sure('balcony') });
    const { context } = await run();
    expect(decisions.onPlan).toHaveBeenCalledExactlyOnceWith({ planId: 'garden', personaId: 'balcony' }, expect.anything());
    expect(readProgress.mock.calls.map(([p]) => p.id)).toEqual(['garden']);
    expect(context).toContain('[sun] next:');
    expect(context).toContain('About the user: Grows in containers');
  });

  it('offers the plans when it is not clear which, and nothing when none fits', async () => {
    const { run, decisions } = setup({ planId: null }, { plan: { choice: 'okra', confidence: 0.2 } });
    expect((await run()).guidance?.suggestions).toEqual([
      { label: 'Plan my first garden', value: 'garden', action: 'choose_plan' },
      { label: 'Grow okra', value: 'okra', action: 'choose_plan' },
    ]);
    expect(decisions.onPlan).not.toHaveBeenCalled();
    expect((await setup({ planId: null }, { plan: sure('none') }).run()).guidance).toBeNull();
  });

  it('asks before switching plans, then switches on the tap without deciding again', async () => {
    const { run, decisions } = setup(onGarden, { switch: sure('okra') });
    const { guidance, labels, context } = await run();
    expect(labels).toEqual(['Switch to Grow okra', 'Stay on Plan my first garden']);
    expect(context).toContain('Ask them before changing anything');
    expect(decisions.onPlan).not.toHaveBeenCalled();

    const tapped = setup({}, {});
    const after = await tapped.run({ reply: guidance!.suggestions![0] });
    expect(tapped.decisions.decide).not.toHaveBeenCalled();
    expect(tapped.decisions.onPlan).toHaveBeenCalledExactlyOnceWith({ planId: 'okra', personaId: null }, expect.anything());
    expect(after.labels).toEqual(['Sown']);
  });

  it('carries on when unsure of a switch but the current plan is likeliest', async () => {
    const likely = (stay: number, other: number) => ({ switch: { choice: 'stay', confidence: 0.2, probabilities: { stay, okra: other } } });
    expect((await setup(onGarden, likely(0.6, 0.4)).run()).guidance?.suggestions).toEqual(sunChips);
    expect((await setup(onGarden, likely(0.4, 0.6)).run()).labels).toEqual(['Grow okra', 'Plan my first garden']);
  });

  it('ignores a made-up plan chip, and does not classify a confirm tap', async () => {
    const { run, decisions, onProposal } = setup(onGarden, {});
    expect((await run({ reply: { label: 'x', value: 'nope', action: GUIDED_ACTIONS.choosePlan } })).guidance?.suggestions).toEqual(sunChips);
    await run({ reply: { label: 'Yes', value: 'sun', action: GUIDED_ACTIONS.confirm } });
    expect(decisions.decide).not.toHaveBeenCalled();
    expect(decisions.onPlan).not.toHaveBeenCalled();
    expect(onProposal).not.toHaveBeenCalled();
  });

  it('learns the persona of a plan in progress once it is clear', async () => {
    const { run, decisions } = setup({}, { 'persona.garden': sure('balcony') });
    expect((await run()).context).toContain('Grows in containers');
    expect(decisions.onPlan).toHaveBeenCalledExactlyOnceWith({ planId: 'garden', personaId: 'balcony' }, expect.anything());
  });

  it('still steers when the decision call fails', async () => {
    const { run, decisions, errors } = setup(onGarden, {});
    decisions.decide.mockRejectedValueOnce(new Error('timeout'));
    expect((await run()).guidance?.suggestions).toEqual(sunChips);
    expect(errors).toEqual([new Error('timeout')]);
  });
});

describe('when a plan cannot be saved', () => {
  const sure = (choice: string): DecisionAnswer => ({ choice, confidence: 0.9 });

  it('does not start a plan the user described', async () => {
    const { run, decisions, errors } = setup({ planId: null }, { plan: sure('okra') });
    decisions.onPlan.mockRejectedValueOnce(new Error('table down'));
    const { guidance, context } = await run();
    expect(context).toContain('could not be started');
    expect(context).not.toContain('next:');
    expect(guidance?.suggestions).toEqual([{ label: 'Grow okra', value: 'okra', action: 'choose_plan' }]);
    expect(errors).toEqual([new Error('table down')]);
  });

  it('does not switch to a plan the user tapped', async () => {
    const { run, decisions } = setup({}, {});
    decisions.onPlan.mockRejectedValueOnce(new Error('table down'));
    const { guidance, context } = await run({ reply: { label: 'Switch', value: 'okra', action: GUIDED_ACTIONS.choosePlan } });
    expect(context).toContain('could not be started');
    expect(context).not.toContain('next:');
    expect(guidance?.suggestions).toEqual([{ label: 'Grow okra', value: 'okra', action: 'choose_plan' }]);
  });
});

describe('after the hook has timed out', () => {
  const sure = (choice: string): DecisionAnswer => ({ choice, confidence: 0.9 });

  it.each([
    ['a plan to start', { planId: null }, { plan: sure('okra') }],
    ['a finished objective', { readProgress: async () => matched }, { switch: sure('stay'), objective: sure('done') }],
  ])('a late decision saves nothing: %s', async (_what, options, answers) => {
    const { run, decisions, onProposal, errors } = setup(options, answers);
    const controller = new AbortController();
    let answer!: () => void;
    decisions.decide.mockImplementationOnce(() => new Promise((resolve) => { answer = () => resolve({ answers }); }));
    const late = run({ signal: controller.signal });
    await vi.waitFor(() => expect(decisions.decide).toHaveBeenCalled());
    controller.abort(new Error('too slow'));
    answer();
    await expect(late).rejects.toThrow('too slow');
    expect(decisions.onPlan).not.toHaveBeenCalled();
    expect(onProposal).not.toHaveBeenCalled();
    expect(errors).toEqual([]);
  });

  it('a late progress read or review saves nothing', async () => {
    const controller = new AbortController();
    const slow = <T,>(value: T) => async () => { controller.abort(new Error('too slow')); return value; };
    const tapped = setup({ readProgress: slow(null) }, {});
    await expect(tapped.run({ signal: controller.signal, reply: { label: 'x', value: 'okra', action: 'choose_plan' } })).rejects.toThrow('too slow');
    expect(tapped.decisions.onPlan).not.toHaveBeenCalled();

    const second = new AbortController();
    const late = setup({ reviewObjective: async () => { second.abort(new Error('too slow')); return { captured: { sun: '8' } }; } });
    await expect(late.run({ signal: second.signal })).rejects.toThrow('too slow');
    expect(late.onProposal).not.toHaveBeenCalled();
  });
});

describe('objectives with their own confirm chip', () => {
  const confirmChip: QuickReply = { label: 'I planted them', action: 'confirm' };
  const chips: QuickReply[] = [
    { label: 'Seedlings planted', action: 'propose', value: 'transplant' },
    { label: 'Still indoors', action: 'blocked' },
    { label: 'Not sure', action: 'not_sure' },
  ];
  const planting = definePlan({
    id: 'planting',
    milestones: [{
      id: 'in', check: 'Planted',
      objectives: [{ id: 'plant', prompt: 'Have you planted?', captures: ['method'], quickReplies: [...chips, confirmChip] }],
    }],
  });
  const base = { plans: [planting], planId: 'planting' };
  const saysDone = { objective: { choice: 'done', confidence: 0.99 } };
  // A host policy in the shape of a validated-capture contract: only an allowed value can be confirmed.
  const reviewObjective: GuidedTurnOptions['reviewObjective'] = ({ objective }, { reply }) => {
    const ready = reply?.action === 'propose';
    return {
      captured: ready ? { method: reply?.value } : undefined,
      quickReplies: objective.quickReplies?.filter((r) => (r.action === 'confirm') === ready),
    };
  };

  it('never offers it without a review, even when the decision client says done', async () => {
    expect((await setup(base).run()).guidance?.suggestions).toEqual(chips);
    const { run, onProposal } = setup(base, saysDone);
    expect((await run({ request: 'Still indoors', reply: chips[1] })).guidance?.suggestions).toEqual(chips);
    expect(onProposal).not.toHaveBeenCalled();
  });

  it.each([['with', saysDone], ['without', undefined]])('offers it once a valid answer is saved, %s a decision client', async (_how, answers) => {
    const { run, onProposal } = setup({ ...base, reviewObjective }, answers);
    const { guidance, context } = await run({ request: 'Seedlings planted', reply: chips[0] });
    expect(onProposal).toHaveBeenCalledExactlyOnceWith(
      { planId: 'planting', objectiveId: 'plant', status: 'done', captured: { method: 'transplant' } }, expect.anything());
    expect(guidance?.suggestions).toEqual([confirmChip]);
    expect(context).toContain('{"method":"transplant"}');
  });

  it('refuses a blocked answer whatever the decision client says', async () => {
    const { run, onProposal } = setup({ ...base, reviewObjective }, saysDone);
    expect((await run({ request: 'Still indoors', reply: chips[1] })).guidance?.suggestions).toEqual(chips);
    expect(onProposal).not.toHaveBeenCalled();
  });

  it('holds back a confirm chip the review returns without an accepted answer, or that could not be saved', async () => {
    const careless = setup({ ...base, reviewObjective: () => ({ quickReplies: [...chips, confirmChip], context: ['Ask for a date.'] }) });
    const { guidance, context } = await careless.run();
    expect(guidance?.suggestions).toEqual(chips);
    expect(context).toContain('Ask for a date.');

    const unsaved = setup({ ...base, reviewObjective });
    unsaved.onProposal.mockRejectedValueOnce(new Error('table down'));
    const after = await unsaved.run({ reply: chips[0] });
    expect(after.guidance?.suggestions).toEqual(chips);
    expect(after.context).not.toContain('ask them to confirm');
  });

  it('keeps steering, with no confirm chip, when the review fails', async () => {
    const { run, errors } = setup({ ...base, reviewObjective: () => { throw new Error('extractor down'); } });
    expect((await run()).guidance?.suggestions).toEqual(chips);
    expect(errors).toEqual([new Error('extractor down')]);
  });

  it('does not read a confirm tap as an answer to the next objective', async () => {
    const review = vi.fn(() => ({ captured: { method: 'transplant' } }));
    const { run, decisions, onProposal } = setup({ ...base, reviewObjective: review }, saysDone);
    expect((await run({ request: 'Use this spot', reply: { label: 'Use this spot', action: 'confirm' } })).guidance?.suggestions).toEqual(chips);
    expect(decisions.decide).not.toHaveBeenCalled();
    expect(review).toHaveBeenCalledWith(expect.objectContaining({ isAnswer: false }), expect.anything());
    expect(onProposal).not.toHaveBeenCalled();
  });

  it('insists on somewhere to save what the review accepts', () => {
    expect(() => guidedPlanTurn({ ...base, readProgress: async () => null, reviewObjective })).toThrow(/needs onProposal/);
  });
});
