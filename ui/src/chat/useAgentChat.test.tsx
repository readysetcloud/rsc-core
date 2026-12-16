import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useLayoutEffect } from 'react';
import { useAgentChat } from './useAgentChat';
import type { QuickReply, ServerMessage } from './protocol';

// Who may send what, as whom: the parts of the hook a custom UI can reach that
// rendering `Chat` does not exercise.

class FakeWebSocket {
  static OPEN = 1;
  static all: FakeWebSocket[] = [];
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  sent: string[] = [];
  constructor(public url: string) {
    FakeWebSocket.all.push(this);
  }
  send(data: string) {
    this.sent.push(data);
  }
  // Like a browser, reports the close later, not during the call.
  close() {
    this.readyState = 3;
    void Promise.resolve().then(() => this.onclose?.({ code: 1000 }));
  }
}

beforeEach(() => {
  FakeWebSocket.all = [];
  vi.stubGlobal('WebSocket', FakeWebSocket);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

type Props = { sessionId: string; userId?: string };
const flush = () => act(async () => {});
const latest = () => FakeWebSocket.all[FakeWebSocket.all.length - 1]!;
const openSocket = (socket: FakeWebSocket) =>
  act(async () => {
    socket.readyState = FakeWebSocket.OPEN;
    socket.onopen?.();
  });
const receive = (socket: FakeWebSocket, ...messages: ServerMessage[]) =>
  act(() => {
    for (const m of messages) socket.onmessage?.({ data: JSON.stringify(m) });
  });
const sentBy = (socket: FakeWebSocket) => socket.sent.map((s) => JSON.parse(s));

const yes: QuickReply = { label: 'Yes', action: 'confirm' };
const text = (data: string): ServerMessage => ({ type: 'stream_event', event: { data } });
const suggest = (suggestions: QuickReply[]): ServerMessage => ({ type: 'stream_event', event: { suggestions } });
const done: ServerMessage = { type: 'complete' };

async function setup(initialProps: Props) {
  // The URL names the user whose credentials it was made with.
  const hook = renderHook(
    ({ sessionId, userId }: Props) =>
      useAgentChat({ sessionId, userId, getConnectionUrl: async () => `wss://example/${userId}` }),
    { initialProps },
  );
  await flush();
  await openSocket(latest());
  return hook;
}

describe('useAgentChat reply ownership', () => {
  it('sends a live reply', async () => {
    const { result } = await setup({ sessionId: 'a' });
    receive(latest(), text('Done?'), suggest([yes]), done);
    act(() => result.current.sendReply(result.current.suggestions[0]!));
    expect(sentBy(latest())).toEqual([{ request: 'Yes', session_id: 'a', reply: yes }]);
  });

  it('ignores a retained reply or callback after the session changes', async () => {
    const { result, rerender } = await setup({ sessionId: 'a' });
    receive(latest(), text('Done?'), suggest([yes]), done);
    const { sendReply, suggestions } = result.current;

    rerender({ sessionId: 'b' });
    act(() => sendReply(suggestions[0]!));
    act(() => result.current.sendReply(suggestions[0]!));
    expect(latest().sent).toEqual([]);
  });

  it('ends the offer for good when the session changes and changes back', async () => {
    const { result, rerender } = await setup({ sessionId: 'a' });
    receive(latest(), text('Done?'), suggest([yes]), done);
    const [reply] = result.current.suggestions;

    rerender({ sessionId: 'b' });
    rerender({ sessionId: 'a' });
    expect(result.current.suggestions).toEqual([]);
    act(() => result.current.sendReply(reply!));
    expect(latest().sent).toEqual([]);
  });

  it('drops the chips of a running turn when the session changes and changes back', async () => {
    const { result, rerender } = await setup({ sessionId: 'a' });
    act(() => result.current.sendMessage('hi'));
    rerender({ sessionId: 'b' });
    rerender({ sessionId: 'a' });
    receive(latest(), suggest([yes]), done);
    expect(result.current.suggestions).toEqual([]);
    // Nor is an empty message left behind for chips that are not shown.
    expect(result.current.messages.map((m) => m.text)).toEqual(['hi']);
  });

  it('ignores a chip from an earlier turn, even when a live one reads the same', async () => {
    const { result } = await setup({ sessionId: 'a' });
    receive(latest(), text('Is the bed built?'), suggest([yes]), done);
    const [earlier] = result.current.suggestions;
    act(() => result.current.sendMessage('what next?'));
    receive(latest(), text('Is the soil in?'), suggest([yes]), done);

    act(() => result.current.sendReply(earlier!));
    expect(latest().sent).toHaveLength(1);
    act(() => result.current.sendReply(result.current.suggestions[0]!));
    expect(latest().sent).toHaveLength(2);
  });
});

describe('useAgentChat user changes', () => {
  it('reconnects as the new user before sending, and ignores the old connection', async () => {
    const { result, rerender } = await setup({ sessionId: 's', userId: 'ann' });
    const ann = latest();
    act(() => result.current.sendMessage('from ann'));
    receive(ann, text('Half an ans'));
    const annsSend = result.current.sendMessage;

    rerender({ sessionId: 's', userId: 'ben' });
    expect(result.current).toMatchObject({ connectionStatus: 'connecting', isLoading: false, streamingText: '', messages: [] });
    act(() => result.current.sendMessage('too early'));
    act(() => annsSend('too early'));
    receive(ann, text('wer for ann'), suggest([yes]), done);

    await flush();
    const ben = latest();
    expect(ben).not.toBe(ann);
    expect(ben.url).toBe('wss://example/ben');
    await openSocket(ben);
    expect(result.current.connectionStatus).toBe('connected');

    receive(ann, text('still ann'), suggest([yes]), done);
    expect(result.current.suggestions).toEqual([]);
    expect(result.current.messages).toEqual([]);

    act(() => result.current.sendMessage('from ben'));
    expect(sentBy(ann).map((m) => m.request)).toEqual(['from ann']);
    expect(sentBy(ben)).toEqual([{ request: 'from ben', session_id: 's', user_id: 'ben' }]);
    receive(ben, text('Hi Ben'), suggest([yes]), done);
    expect(result.current.suggestions).toEqual([yes]);
    expect(result.current.messages.map((m) => m.text)).toEqual(['from ben', 'Hi Ben']);
  });

  it('never puts the old conversation on screen for the new user, not even for one frame', async () => {
    const onScreen: { userId: string; shown: string }[] = [];
    const { result, rerender } = renderHook(
      ({ userId }: { userId: string }) => {
        const chat = useAgentChat({ sessionId: 's', userId, getConnectionUrl: async () => `wss://example/${userId}` });
        // Runs for every render that reaches the screen.
        useLayoutEffect(() => {
          onScreen.push({ userId, shown: chat.messages.map((m) => m.text).join() + chat.streamingText + chat.thinkingText });
        });
        return chat;
      },
      { initialProps: { userId: 'ann' } },
    );
    await flush();
    await openSocket(latest());
    act(() => result.current.sendMessage('private'));
    receive(latest(), text('secret'));
    expect(onScreen[onScreen.length - 1]).toEqual({ userId: 'ann', shown: 'privatesecret' });

    rerender({ userId: 'ben' });
    await flush();
    const forBen = onScreen.filter((r) => r.userId === 'ben');
    expect(forBen.length).toBeGreaterThan(0);
    expect(forBen.every((r) => r.shown === '')).toBe(true);
  });

  it('never opens a socket with credentials the new user has replaced', async () => {
    const urls: Record<string, (url: string) => void> = {};
    const { result, rerender } = renderHook(
      ({ userId }: { userId: string }) =>
        useAgentChat({
          sessionId: 's',
          userId,
          getConnectionUrl: () => new Promise<string>((resolve) => { urls[userId] = resolve; }),
        }),
      { initialProps: { userId: 'ann' } },
    );
    rerender({ userId: 'ben' });
    await act(async () => urls.ben!('wss://example/ben'));
    await openSocket(latest());
    await act(async () => urls.ann!('wss://example/ann')); // resolves last

    expect(FakeWebSocket.all.map((s) => s.url)).toEqual(['wss://example/ben']);
    expect(result.current.connectionStatus).toBe('connected');
  });

  it('abandons a socket still opening for the old user, without reporting an error', async () => {
    const { result, rerender } = renderHook(
      ({ userId }: { userId: string }) =>
        useAgentChat({ sessionId: 's', userId, getConnectionUrl: async () => `wss://example/${userId}` }),
      { initialProps: { userId: 'ann' } },
    );
    await flush();
    const ann = latest();
    rerender({ userId: 'ben' });
    act(() => ann.onerror?.()); // what a browser does when a connecting socket is closed
    await flush();
    await openSocket(latest());
    expect(latest().url).toBe('wss://example/ben');
    expect(result.current).toMatchObject({ connectionStatus: 'connected', messages: [] });
  });

  it('keeps the connection and transcript when only the session changes', async () => {
    const { result, rerender } = await setup({ sessionId: 'a', userId: 'ann' });
    receive(latest(), text('Hello Ann'), done);
    rerender({ sessionId: 'b', userId: 'ann' });
    await flush();
    expect(FakeWebSocket.all).toHaveLength(1);
    expect(result.current.messages.map((m) => m.text)).toEqual(['Hello Ann']);
    act(() => result.current.sendMessage('hi'));
    expect(sentBy(latest())).toEqual([{ request: 'hi', session_id: 'b', user_id: 'ann' }]);
  });

  it('does not connect on a user change when nothing ever connected', async () => {
    const { rerender } = renderHook(
      ({ userId }: { userId: string }) =>
        useAgentChat({ sessionId: 's', userId, autoConnect: false, getConnectionUrl: async () => 'wss://example' }),
      { initialProps: { userId: 'ann' } },
    );
    rerender({ userId: 'ben' });
    await flush();
    expect(FakeWebSocket.all).toHaveLength(0);
  });

  it('still reports a dropped connection', async () => {
    const { result } = await setup({ sessionId: 'a' });
    act(() => latest().onclose?.({ code: 1006 }));
    expect(result.current.connectionStatus).toBe('disconnected');
  });
});
