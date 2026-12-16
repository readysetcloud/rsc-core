import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Chat } from './Chat';
import type { QuickReply, ServerMessage } from './protocol';

class FakeWebSocket {
  static OPEN = 1;
  static latest: FakeWebSocket;
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  sent: string[] = [];
  constructor(public url: string) {
    FakeWebSocket.latest = this;
  }
  send(data: string) {
    this.sent.push(data);
  }
  close(code = 1000) {
    this.readyState = 3;
    this.onclose?.({ code });
  }
}

const chips: QuickReply[] = [{ label: 'Full sun', value: '8' }, { label: 'Not sure', action: 'not_sure' }];

beforeEach(() => {
  vi.stubGlobal('WebSocket', FakeWebSocket);
  Element.prototype.scrollIntoView = vi.fn(); // jsdom has none
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const getConnectionUrl = async () => 'wss://example/ws';
let rerender: (props: { sessionId: string; userId?: string }) => void;

async function open(userId?: string) {
  const view = render(<Chat sessionId="s-1" userId={userId} getConnectionUrl={getConnectionUrl} />);
  rerender = (props) => view.rerender(<Chat {...props} getConnectionUrl={getConnectionUrl} />);
  await act(async () => {}); // let getConnectionUrl resolve
  const socket = FakeWebSocket.latest;
  await act(async () => {
    socket.readyState = FakeWebSocket.OPEN;
    socket.onopen?.();
  });
  return socket;
}

const receive = (socket: FakeWebSocket, ...messages: ServerMessage[]) =>
  act(() => {
    for (const m of messages) socket.onmessage?.({ data: JSON.stringify(m) });
  });

const text = (data: string): ServerMessage => ({ type: 'stream_event', event: { data } });
const suggest = (suggestions: QuickReply[]): ServerMessage => ({ type: 'stream_event', event: { suggestions } });
const done: ServerMessage = { type: 'complete', session_id: 's-1' };
const group = () => screen.queryByRole('group', { name: 'Suggested replies' });
const chip = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement;
const type = (value: string) => {
  fireEvent.change(screen.getByRole('textbox'), { target: { value } });
  fireEvent.click(screen.getByRole('button', { name: 'Send' }));
};

describe('Chat composer', () => {
  it('renders Send as a full shared button, not just its color', async () => {
    await open();
    expect([...chip('Send').classList]).toEqual(expect.arrayContaining(['btn', 'btn-primary']));
    expect(chip('Send').type).toBe('button');
  });
});

describe('Chat quick replies', () => {
  it('shows chips as buttons once the turn completes', async () => {
    const socket = await open();
    receive(socket, text('How sunny is it?'), suggest(chips));
    expect(group()).toBeNull();

    receive(socket, done);
    const buttons = within(group()!).getAllByRole('button') as HTMLButtonElement[];
    expect(buttons.map((b) => b.textContent)).toEqual(['Full sun', 'Not sure']);
    // Real, enabled buttons: in the tab order, and they never submit a surrounding form.
    expect(buttons.every((b) => b.type === 'button' && b.tabIndex === 0 && !b.disabled)).toBe(true);
  });

  it('sends a tapped chip as the message with the reply attached, and clears the chips', async () => {
    const socket = await open();
    receive(socket, text('How sunny is it?'), suggest(chips), done);
    fireEvent.click(chip('Full sun'));

    expect(socket.sent.map((s) => JSON.parse(s))).toEqual([
      { request: 'Full sun', session_id: 's-1', reply: { label: 'Full sun', value: '8' } },
    ]);
    expect(group()).toBeNull();
    expect(screen.getByText('Full sun')).toBeDefined(); // now the user's own message
  });

  it('clears the chips when the user types instead, and sends no reply', async () => {
    const socket = await open();
    receive(socket, text('How sunny is it?'), suggest(chips), done);
    type('about six hours');

    expect(JSON.parse(socket.sent[0]!)).toEqual({ request: 'about six hours', session_id: 's-1' });
    expect(group()).toBeNull();
  });

  it('shows only the latest turn’s chips, and none when that turn has none', async () => {
    const socket = await open();
    receive(socket, text('One'), suggest(chips), done);
    type('next');
    receive(socket, text('Two'), suggest([{ label: 'Raised bed' }]), done);
    expect(screen.getAllByRole('group').map((g) => g.textContent)).toEqual(['Raised bed']);

    type('more');
    receive(socket, text('Three'), done);
    expect(group()).toBeNull();
  });

  it('drops a turn’s chips when it ends in an error', async () => {
    const socket = await open();
    receive(socket, text('One'), suggest(chips), { type: 'error', error: 'boom' });
    expect(group()).toBeNull();
    type('again');
    receive(socket, text('Two'), done);
    expect(group()).toBeNull();
  });

  it('shows the chips of a turn that had no text, without an empty bubble', async () => {
    const socket = await open();
    receive(socket, text('An earlier answer'), done);
    type('what can I do?');
    receive(socket, suggest(chips), done);

    expect(within(group()!).getAllByRole('button')).toHaveLength(2);
    // Under a message of their own, after the user's, not attached to the earlier answer.
    expect(screen.getByText('what can I do?').compareDocumentPosition(group()!)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(group()!.parentElement!.children).toHaveLength(1);

    fireEvent.click(chip('Full sun'));
    expect(JSON.parse(socket.sent[1]!)).toMatchObject({ request: 'Full sun', reply: chips[0] });
  });

  it('shows an unsolicited chip-only turn under its own message, not an older one', async () => {
    const socket = await open();
    receive(socket, text('An earlier answer'), done, suggest(chips), done);
    expect(group()!.parentElement!.textContent).toBe('Full sunNot sure');
  });

  it('never offers one session’s chips in another', async () => {
    const socket = await open();
    receive(socket, text('One'), suggest(chips), done);
    rerender({ sessionId: 's-2' });
    expect(group()).toBeNull();

    type('hello from two');
    expect(JSON.parse(socket.sent[0]!)).toEqual({ request: 'hello from two', session_id: 's-2' });
    receive(socket, text('Two'), suggest([{ label: 'Raised bed' }]), done);
    expect(group()!.textContent).toBe('Raised bed');
  });

  it('never offers one user’s chips to another', async () => {
    const socket = await open('ann');
    receive(socket, text('One'), suggest(chips), done);
    rerender({ sessionId: 's-1', userId: 'ben' });
    expect(group()).toBeNull();
  });

  it('clears the transcript and an unsent draft when the user changes', async () => {
    const socket = await open('ann');
    receive(socket, text('Hello Ann'), done);
    const box = () => screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(box(), { target: { value: 'my address is' } });

    rerender({ sessionId: 's-1', userId: 'ben' });
    expect(screen.queryByText('Hello Ann')).toBeNull();
    expect(box().value).toBe('');
  });

  it.each([
    ['before its chips arrive', [] as ServerMessage[], [suggest(chips), done]],
    ['after its chips arrive', [suggest(chips)], [done]],
  ])('drops the chips of a turn still running when the session changes %s', async (_when, before, after) => {
    const socket = await open();
    type('hello');
    receive(socket, text('One'), ...before);
    rerender({ sessionId: 's-2' });
    receive(socket, ...after);
    expect(group()).toBeNull();
  });

  it('ignores frames from a connection that has been replaced', async () => {
    const old = await open();
    receive(old, text('One'), done);
    act(() => old.close(1006));
    vi.useFakeTimers();
    try {
      window.dispatchEvent(new Event('online'));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000);
      });
    } finally {
      vi.useRealTimers();
    }
    expect(FakeWebSocket.latest).not.toBe(old);
    receive(old, suggest(chips), done);
    expect(group()).toBeNull();
  });

  it('keeps the chips but disables them while disconnected', async () => {
    const socket = await open();
    receive(socket, text('One'), suggest(chips), done);
    act(() => socket.close(1006));
    expect(chip('Full sun').disabled).toBe(true);
  });
});
