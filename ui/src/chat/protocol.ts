// Client-side mirror of the agent wire protocol. The source of truth is
// @readysetcloud/agent (agent/src/protocol.ts); this small copy keeps the UI
// package free of a runtime/install dependency on the agent package (and its
// AWS SDK + Strands tree), which is backend-only.

/** A reply the user can tap instead of typing. */
export interface QuickReply {
  /** What the chip says, and the message sent when it is tapped. */
  label: string;
  value?: string;
  action?: string;
}

export interface AgentStreamEventBody {
  data?: string;
  current_tool_use?: { name: string; tool_use_id?: string };
  init_event_loop?: boolean;
  /** Suggested replies to the response just streamed; sent before `complete`. */
  suggestions?: QuickReply[];
  complete?: boolean;
}

export interface ServerMessage {
  type: 'stream_event' | 'complete' | 'error';
  event?: AgentStreamEventBody;
  session_id?: string;
  error?: string;
  message?: string;
}

/** The message the browser sends to request a turn. */
export interface ClientMessage {
  /** What the user typed, or the `label` of the quick reply they tapped. */
  request: string;
  session_id: string;
  user_id?: string;
  /** The quick reply the user tapped; absent when they typed. */
  reply?: QuickReply;
}

export type ServerMessageListener = (message: ServerMessage) => void;

export type ConnectionStatus = 'disconnected' | 'connecting' | 'connected';
