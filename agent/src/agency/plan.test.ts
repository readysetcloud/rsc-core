import { describe, it, expect } from 'vitest';
import { definePlan, emptyPlanProgress, nextStep, planLines, reconcilePlan, type PlanInput, type PlanObservation, type PlanProgress } from './plan.js';

const t = (n: number) => new Date(Date.UTC(2026, 9, 7, 12, n)).toISOString();
const objective = (id: string, extra = {}) => ({ id, prompt: `Ask about ${id}`, ...extra });

// No description or personas: a plan without the intent fields is complete.
const plan = definePlan({
  id: 'first-garden',
  milestones: [
    {
      id: 'spot',
      title: 'Spot chosen',
      check: 'A spot is chosen',
      objectives: [
        objective('sun', { captures: ['sunlight'], quickReplies: [{ label: 'Full sun', value: 'full' }, { label: 'Not sure', action: 'not_sure' }] }),
        objective('water'),
      ],
    },
    { id: 'bed', check: 'A bed is in the ground', dependsOn: ['spot'], derivedFrom: 'beds', objectives: [objective('bed-type')] },
    { id: 'tools', check: 'The user has tools', objectives: [objective('trowel')] },
  ],
});
const empty = emptyPlanProgress(plan);
const met = (id: string, n: number, value = true): PlanObservation => ({ kind: 'milestone', id, at: t(n), met: value });
const obj = (id: string, n: number, status: 'open' | 'done' | 'skipped' | 'n/a', captured?: Record<string, unknown>): PlanObservation => ({
  kind: 'objective', id, at: t(n), status, ...(captured ? { captured } : {}),
});
const where = (progress: PlanProgress | null) => {
  const step = nextStep(plan, progress);
  return step && [step.milestone.id, step.objective?.id ?? null];
};

describe('definePlan', () => {
  it('fills in defaults', () => {
    expect(plan.milestones[0]).toMatchObject({ dependsOn: [] });
    expect(plan.milestones[0]?.objectives[1]).toMatchObject({ captures: [], quickReplies: [] });
  });

  it.each<[string, PlanInput, RegExp]>([
    ['no milestones', { id: 'p', milestones: [] }, /milestones/],
    ['duplicate milestones', { id: 'p', milestones: [{ id: 'a', check: 'x' }, { id: 'a', check: 'y' }] }, /duplicate milestone id/],
    [
      'an objective id reused in another milestone',
      { id: 'p', milestones: [{ id: 'a', check: 'x', objectives: [objective('o')] }, { id: 'b', check: 'y', objectives: [objective('o')] }] },
      /duplicate objective id/,
    ],
    ['duplicate personas', { id: 'p', personas: [{ id: 'n', description: 'x' }, { id: 'n', description: 'y' }], milestones: [{ id: 'a', check: 'x' }] }, /duplicate persona id/],
    ['unknown dependencies', { id: 'p', milestones: [{ id: 'a', check: 'x', dependsOn: ['zzz'] }] }, /unknown milestone/],
    ['cycles', { id: 'p', milestones: [{ id: 'a', check: 'x', dependsOn: ['b'] }, { id: 'b', check: 'y', dependsOn: ['a'] }] }, /cycle: a, b/],
    ['reserved ids', { id: 'none', milestones: [{ id: 'a', check: 'x' }] }, /reserved/],
    ['misspelled fields', { id: 'p', milestones: [{ id: 'a', check: 'x', dependson: ['b'] }] } as unknown as PlanInput, /dependson/],
  ])('rejects %s', (_name, bad, message) => {
    expect(() => definePlan(bad)).toThrow(message);
  });
});

describe('nextStep', () => {
  it('starts at the first milestone and objective, with its quick replies', () => {
    const step = nextStep(plan, null);
    expect(step).toEqual(nextStep(plan, empty));
    expect(step?.objective?.id).toBe('sun');
    expect(step?.quickReplies).toEqual([{ label: 'Full sun', value: 'full' }, { label: 'Not sure', action: 'not_sure' }]);
  });

  it('follows order within dependencies, and is null once every milestone is met', () => {
    let p = reconcilePlan(plan, empty, [met('spot', 1)]);
    expect(where(p)).toEqual(['bed', 'bed-type']);
    p = reconcilePlan(plan, p, [met('bed', 2)]);
    expect(where(p)).toEqual(['tools', 'trowel']);
    p = reconcilePlan(plan, p, [met('tools', 3)]);
    expect(where(p)).toBeNull();
  });

  it('holds back a milestone listed before the one it depends on', () => {
    const reversed = definePlan({ id: 'p', milestones: [{ id: 'late', check: 'x', dependsOn: ['early'] }, { id: 'early', check: 'y' }] });
    expect(nextStep(reversed, null)?.milestone.id).toBe('early');
  });

  it('passes over done, skipped and n/a objectives, and returns to a reopened one', () => {
    expect(where(reconcilePlan(plan, empty, [obj('sun', 1, 'done')]))).toEqual(['spot', 'water']);
    expect(where(reconcilePlan(plan, empty, [obj('sun', 1, 'n/a')]))).toEqual(['spot', 'water']);
    const skipped = reconcilePlan(plan, empty, [obj('sun', 1, 'skipped')]);
    expect(where(skipped)).toEqual(['spot', 'water']);
    expect(where(reconcilePlan(plan, skipped, [obj('sun', 2, 'open')]))).toEqual(['spot', 'sun']);
  });

  it('does not treat settled objectives as a met milestone', () => {
    const p = reconcilePlan(plan, empty, [obj('sun', 1, 'done'), obj('water', 1, 'skipped')]);
    expect(where(p)).toEqual(['spot', null]);
    expect(nextStep(plan, p)?.quickReplies).toEqual([]);
  });

  it('refuses progress from another plan', () => {
    const other = emptyPlanProgress({ id: 'other' });
    expect(() => nextStep(plan, other)).toThrow(/"other"/);
    expect(() => reconcilePlan(plan, other, [])).toThrow(/"other"/);
  });
});

describe('reconcilePlan', () => {
  it('meets a milestone by observation alone, with its objectives still open', () => {
    const p = reconcilePlan(plan, empty, [met('spot', 1), met('bed', 1)]);
    expect(p.objectives).toEqual({});
    expect(where(p)).toEqual(['tools', 'trowel']);
    expect(empty.milestones).toEqual({});
  });

  it('returns the same progress when observations are replayed', () => {
    const batch = [obj('sun', 1, 'skipped'), obj('sun', 2, 'done', { sunlight: 'full' }), met('spot', 2), met('spot', 2, false)];
    const once = reconcilePlan(plan, empty, batch);
    expect(reconcilePlan(plan, once, batch)).toBe(once);
    expect(reconcilePlan(plan, once, [])).toBe(once);
  });

  it('reaches the same progress whatever order a batch lists its observations in', () => {
    const batch = [obj('sun', 1, 'open', { sunlight: 'part' }), obj('sun', 2, 'skipped'), obj('sun', 3, 'done', { sunlight: 'full' })];
    expect(reconcilePlan(plan, empty, [...batch].reverse())).toEqual(reconcilePlan(plan, empty, batch));
  });

  it('rejects a stale observation, but only for the thing it is about', () => {
    const p = reconcilePlan(plan, empty, [met('spot', 5), obj('sun', 5, 'done')]);
    expect(reconcilePlan(plan, p, [met('spot', 4, false), obj('sun', 4, 'open')])).toBe(p);
    expect(reconcilePlan(plan, p, [obj('water', 4, 'done')]).objectives.water?.status).toBe('done');
  });

  it('remembers a repeated observation, so an older contradiction stays stale', () => {
    let p = reconcilePlan(plan, empty, [met('spot', 1)]);
    p = reconcilePlan(plan, p, [met('spot', 5)]);
    expect(p.milestones.spot).toEqual({ met: true, since: t(1), observedAt: t(5) });
    expect(reconcilePlan(plan, p, [met('spot', 3, false)])).toBe(p);
  });

  it('un-meets a milestone when a newer read says so', () => {
    const p = reconcilePlan(plan, reconcilePlan(plan, empty, [met('spot', 1)]), [met('spot', 2, false)]);
    expect(where(p)).toEqual(['spot', 'sun']);
  });

  it('keeps declared captures across updates and drops undeclared ones', () => {
    let p = reconcilePlan(plan, empty, [obj('sun', 1, 'open', { sunlight: 'full', email: 'x' })]);
    p = reconcilePlan(plan, p, [obj('sun', 2, 'done')]);
    expect(p.objectives.sun).toMatchObject({ status: 'done', captured: { sunlight: 'full' } });
    expect(p.objectives.sun?.captured).not.toHaveProperty('email');
  });

  it('drops a captured value once a revised plan no longer declares it', () => {
    const revision = (captures: string[]) =>
      definePlan({ id: 'p', milestones: [{ id: 'a', check: 'x', objectives: [objective('who', { captures })] }] });
    const before = revision(['name', 'phone']);
    const after = revision(['name']);
    const old = reconcilePlan(before, emptyPlanProgress(before), [obj('who', 1, 'done', { name: 'Sam', phone: '555' })]);
    // Out of the prompt at once, even before anything is reconciled.
    expect(planLines(after, old)).toContain('  [who] done (name="Sam")');
    // And out of the stored progress at the next reconcile, whatever that observes.
    const pruned = reconcilePlan(after, old, []);
    expect(pruned.objectives.who).toEqual({ status: 'done', captured: { name: 'Sam' }, since: t(1), observedAt: t(1) });
    expect(reconcilePlan(after, pruned, [])).toBe(pruned);
  });

  it('ignores ids the plan does not have and rejects an invalid time', () => {
    expect(reconcilePlan(plan, empty, [met('gone', 1), obj('constructor', 1, 'done')])).toBe(empty);
    expect(() => reconcilePlan(plan, empty, [{ kind: 'milestone', id: 'spot', at: 'soon', met: true }])).toThrow(/invalid time/);
  });

  it('is not confused by ids that name object internals', () => {
    const odd = definePlan({ id: 'p', milestones: [{ id: 'constructor', check: 'x', objectives: [objective('valueOf')] }] });
    expect(nextStep(odd, emptyPlanProgress(odd))?.objective?.id).toBe('valueOf');
    const p = reconcilePlan(odd, emptyPlanProgress(odd), [obj('valueOf', 1, 'done')]);
    expect(Object.entries(p.objectives)).toEqual([['valueOf', { status: 'done', captured: {}, since: t(1), observedAt: t(1) }]]);
  });
});

describe('planLines', () => {
  it('renders where each milestone stands, what is known, and the next objective', () => {
    const p = reconcilePlan(plan, empty, [obj('sun', 1, 'done', { sunlight: 'full\nsun' })]);
    expect(planLines(plan, p)).toEqual([
      '[spot] Spot chosen: A spot is chosen (current)',
      '  [sun] done (sunlight="full\\nsun")',
      '  [water] next: Ask about water',
      '[bed] A bed is in the ground (waiting on spot)',
      '[tools] The user has tools (not met)',
    ]);
    expect(planLines(plan, reconcilePlan(plan, empty, [met('spot', 1)]))[0]).toBe(`[spot] Spot chosen: A spot is chosen (met since ${t(1)})`);
  });
});
