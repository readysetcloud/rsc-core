import { describe, it, expect, vi } from 'vitest';
import { toStreamEventBodies, streamTurn, type StrandsStreamEvent } from './stream.js';
import { handleUserMessage } from './agent.js';
import { definePlan, nextStep } from './agency/plan.js';
import type { QuickReply, ServerMessage } from './protocol.js';

// Helpers building the real agent-level envelopes agent.stream() yields.
const textEvent = (text: string): StrandsStreamEvent => ({
  type: 'modelStreamUpdateEvent',
  event: { type: 'modelContentBlockDeltaEvent', delta: { type: 'textDelta', text } },
});
const toolEvent = (name: string, toolUseId: string): StrandsStreamEvent => ({
  type: 'modelStreamUpdateEvent',
  event: {
    type: 'modelContentBlockStartEvent',
    start: { type: 'toolUseStart', name, toolUseId },
  },
});

describe('toStreamEventBodies', () => {
  it('maps a wrapped text delta to a data body', () => {
    expect(toStreamEventBodies(textEvent('hello'))).toEqual([{ data: 'hello' }]);
  });

  it('also handles an unwrapped model event defensively', () => {
    const ev: StrandsStreamEvent = {
      type: 'modelContentBlockDeltaEvent',
      delta: { type: 'textDelta', text: 'hi' },
    };
    expect(toStreamEventBodies(ev)).toEqual([{ data: 'hi' }]);
  });

  it('drops empty text deltas', () => {
    expect(toStreamEventBodies(textEvent(''))).toEqual([]);
  });

  it('maps a tool-use start to a current_tool_use body', () => {
    expect(toStreamEventBodies(toolEvent('search_memory', 'tu-1'))).toEqual([
      { current_tool_use: { name: 'search_memory', tool_use_id: 'tu-1' } },
    ]);
  });

  it('ignores unrelated events', () => {
    expect(toStreamEventBodies({ type: 'agentResultEvent' })).toEqual([]);
    expect(
      toStreamEventBodies({ type: 'modelStreamUpdateEvent', event: { type: 'modelMetadataEvent' } }),
    ).toEqual([]);
  });
});

describe('streamTurn', () => {
  async function* fakeStream(events: StrandsStreamEvent[]): AsyncGenerator<StrandsStreamEvent> {
    for (const e of events) yield e;
  }

  it('emits init, tokens, complete-event, and complete message in order and returns full text', async () => {
    const sent: ServerMessage[] = [];
    const send = vi.fn((m: ServerMessage) => {
      sent.push(m);
    });

    const events: StrandsStreamEvent[] = [
      textEvent('Hel'),
      toolEvent('search_memory', 'tu-9'),
      textEvent('lo'),
    ];

    const text = await streamTurn(fakeStream(events), { sessionId: 's-1', send });

    expect(text).toBe('Hello');
    expect(sent).toEqual([
      { type: 'stream_event', event: { init_event_loop: true } },
      { type: 'stream_event', event: { data: 'Hel' } },
      { type: 'stream_event', event: { current_tool_use: { name: 'search_memory', tool_use_id: 'tu-9' } } },
      { type: 'stream_event', event: { data: 'lo' } },
      { type: 'stream_event', event: { complete: true } },
      { type: 'complete', session_id: 's-1' },
    ]);
  });

  const chips: QuickReply[] = [{ label: 'Full sun', value: '8' }, { label: 'Not sure', action: 'not_sure' }];
  const collect = () => {
    const sent: ServerMessage[] = [];
    return { sent, send: (m: ServerMessage) => void sent.push(m) };
  };

  it('sends suggestions after the text and before complete, in a frame of their own', async () => {
    const { sent, send } = collect();
    const text = await streamTurn(fakeStream([textEvent('Sunny?')]), { sessionId: 's-1', send, suggestions: chips });
    expect(text).toBe('Sunny?');
    // Clients that predate suggestions read only `data` and `current_tool_use`, so this frame is a no-op to them.
    expect(sent).toEqual([
      { type: 'stream_event', event: { init_event_loop: true } },
      { type: 'stream_event', event: { data: 'Sunny?' } },
      { type: 'stream_event', event: { suggestions: chips } },
      { type: 'stream_event', event: { complete: true } },
      { type: 'complete', session_id: 's-1' },
    ]);
  });

  it('sends exactly the original frames when there are no suggestions', async () => {
    const without = collect();
    const empty = collect();
    await streamTurn(fakeStream([textEvent('Hi')]), { sessionId: 's-1', send: without.send });
    await streamTurn(fakeStream([textEvent('Hi')]), { sessionId: 's-1', send: empty.send, suggestions: [] });
    expect(empty.sent).toEqual(without.sent);
    expect(JSON.stringify(without.sent)).not.toContain('suggestions');
  });

  it('offers no suggestions when the stream fails', async () => {
    const { sent, send } = collect();
    async function* failing(): AsyncGenerator<StrandsStreamEvent> {
      yield textEvent('Hi');
      throw new Error('boom');
    }
    await expect(streamTurn(failing(), { sessionId: 's-1', send, suggestions: chips })).rejects.toThrow('boom');
    expect(JSON.stringify(sent)).not.toContain('suggestions');
  });

  it("passes a guided plan's quick replies through handleUserMessage", async () => {
    const plan = definePlan({
      id: 'p',
      milestones: [{ id: 'm', check: 'x', objectives: [{ id: 'o', prompt: 'Ask', quickReplies: chips }] }],
    });
    const { sent, send } = collect();
    const agent = { stream: () => fakeStream([textEvent('Sunny?')]) } as unknown as Parameters<typeof handleUserMessage>[0];
    await handleUserMessage(agent, { request: 'hi', sessionId: 's-1', send, suggestions: nextStep(plan, null)?.quickReplies });
    expect(sent).toContainEqual({ type: 'stream_event', event: { suggestions: chips } });
  });
});
