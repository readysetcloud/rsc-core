import { useCallback, useEffect, useRef, useState } from 'react';
import { WebSocketChatClient, type ChatConnectionTarget } from './WebSocketChatClient';
import type { ConnectionStatus, QuickReply, ServerMessage } from './protocol';

// useAgentChat owns the connection lifecycle (reconnect/backoff), the
// transport, and the streaming state. An app supplies `getConnectionUrl`
// (which calls the backend /agent/connect endpoint with its auth and attaches
// the bearer subprotocol) and a `sessionId`, and gets back everything needed to
// render a streaming chat.

export interface ChatMessage {
  id: string;
  /** Empty for an agent turn that only offered quick replies. */
  text: string;
  thinking?: string;
  sender: 'user' | 'agent';
  timestamp: Date;
  error?: boolean;
}

export interface UseAgentChatOptions {
  /** Current conversation id; sent with each message. */
  sessionId: string;
  /**
   * Verified user id; forwarded to the agent for memory scoping. The connection is authenticated as
   * one user, so changing this clears the conversation, drops any turn in progress, and reconnects
   * through `getConnectionUrl`, which must by then return the new user's credentials.
   */
  userId?: string;
  /**
   * Returns the wss:// URL (and optional bearer subprotocols) for a session —
   * the app calls its backend with auth here. See {@link ChatConnectionTarget}.
   */
  getConnectionUrl: (sessionId?: string) => Promise<ChatConnectionTarget>;
  /** Connect on mount (default true). */
  autoConnect?: boolean;
}

export interface UseAgentChat {
  messages: ChatMessage[];
  streamingText: string;
  thinkingText: string;
  currentTool: string | null;
  isLoading: boolean;
  connectionStatus: ConnectionStatus;
  /**
   * Quick replies to the latest agent message. Gone for good once the user sends anything, or the
   * session or user changes.
   */
  suggestions: QuickReply[];
  sendMessage: (text: string) => void;
  /**
   * Sends a tapped quick reply: its label as the message, with the whole reply attached. Pass an item
   * of the current `suggestions` itself; anything else, such as one kept from an earlier turn or a
   * copy, is ignored.
   */
  sendReply: (reply: QuickReply) => void;
}

/** Who a turn belongs to: its quick replies must never be sent as anyone else, or in another session. */
interface TurnOwner {
  sessionId: string;
  userId: string | undefined;
}

interface Offer {
  replies: QuickReply[];
  owner: TurnOwner;
}

const sameOwner = (a: TurnOwner, b: TurnOwner) => a.sessionId === b.sessionId && a.userId === b.userId;

const NO_SUGGESTIONS: QuickReply[] = [];

const RECONNECT_BASE_DELAY_MS = 1000;
const RECONNECT_MAX_DELAY_MS = 30000;

export function useAgentChat(options: UseAgentChatOptions): UseAgentChat {
  const { sessionId, userId, getConnectionUrl, autoConnect = true } = options;

  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [streamingText, setStreamingText] = useState('');
  const [thinkingText, setThinkingText] = useState('');
  const [currentTool, setCurrentTool] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [offer, setOfferState] = useState<Offer | null>(null);
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>('disconnected');

  // One user's conversation is never shown to another. Cleared while rendering rather than in an
  // effect, which would run only after the new user had been shown it.
  const [shownTo, setShownTo] = useState(userId);
  if (shownTo !== userId) {
    setShownTo(userId);
    setMessages([]);
    setStreamingText('');
    setThinkingText('');
    setCurrentTool(null);
  }

  // Refs so the connection effects don't re-run when session/user/url change,
  // and so streaming accumulation survives rapid re-renders.
  const clientRef = useRef<WebSocketChatClient | null>(null);
  const sessionIdRef = useRef(sessionId);
  const userIdRef = useRef(userId);
  const getUrlRef = useRef(getConnectionUrl);
  const streamingRef = useRef('');
  const thinkingRef = useRef('');
  // Held until the turn completes, so chips appear with the message they belong to.
  const suggestionsRef = useRef<QuickReply[]>(NO_SUGGESTIONS);
  // The same offer as the state, readable by a `sendReply` the app kept from an earlier render.
  const offerRef = useRef<Offer | null>(null);
  // Frames do not name their session, so remember whose turn is being streamed; null once disowned.
  const turnOwnerRef = useRef<TurnOwner | null>({ sessionId, userId });
  // The owner the last commit rendered for, to notice a change.
  const ownerRef = useRef<TurnOwner>({ sessionId, userId });
  // The user the open socket is authenticated as; null while there is none.
  const connectedAsRef = useRef<{ userId: string | undefined } | null>(null);
  const connectAttemptRef = useRef(0);
  const reconnectAttemptRef = useRef(0);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  sessionIdRef.current = sessionId;
  userIdRef.current = userId;
  getUrlRef.current = getConnectionUrl;

  if (clientRef.current === null) {
    clientRef.current = new WebSocketChatClient({
      getConnectionUrl: (sid) => getUrlRef.current(sid),
    });
  }

  const setOffer = useCallback((next: Offer | null) => {
    offerRef.current = next;
    setOfferState(next);
  }, []);

  const resetTurn = useCallback(() => {
    suggestionsRef.current = NO_SUGGESTIONS;
    streamingRef.current = '';
    thinkingRef.current = '';
    setStreamingText('');
    setThinkingText('');
    setCurrentTool(null);
    setIsLoading(false);
  }, []);

  const finishTurn = useCallback(() => {
    const text = streamingRef.current;
    const thinking = thinkingRef.current;
    const owner = turnOwnerRef.current;
    const isOurs =
      owner !== null && sameOwner(owner, { sessionId: sessionIdRef.current, userId: userIdRef.current });
    const replies = isOurs ? suggestionsRef.current : NO_SUGGESTIONS;
    // A turn with only quick replies still gets a message, so they have one of their own to sit under.
    if (text || thinking || replies.length > 0) {
      setMessages((prev) => [
        ...prev,
        {
          id: `${Date.now()}-agent`,
          text,
          ...(thinking ? { thinking } : {}),
          sender: 'agent',
          timestamp: new Date(),
        },
      ]);
    }
    setOffer(isOurs && replies.length > 0 ? { replies, owner } : null);
    resetTurn();
  }, [resetTurn, setOffer]);

  // Wire up message handlers once.
  useEffect(() => {
    const client = clientRef.current!;

    // Between a user change and the reconnect it causes, the socket still speaks for the old user.
    const isOldUser = () =>
      connectedAsRef.current !== null && connectedAsRef.current.userId !== userIdRef.current;

    const onStreamEvent = (msg: ServerMessage) => {
      const event = msg.event;
      if (!event || isOldUser()) return;

      // A tool starting moves any streamed text so far into the "thinking" pane.
      if (event.current_tool_use?.name) {
        setCurrentTool(event.current_tool_use.name);
        if (streamingRef.current) {
          thinkingRef.current += streamingRef.current;
          setThinkingText(thinkingRef.current);
          streamingRef.current = '';
          setStreamingText('');
        }
      }

      if (event.data) {
        streamingRef.current += event.data;
        setStreamingText(streamingRef.current);
      }

      if (event.suggestions) suggestionsRef.current = event.suggestions;
    };

    const onComplete = () => {
      if (!isOldUser()) finishTurn();
    };

    const onError = (msg: ServerMessage) => {
      if (isOldUser()) return;
      setMessages((prev) => [
        ...prev,
        {
          id: `${Date.now()}-error`,
          text: msg.message || msg.error || 'An error occurred',
          sender: 'agent',
          timestamp: new Date(),
          error: true,
        },
      ]);
      setOffer(null);
      resetTurn();
    };

    const onClose = () => {
      // Not while connecting: that is the old socket going away, and `connect` reports its own outcome.
      if (connectedAsRef.current === null) return;
      connectedAsRef.current = null;
      setConnectionStatus('disconnected');
    };

    client.on('stream_event', onStreamEvent);
    client.on('complete', onComplete);
    client.on('error', onError);
    client.on('close', onClose);

    return () => {
      client.off('stream_event', onStreamEvent);
      client.off('complete', onComplete);
      client.off('error', onError);
      client.off('close', onClose);
    };
  }, [finishTurn, resetTurn, setOffer]);

  const connect = useCallback(async () => {
    const client = clientRef.current!;
    const attempt = ++connectAttemptRef.current;
    const owner = { sessionId: sessionIdRef.current, userId: userIdRef.current };
    connectedAsRef.current = null;
    try {
      setConnectionStatus('connecting');
      client.close(); // preserve listeners across reconnects
      suggestionsRef.current = NO_SUGGESTIONS; // a turn cut off with the old socket will not complete
      turnOwnerRef.current = owner;
      await client.connect(owner.sessionId);
      if (attempt !== connectAttemptRef.current) return;
      connectedAsRef.current = { userId: owner.userId };
      setConnectionStatus('connected');
      reconnectAttemptRef.current = 0;
    } catch {
      // A superseded attempt leaves the status to the one that replaced it.
      if (attempt === connectAttemptRef.current) setConnectionStatus('disconnected');
    }
  }, []);

  const connectWithBackoff = useCallback(() => {
    if (reconnectTimerRef.current !== null) clearTimeout(reconnectTimerRef.current);
    const attempt = reconnectAttemptRef.current;
    const delay = Math.min(RECONNECT_BASE_DELAY_MS * 2 ** attempt, RECONNECT_MAX_DELAY_MS);
    reconnectAttemptRef.current = attempt + 1;
    reconnectTimerRef.current = setTimeout(() => {
      reconnectTimerRef.current = null;
      connect();
    }, delay);
  }, [connect]);

  // Connect on mount; full cleanup on unmount.
  useEffect(() => {
    if (autoConnect) connect();
    const client = clientRef.current!;
    return () => {
      if (reconnectTimerRef.current !== null) clearTimeout(reconnectTimerRef.current);
      client.destroy();
    };
  }, [autoConnect, connect]);

  // A new session or user ends any offer for good, and disowns the turn still streaming. A new user
  // also needs a new socket: the server takes identity from the connection, not from the messages.
  useEffect(() => {
    const previous = ownerRef.current;
    const owner = { sessionId, userId };
    if (sameOwner(previous, owner)) return;
    ownerRef.current = owner;
    turnOwnerRef.current = null;
    setOffer(null);
    if (previous.userId === userId) return;

    resetTurn();
    if (reconnectTimerRef.current !== null) {
      clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
    // Only if there was a connection to replace: with autoConnect off there may never have been one.
    if (connectAttemptRef.current > 0) connect();
  }, [sessionId, userId, connect, resetTurn, setOffer]);

  // Reconnect when the tab becomes visible or the network is restored.
  useEffect(() => {
    const handleVisibility = () => {
      if (document.visibilityState === 'visible' && !clientRef.current!.isConnected()) {
        connectWithBackoff();
      }
    };
    const handleOnline = () => {
      if (!clientRef.current!.isConnected()) connectWithBackoff();
    };
    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('online', handleOnline);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('online', handleOnline);
    };
  }, [connectWithBackoff]);

  const send = useCallback((text: string, reply?: QuickReply) => {
    const trimmed = text.trim();
    if (!trimmed || isLoading || connectionStatus !== 'connected') return;
    const owner = { sessionId: sessionIdRef.current, userId: userIdRef.current };
    // `connectionStatus` can be a render old; the socket must be open, and open as this user.
    if (connectedAsRef.current === null || connectedAsRef.current.userId !== owner.userId) return;

    setMessages((prev) => [
      ...prev,
      { id: `${Date.now()}-user`, text: trimmed, sender: 'user', timestamp: new Date() },
    ]);
    setIsLoading(true);
    suggestionsRef.current = NO_SUGGESTIONS;
    setOffer(null);
    turnOwnerRef.current = owner;
    streamingRef.current = '';
    thinkingRef.current = '';
    setStreamingText('');
    setThinkingText('');

    clientRef.current!.sendQuery(trimmed, owner.sessionId, owner.userId, reply);
  }, [isLoading, connectionStatus, setOffer]);

  // Takes only the text, so an event or index passed along by a caller is never sent as a reply.
  const sendMessage = useCallback((text: string) => send(text), [send]);
  const sendReply = useCallback((reply: QuickReply) => {
    const live = offerRef.current;
    const owner = { sessionId: sessionIdRef.current, userId: userIdRef.current };
    // By identity: an earlier offer can hold a chip that reads the same but answered something else.
    if (live === null || !sameOwner(live.owner, owner) || !live.replies.includes(reply)) return;
    send(reply.label, reply);
  }, [send]);

  // Also checked here, as the effect that ends an offer runs only after the new owner has rendered.
  const suggestions = offer !== null && sameOwner(offer.owner, { sessionId, userId }) ? offer.replies : NO_SUGGESTIONS;

  return {
    messages,
    streamingText,
    thinkingText,
    currentTool,
    isLoading,
    connectionStatus,
    suggestions,
    sendMessage,
    sendReply,
  };
}
