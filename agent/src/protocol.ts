// The wire protocol spoken over the WebSocket between the agent and the
// browser. This is the single source of truth for the streaming contract;
// the UI client mirrors these shapes.
//
// The shapes come from the original Python agent. Changes are additive only, so
// existing clients keep working: they ignore fields they do not know.
//
//   { type: "stream_event", event: { data: "..." } }                        // text token
//   { type: "stream_event", event: { current_tool_use: { name, tool_use_id } } }
//   { type: "stream_event", event: { init_event_loop: true } }
//   { type: "stream_event", event: { suggestions: [{ label, value?, action? }] } }  // optional, just before complete
//   { type: "stream_event", event: { complete: true } }
//   { type: "complete", session_id: "..." }                                  // end of a turn
//   { type: "error", error: "...", message?: "..." }

/** A reply the user can tap instead of typing. Free text is always still allowed. */
export interface QuickReply {
  /** What the chip says, and the `request` text sent when it is tapped. */
  label: string;
  /** A machine-readable value behind the label. */
  value?: string;
  /** Host-defined, e.g. `confirm` or `not_sure`. */
  action?: string;
}

/** A single agent-lifecycle event, nested under a `stream_event` envelope. */
export interface AgentStreamEventBody {
  /** A chunk of assistant-visible text (a token or token group). */
  data?: string;
  /** Emitted when the agent starts using a tool. */
  current_tool_use?: {
    name: string;
    tool_use_id?: string;
  };
  /** Emitted once when the agent's event loop initializes. */
  init_event_loop?: boolean;
  /** Suggested replies to the response just streamed, sent at most once per turn, before `complete`. */
  suggestions?: QuickReply[];
  /** Emitted when the agent finishes producing its response. */
  complete?: boolean;
}

/**
 * A message the agent sends to the browser: a streamed lifecycle event, the
 * end-of-turn marker, or an error.
 */
export type ServerMessage =
  | { type: 'stream_event'; event: AgentStreamEventBody }
  | { type: 'complete'; session_id: string }
  | { type: 'error'; error: string; message?: string };

/** The message the browser sends to request a turn. */
export interface ClientMessage {
  /** What the user typed, or the `label` of the quick reply they tapped. */
  request: string;
  session_id: string;
  /** Optional; the agent prefers the verified user id from connection headers. */
  user_id?: string;
  /**
   * The quick reply the user tapped; absent when they typed. It comes from the browser, so it may not
   * be one the agent offered: check it before acting on its `value` or `action`.
   */
  reply?: QuickReply;
}

/** Callback the host (AgentCore WebSocket handler) uses to push a message to the client. */
export type SendMessage = (message: ServerMessage) => void | Promise<void>;
