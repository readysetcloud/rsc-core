import type { Tool } from '@strands-agents/sdk';
import type { QuickReply } from './protocol.js';

// The contract of the pre-model turn hook. Types only, so Strands-free modules
// (./agency/guided-turn.ts) can implement the hook.

/** What a `beforeTurn` hook is told about the turn. */
export interface TurnInput {
  sessionId: string;
  /** The verified user, when the host passed one. */
  userId?: string;
  /** The user's message. */
  request: string;
  /** The quick reply they tapped, if they did. It comes from the browser: check it before trusting it. */
  reply?: QuickReply;
  /** Identifies this turn across services. Send it on every outbound call. */
  correlationId: string;
  /** Aborts when the hook runs out of time. Pass it to outbound calls. */
  signal: AbortSignal;
}

/** What the hook wants of this turn. Everything is optional, and nothing carries over to the next. */
export interface TurnGuidance {
  /**
   * Lines added to the end of the system prompt for this turn's model calls. They are not saved with
   * the conversation.
   */
  context?: readonly string[];
  /** Quick replies to offer once the response has streamed. */
  suggestions?: readonly QuickReply[];
  /** Tools the model has for this turn only. One named like a session tool stands in for it. */
  tools?: readonly Tool[];
}

/** A deterministic step that runs before the model in a chat turn. Return nothing for a normal turn. */
export type BeforeTurn = (
  turn: TurnInput,
) => TurnGuidance | null | undefined | void | Promise<TurnGuidance | null | undefined | void>;
