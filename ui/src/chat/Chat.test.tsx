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

async function open() {
  render(<Chat sessionId="s-1" getConnectionUrl={async () => 'wss://example/ws'} />);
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

  it('keeps the chips but disables them while disconnected', async () => {
    const socket = await open();
    receive(socket, text('One'), suggest(chips), done);
    act(() => socket.close(1006));
    expect(chip('Full sun').disabled).toBe(true);
  });
});
