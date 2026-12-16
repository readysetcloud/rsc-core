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
    onProposal: vi.fn<GuidedDecisions['onProposal']>(),
  };
  const hook = guidedPlanTurn({
    plans, planId: 'garden', readProgress, onError: (e) => void errors.push(e),
    ...(answers === undefined ? {} : { decisions }),
    ...options,
  });
  const run = async (input: Partial<TurnInput> = {}) => {
    const guidance = ((await hook(turn(input))) ?? null) as TurnGuidance | null;
    return { guidance, context: guidance?.context?.join('\n') ?? '', labels: guidance?.suggestions?.map((s) => s.label) ?? [] };
  };
  return { run, readProgress, decisions, errors };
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
    const { run, decisions } = setup(onGarden, { switch: sure('stay'), objective: sure('done') });
    const { guidance, context } = await run();
    expect(decisions.onProposal).toHaveBeenCalledWith({ planId: 'garden', objectiveId: 'sun', status: 'done' }, expect.objectContaining({ correlationId: 'c-1' }));
    expect(guidance?.suggestions?.map((s) => [s.action, s.value])).toEqual([[GUIDED_ACTIONS.confirm, 'sun'], [GUIDED_ACTIONS.decline, 'sun']]);
    expect(context).toContain('Ask them to confirm it');
    // Still the current step: only the host's record moves it on.
    expect(context).toContain('[sun] next:');
  });

  it('offers no confirm chip when the host could not keep the proposal', async () => {
    const { run, decisions, errors } = setup(onGarden, { switch: sure('stay'), objective: sure('done') });
    decisions.onProposal.mockRejectedValueOnce(new Error('table down'));
    expect((await run()).guidance?.suggestions).toEqual(sunChips);
    expect(errors).toEqual([new Error('table down')]);
  });

  it('proposes nothing on an unsure answer, and helps on "not sure"', async () => {
    const unsure = setup(onGarden, { switch: sure('stay'), objective: { choice: 'done', confidence: 0.3 } });
    expect((await unsure.run()).guidance?.suggestions).toEqual(sunChips);
    expect(unsure.decisions.onProposal).not.toHaveBeenCalled();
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
    const { run, decisions } = setup(onGarden, {});
    expect((await run({ reply: { label: 'x', value: 'nope', action: GUIDED_ACTIONS.choosePlan } })).guidance?.suggestions).toEqual(sunChips);
    await run({ reply: { label: 'Yes', value: 'sun', action: GUIDED_ACTIONS.confirm } });
    expect(decisions.decide).not.toHaveBeenCalled();
    expect(decisions.onPlan).not.toHaveBeenCalled();
    expect(decisions.onProposal).not.toHaveBeenCalled();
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
