import { describe, it, expect } from 'vitest';
import { definePlan, emptyPlanProgress, reconcilePlan } from './plan.js';
import { classifyQuestions, personaQuestions, resolveIntent, resolvePersona } from './plan-intent.js';

const milestones = [{ id: 'm', check: 'It is done' }];
const first = definePlan({
  id: 'first-garden',
  title: 'Plan my first garden',
  description: 'Starting a garden for the first time',
  personas: [{ id: 'balcony', description: 'Grows in containers' }, { id: 'yard', description: 'Has a yard' }],
  milestones,
});
const okra = definePlan({ id: 'okra', description: 'Growing out okra seeds', milestones });
const quiet = definePlan({ id: 'quiet', milestones });
const plans = [first, okra, quiet];
const onFirst = emptyPlanProgress(first, 'yard');
const complete = reconcilePlan(first, onFirst, [{ kind: 'milestone', id: 'm', at: '2026-10-07T12:00:00Z', met: true }]);

describe('classifyQuestions', () => {
  it('asks which plan, and each candidate’s persona, when none is active', () => {
    const q = classifyQuestions(plans, null);
    expect(Object.keys(q)).toEqual(['plan', 'persona.first-garden']);
    // A plan with no description is not an option.
    expect(Object.keys(q.plan!.criteria)).toEqual(['first-garden', 'okra', 'none']);
    expect(q.plan!.criteria.okra).toBe('Growing out okra seeds');
    expect(Object.keys(q['persona.first-garden']!.criteria)).toEqual(['balcony', 'yard', 'none']);
    // Some backends reject unknown fields.
    for (const question of Object.values(q)) expect(Object.keys(question).sort()).toEqual(['criteria', 'instructions', 'type']);
  });

  it('only checks for drift when a plan is active', () => {
    const q = classifyQuestions(plans, onFirst);
    expect(Object.keys(q)).toEqual(['switch']);
    expect(Object.keys(q.switch!.criteria)).toEqual(['stay', 'okra']);
    // The active plan needs no description of its own.
    expect(Object.keys(classifyQuestions(plans, emptyPlanProgress(quiet)).switch!.criteria)).toEqual(['stay', 'first-garden', 'okra']);
  });

  it('asks again once the plan is complete or no longer exists', () => {
    expect(classifyQuestions(plans, complete)).toHaveProperty('plan');
    expect(classifyQuestions(plans, emptyPlanProgress({ id: 'retired' }))).toHaveProperty('plan');
  });

  it('asks nothing when there is nothing to decide', () => {
    expect(classifyQuestions([quiet], null)).toEqual({});
    expect(classifyQuestions([first], onFirst)).toEqual({});
  });
});

describe('plans sharing an id', () => {
  it('are rejected when classifying and when resolving', () => {
    const clash = [first, definePlan({ id: 'first-garden', description: 'Something else', milestones })];
    expect(() => classifyQuestions(clash, null)).toThrow(/share the id "first-garden"/);
    expect(() => resolveIntent({}, { plans: clash, progress: null })).toThrow(/share the id "first-garden"/);
  });
});

describe('persona after a switch', () => {
  it('is asked of the new plan alone, once the switch is confirmed', () => {
    const progress = emptyPlanProgress(okra);
    expect(Object.keys(classifyQuestions(plans, progress))).toEqual(['switch']);
    expect(resolveIntent({ switch: { choice: 'first-garden', confidence: 0.9 } }, { plans, progress })).toEqual({
      type: 'plan', planId: 'first-garden', personaId: null, switched: true,
    });

    const questions = personaQuestions(first);
    expect(Object.keys(questions)).toEqual(['persona.first-garden']);
    expect(questions).toEqual({ 'persona.first-garden': classifyQuestions(plans, null)['persona.first-garden'] });
    const personaId = resolvePersona(first, { 'persona.first-garden': { choice: 'balcony', confidence: 0.9 } });
    // Kept on later turns.
    expect(resolveIntent({ switch: { choice: 'stay', confidence: 0.9 } }, { plans, progress: emptyPlanProgress(first, personaId) }))
      .toMatchObject({ planId: 'first-garden', personaId: 'balcony' });
  });

  it('is null when unsure, and not asked of a plan without personas', () => {
    const unsure = { 'persona.first-garden': { choice: 'balcony', confidence: 0.4 } };
    expect(resolvePersona(first, unsure)).toBeNull();
    expect(resolvePersona(first, unsure, 0.3)).toBe('balcony');
    expect(resolvePersona(first, {})).toBeNull();
    expect(personaQuestions(okra)).toEqual({});
  });
});

describe('resolveIntent', () => {
  const fresh = { plans, progress: null };
  const active = { plans, progress: onFirst };

  it('maps answers to a plan and persona', () => {
    const answers = {
      plan: { type: 'choice', choice: 'first-garden', confidence: 0.9 },
      'persona.first-garden': { type: 'choice', choice: 'balcony', confidence: 0.8 },
      'not-ours': { type: 'noul', noul: 0.4 },
    };
    expect(resolveIntent(answers, fresh)).toEqual({ type: 'plan', planId: 'first-garden', personaId: 'balcony', switched: false });
  });

  it('leaves an unsure, absent or "none" persona null without holding up the plan', () => {
    const plan = { choice: 'first-garden', confidence: 0.9 };
    for (const persona of [{ choice: 'balcony', confidence: 0.1 }, { choice: 'none', confidence: 0.9 }, undefined])
      expect(resolveIntent({ plan, 'persona.first-garden': persona }, fresh)).toMatchObject({ type: 'plan', personaId: null });
  });

  it('asks on low confidence, most likely plan first, at the host’s threshold', () => {
    const answers = { plan: { choice: 'okra', confidence: 0.4, probabilities: { 'first-garden': 0.3, okra: 0.5, none: 0.2 } } };
    expect(resolveIntent(answers, fresh)).toEqual({
      type: 'ask',
      candidates: [
        { planId: 'okra', label: 'okra', probability: 0.5 },
        { planId: 'first-garden', label: 'Plan my first garden', probability: 0.3 },
      ],
    });
    expect(resolveIntent(answers, { ...fresh, minConfidence: 0.4 })).toMatchObject({ type: 'plan', planId: 'okra' });
  });

  it('asks when the answer is missing, has no confidence, or names no option', () => {
    for (const plan of [undefined, { choice: 'okra' }, { choice: 'quiet', confidence: 1 }])
      expect(resolveIntent({ plan }, fresh)).toMatchObject({ type: 'ask', candidates: [{ planId: 'first-garden' }, { planId: 'okra' }] });
  });

  it('is none when confidently no plan fits, or there were none to choose', () => {
    expect(resolveIntent({ plan: { choice: 'none', confidence: 0.9 } }, fresh)).toEqual({ type: 'none' });
    expect(resolveIntent({}, { plans: [quiet], progress: null })).toEqual({ type: 'none' });
  });

  it('keeps the active plan and its persona on "stay", or when no drift answer came back', () => {
    const stay = { type: 'plan', planId: 'first-garden', personaId: 'yard', switched: false };
    expect(resolveIntent({ switch: { choice: 'stay', confidence: 0.9 } }, active)).toEqual(stay);
    expect(resolveIntent({}, active)).toEqual(stay);
  });

  it('reports a switch, and asks (with the active plan offered) when unsure of one', () => {
    expect(resolveIntent({ switch: { choice: 'okra', confidence: 0.9 } }, active)).toEqual({
      type: 'plan', planId: 'okra', personaId: null, switched: true,
    });
    expect(resolveIntent({ switch: { choice: 'okra', confidence: 0.2, probabilities: { stay: 0.45, okra: 0.55 } } }, active)).toMatchObject({
      type: 'ask', candidates: [{ planId: 'okra' }, { planId: 'first-garden', probability: 0.45 }],
    });
  });
});
