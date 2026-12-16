import type { ClientMessage, QuickReply, ServerMessage, ServerMessageListener } from './protocol';

// Framework-agnostic WebSocket client for the AgentCore chat stream. The
// caller injects a `getConnectionUrl` function that returns the wss:// URL (and,
// for AgentCore Inbound Auth, the WebSocket subprotocols that carry the bearer
// token) — so the client imports no app-specific auth/api and stays reusable
// across apps.

/**
 * What `getConnectionUrl` resolves to. Return a bare string for a URL that is
 * self-authorizing (e.g. a legacy presigned URL), or `{ url, protocols }` to
 * also pass WebSocket subprotocols — how a browser carries an OAuth bearer token
 * to AgentCore, as `['base64UrlBearerAuthorization.<base64url(jwt)>',
 * 'base64UrlBearerAuthorization']`. The app builds these from its own auth, so
 * this package stays auth-agnostic.
 */
export type ChatConnectionTarget =
  | string
  | { url: string; protocols?: string | string[] };

export interface WebSocketChatClientOptions {
  /** Returns the wss:// URL (and optional subprotocols) for the given session. */
  getConnectionUrl: (sessionId?: string) => Promise<ChatConnectionTarget>;
}

type EventType = ServerMessage['type'] | 'open' | 'close';

export class WebSocketChatClient {
  private ws: WebSocket | null = null;
  private readonly getConnectionUrl: (sessionId?: string) => Promise<ChatConnectionTarget>;
  private readonly listeners = new Map<EventType, Set<ServerMessageListener>>();
  private connected = false;
  /** Bumped by every connect and close, so an attempt they overtook can tell. */
  private attempt = 0;

  constructor(options: WebSocketChatClientOptions) {
    this.getConnectionUrl = options.getConnectionUrl;
  }

  /** Opens a connection. Resolves once the socket is open; rejects if closed or superseded before then. */
  async connect(sessionId?: string): Promise<void> {
    const attempt = ++this.attempt;
    const target = await this.getConnectionUrl(sessionId);
    // The URL may carry credentials that have since been replaced: never open a socket with them.
    if (attempt !== this.attempt) throw new Error('Connection superseded');
    const { url, protocols } =
      typeof target === 'string' ? { url: target, protocols: undefined } : target;

    return new Promise((resolve, reject) => {
      // Pass subprotocols only when supplied — that's how the browser hands
      // AgentCore the OAuth bearer token (Sec-WebSocket-Protocol).
      const ws = protocols !== undefined ? new WebSocket(url, protocols) : new WebSocket(url);
      this.ws = ws;

      ws.onopen = () => {
        this.connected = true;
        this.emit('open', { type: 'complete' });
        resolve();
      };

      ws.onmessage = (event) => {
        // A closing socket can still deliver; only the current connection speaks for this client.
        if (this.ws !== ws) return;
        let data: ServerMessage;
        try {
          data = JSON.parse(event.data as string);
        } catch {
          return;
        }
        if (data.type) this.emit(data.type, data);
      };

      ws.onerror = () => {
        if (this.ws !== ws) {
          reject(new Error('Connection superseded'));
          return;
        }
        this.emit('error', { type: 'error', error: 'WebSocket connection error' });
        if (!this.connected) reject(new Error('WebSocket connection failed'));
      };

      ws.onclose = (event) => {
        // The close of a socket already replaced says nothing about the one that replaced it.
        if (this.ws !== null && this.ws !== ws) {
          reject(new Error('Connection superseded'));
          return;
        }
        this.connected = false;
        if (event.code === 4401 || event.code === 1008) {
          this.emit('error', {
            type: 'error',
            error: 'Authentication failed - invalid or expired token',
          });
          reject(new Error('Authentication failed'));
          return;
        }
        reject(new Error('WebSocket closed')); // no effect once open
        this.emit('close', { type: 'complete' });
      };
    });
  }

  /** Sends a user request for the given session; pass `reply` when it came from a tapped quick reply. */
  sendQuery(request: string, sessionId: string, userId?: string, reply?: QuickReply): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      this.emit('error', { type: 'error', error: 'WebSocket connection is not open' });
      return;
    }
    const message: ClientMessage = { request, session_id: sessionId, user_id: userId, reply };
    this.ws.send(JSON.stringify(message));
  }

  on(type: EventType, listener: ServerMessageListener): void {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(listener);
  }

  off(type: EventType, listener: ServerMessageListener): void {
    this.listeners.get(type)?.delete(listener);
  }

  private emit(type: EventType, message: ServerMessage): void {
    this.listeners.get(type)?.forEach((listener) => listener(message));
  }

  /** Closes the socket but keeps listeners (used for reconnects). */
  close(): void {
    this.attempt++;
    if (this.ws) {
      this.ws.close(1000, 'Client disconnect');
      this.ws = null;
    }
    this.connected = false;
  }

  /** Closes the socket and clears listeners (used on unmount/logout). */
  destroy(): void {
    this.close();
    this.listeners.clear();
  }

  isConnected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN && this.connected;
  }
}
