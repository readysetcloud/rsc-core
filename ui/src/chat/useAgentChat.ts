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
  /** Verified user id; forwarded to the agent for memory scoping. */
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
   * Quick replies to the latest agent message. Empty while a turn runs, once the user sends anything,
   * and whenever the current session or user is not the one they were offered to.
   */
  suggestions: QuickReply[];
  sendMessage: (text: string) => void;
  /** Sends a tapped quick reply: its label as the message, with the whole reply attached. */
  sendReply: (reply: QuickReply) => void;
}

/** Who a turn belongs to: its quick replies must never be sent as anyone else, or in another session. */
interface TurnOwner {
  sessionId: string;
  userId: string | undefined;
}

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
  const [offer, setOffer] = useState<{ replies: QuickReply[]; owner: TurnOwner } | null>(null);
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>('disconnected');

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
  // Frames do not name their session, so remember whose turn is being streamed.
  const turnOwnerRef = useRef<TurnOwner>({ sessionId, userId });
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

  const finishTurn = useCallback(() => {
    const text = streamingRef.current;
    const thinking = thinkingRef.current;
    const replies = suggestionsRef.current;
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
    setOffer(replies.length > 0 ? { replies, owner: turnOwnerRef.current } : null);
    suggestionsRef.current = NO_SUGGESTIONS;
    streamingRef.current = '';
    thinkingRef.current = '';
    setStreamingText('');
    setThinkingText('');
    setCurrentTool(null);
    setIsLoading(false);
  }, []);

  // Wire up message handlers once.
  useEffect(() => {
    const client = clientRef.current!;

    const onStreamEvent = (msg: ServerMessage) => {
      const event = msg.event;
      if (!event) return;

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

    const onComplete = () => finishTurn();

    const onError = (msg: ServerMessage) => {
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
      suggestionsRef.current = NO_SUGGESTIONS;
      setOffer(null);
      streamingRef.current = '';
      thinkingRef.current = '';
      setStreamingText('');
      setThinkingText('');
      setCurrentTool(null);
      setIsLoading(false);
    };

    const onClose = () => setConnectionStatus('disconnected');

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
  }, [finishTurn]);

  const connect = useCallback(async () => {
    const client = clientRef.current!;
    try {
      setConnectionStatus('connecting');
      client.close(); // preserve listeners across reconnects
      suggestionsRef.current = NO_SUGGESTIONS; // a turn cut off with the old socket will not complete
      turnOwnerRef.current = { sessionId: sessionIdRef.current, userId: userIdRef.current };
      await client.connect(sessionIdRef.current);
      setConnectionStatus('connected');
      reconnectAttemptRef.current = 0;
    } catch {
      setConnectionStatus('disconnected');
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

    setMessages((prev) => [
      ...prev,
      { id: `${Date.now()}-user`, text: trimmed, sender: 'user', timestamp: new Date() },
    ]);
    setIsLoading(true);
    suggestionsRef.current = NO_SUGGESTIONS;
    setOffer(null);
    turnOwnerRef.current = { sessionId: sessionIdRef.current, userId: userIdRef.current };
    streamingRef.current = '';
    thinkingRef.current = '';
    setStreamingText('');
    setThinkingText('');

    clientRef.current!.sendQuery(trimmed, sessionIdRef.current, userIdRef.current, reply);
  }, [isLoading, connectionStatus]);

  // Takes only the text, so an event or index passed along by a caller is never sent as a reply.
  const sendMessage = useCallback((text: string) => send(text), [send]);
  const sendReply = useCallback((reply: QuickReply) => send(reply.label, reply), [send]);

  // Checked while rendering, not cleared in an effect, so another session's chips are never on screen.
  const suggestions =
    offer !== null && offer.owner.sessionId === sessionId && offer.owner.userId === userId
      ? offer.replies
      : NO_SUGGESTIONS;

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
