import { describe, it, expect, vi } from 'vitest';
import { z } from 'zod';
import { Agent, Model, tool } from '@strands-agents/sdk';
import type { BaseModelConfig, Message, ModelStreamEvent, StreamOptions } from '@strands-agents/sdk';
import { handleUserMessage, type HandleUserMessageOptions } from './agent.js';
import type { ServerMessage } from './protocol.js';
import type { TurnInput } from './turn-types.js';

// The hook against a real Strands Agent with a scripted model, so these see what
// the model is actually sent and what a session would actually save.

type Call = { system: string; tools: string[] };

class ScriptedModel extends Model<BaseModelConfig> {
  calls: Call[] = [];
  /** Tool names to call, one per model call, before answering. */
  script: string[] = [];
  fail = false;
  updateConfig() {}
  getConfig() {
    return { modelId: 'scripted' };
  }
  async *stream(_messages: Message[], options?: StreamOptions): AsyncIterable<ModelStreamEvent> {
    this.calls.push({
      system: typeof options?.systemPrompt === 'string' ? options.systemPrompt : JSON.stringify(options?.systemPrompt),
      tools: (options?.toolSpecs ?? []).map((t) => t.name),
    });
    if (this.fail) throw new Error('model down');
    const name = this.script.shift();
    const events: unknown[] = name
      ? [
          { type: 'modelMessageStartEvent', role: 'assistant' },
          { type: 'modelContentBlockStartEvent', start: { type: 'toolUseStart', name, toolUseId: 'tu-1' } },
          { type: 'modelContentBlockDeltaEvent', delta: { type: 'toolUseInputDelta', input: '{}' } },
          { type: 'modelContentBlockStopEvent' },
          { type: 'modelMessageStopEvent', stopReason: 'toolUse' },
        ]
      : [
          { type: 'modelMessageStartEvent', role: 'assistant' },
          { type: 'modelContentBlockStartEvent' },
          { type: 'modelContentBlockDeltaEvent', delta: { type: 'textDelta', text: 'Hi' } },
          { type: 'modelContentBlockStopEvent' },
          { type: 'modelMessageStopEvent', stopReason: 'endTurn' },
        ];
    yield* events as ModelStreamEvent[];
  }
}

const makeTool = (name: string, callback: (context?: { invocationState: Record<string, unknown> }) => string = () => name) =>
  tool({ name, description: name, inputSchema: z.object({}), callback: (_input, context) => callback(context) });

function setup(tools: ReturnType<typeof makeTool>[] = []) {
  const model = new ScriptedModel();
  const agent = new Agent({ model, systemPrompt: 'Base.', tools, printer: false });
  const sent: ServerMessage[] = [];
  const errors: unknown[] = [];
  const turn = (options: Partial<HandleUserMessageOptions> = {}) =>
    handleUserMessage(agent, {
      request: 'hello',
      sessionId: 's-1',
      send: (m) => void sent.push(m),
      onBeforeTurnError: (error) => void errors.push(error),
      ...options,
    });
  return { model, agent, sent, errors, turn };
}

const normalTurn: ServerMessage[] = [
  { type: 'stream_event', event: { init_event_loop: true } },
  { type: 'stream_event', event: { data: 'Hi' } },
  { type: 'stream_event', event: { complete: true } },
  { type: 'complete', session_id: 's-1' },
];
const chips = [{ label: 'Full sun', value: '8' }];

describe('beforeTurn', () => {
  it('changes nothing when no hook is registered', async () => {
    const { agent, model, sent, turn } = setup();
    const stream = vi.spyOn(agent, 'stream');
    expect(await turn()).toBe('Hi');
    expect(sent).toEqual(normalTurn);
    expect(model.calls).toEqual([{ system: 'Base.', tools: [] }]);
    expect(stream.mock.calls).toEqual([['hello']]);
  });

  it('is told about the turn, and runs before the model', async () => {
    const { model, turn } = setup();
    const seen: TurnInput[] = [];
    const reply = { label: 'Yes' };
    await turn({
      userId: 'u-1',
      reply,
      correlationId: 'c-1',
      beforeTurn: async (input) => {
        expect(model.calls).toHaveLength(0);
        seen.push(input);
      },
    });
    expect(seen).toEqual([
      { sessionId: 's-1', userId: 'u-1', request: 'hello', reply, correlationId: 'c-1', signal: expect.any(AbortSignal) },
    ]);
    expect(seen[0]!.signal.aborted).toBe(false);
  });

  it('adds context to every model call of the turn, and to nothing after it', async () => {
    const { agent, model, turn } = setup([makeTool('lookup')]);
    model.script = ['lookup'];
    let saved: unknown;
    await turn({
      beforeTurn: () => ({ context: ['Next: ask about sun.', 'Be brief.'] }),
      // What the session manager would store while the turn is running.
      send: (m) => {
        if (m.type === 'stream_event' && m.event.data) saved = agent.takeSnapshot({ preset: 'session' });
      },
    });
    const guided = 'Base.\n\nNext: ask about sun.\nBe brief.';
    expect(model.calls.map((c) => c.system)).toEqual([guided, guided]);
    expect(JSON.stringify(saved)).toContain('Base.');
    expect(JSON.stringify(saved)).not.toContain('ask about sun');

    await turn();
    expect(model.calls[2]!.system).toBe('Base.');
  });

  it('keeps a structured system prompt intact, with the context last', async () => {
    const model = new ScriptedModel();
    const agent = new Agent({ model, systemPrompt: [{ text: 'Cached.' }, { cachePoint: { cacheType: 'default' } }], printer: false });
    await handleUserMessage(agent, { request: 'hi', sessionId: 's', send: () => {}, beforeTurn: () => ({ context: ['Now.'] }) });
    const { system } = model.calls[0]!;
    expect(system.indexOf('Cached.')).toBeLessThan(system.indexOf('cachePoint'));
    expect(system.indexOf('cachePoint')).toBeLessThan(system.indexOf('Now.'));
  });

  it('emits suggestions before complete, over the ones passed directly', async () => {
    const { sent, turn } = setup();
    await turn({ suggestions: [{ label: 'Default' }], beforeTurn: () => ({ suggestions: chips }) });
    expect(sent).toEqual([...normalTurn.slice(0, 2), { type: 'stream_event', event: { suggestions: chips } }, ...normalTurn.slice(2)]);
    sent.length = 0;
    await turn({ suggestions: [{ label: 'Default' }], beforeTurn: () => null });
    expect(sent[2]).toEqual({ type: 'stream_event', event: { suggestions: [{ label: 'Default' }] } });
  });

  it('exposes tools for one turn, passes them the correlation id, and puts back what they replaced', async () => {
    const sessionTool = makeTool('lookup', () => 'session');
    const { agent, model, turn } = setup([sessionTool]);
    const ids: unknown[] = [];
    model.script = ['extra'];
    await turn({
      correlationId: 'c-9',
      beforeTurn: () => ({
        tools: [makeTool('extra', (context) => { ids.push(context?.invocationState.correlationId); return 'ok'; }), makeTool('lookup')],
      }),
    });
    expect(model.calls[0]!.tools).toEqual(['lookup', 'extra']);
    expect(ids).toEqual(['c-9']);
    expect(agent.toolRegistry.list()).toEqual([sessionTool]);
    await turn();
    expect(model.calls[model.calls.length - 1]!.tools).toEqual(['lookup']);
  });

  it('cleans up when the turn itself fails', async () => {
    const { agent, model, turn } = setup();
    model.fail = true;
    await expect(turn({ beforeTurn: () => ({ context: ['Stale.'], tools: [makeTool('extra')] }) })).rejects.toThrow('model down');
    model.fail = false;
    await turn();
    expect(model.calls[model.calls.length - 1]).toEqual({ system: 'Base.', tools: [] });
    expect(agent.toolRegistry.list()).toEqual([]);
  });
});

describe('a failing beforeTurn', () => {
  it('leaves the tools of a turn that is still running alone', async () => {
    const { agent, errors, turn } = setup();
    const first = makeTool('extra');
    let second: Promise<unknown> | undefined;
    let during: unknown;
    await turn({
      beforeTurn: () => ({ tools: [first] }),
      send: async (m) => {
        if (m.type !== 'stream_event' || !m.event.data) return;
        second = turn({ beforeTurn: () => ({ tools: [makeTool('extra')] }) });
        await second.catch(() => {});
        during = agent.toolRegistry.get('extra');
      },
    });
    await expect(second).rejects.toThrow();
    expect(during).toBe(first);
    expect(String(errors[0])).toMatch(/already running a turn/);
    expect(agent.toolRegistry.list()).toEqual([]);
  });

  it.each([
    ['throws', () => { throw new Error('boom'); }],
    ['rejects', async () => { throw new Error('boom'); }],
  ])('degrades to a normal turn when it %s', async (_how, beforeTurn) => {
    const { model, sent, errors, turn } = setup();
    expect(await turn({ beforeTurn })).toBe('Hi');
    expect(sent).toEqual(normalTurn);
    expect(model.calls).toEqual([{ system: 'Base.', tools: [] }]);
    expect(errors).toEqual([new Error('boom')]);
  });

  it('degrades when it hangs, aborting its signal', async () => {
    const { sent, errors, turn } = setup();
    let signal: AbortSignal | undefined;
    await turn({
      beforeTurnTimeoutMs: 10,
      beforeTurn: (input) => {
        signal = input.signal;
        return new Promise<never>(() => {});
      },
    });
    expect(sent).toEqual(normalTurn);
    expect(String(errors[0])).toMatch(/did not finish within 10ms/);
    expect(signal?.aborted).toBe(true);
  });

  it('applies none of it when part cannot be applied', async () => {
    const { agent, model, sent, errors, turn } = setup();
    await turn({ beforeTurn: () => ({ context: ['Guided.'], suggestions: chips, tools: [makeTool('fine'), { ...makeTool('x'), name: 'not valid!' } as never] }) });
    expect(errors).toHaveLength(1);
    expect(sent).toEqual(normalTurn);
    expect(model.calls).toEqual([{ system: 'Base.', tools: [] }]);
    expect(agent.toolRegistry.list()).toEqual([]);
  });
});
