import { InvokeModelStage, TextBlock } from '@strands-agents/sdk';
import type { Agent, InvokeModelContext, SystemPrompt } from '@strands-agents/sdk';
import type { BeforeTurn, TurnGuidance, TurnInput } from './turn-types.js';

// Runs a host's `beforeTurn` hook and applies what it returns to ONE turn.
//
// Nothing here may outlive the turn. The session snapshot includes the agent's
// system prompt, so guidance is never written there: it is added to each model
// call through middleware, which rewrites only that call. Tools are registered
// for the turn and then put back.

export const DEFAULT_BEFORE_TURN_TIMEOUT_MS = 10_000;

/** Runs the hook, rejecting (and aborting its `signal`) when it takes too long. */
export async function runBeforeTurn(
  hook: BeforeTurn,
  input: Omit<TurnInput, 'signal'>,
  timeoutMs: number,
): Promise<TurnGuidance> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`beforeTurn did not finish within ${timeoutMs}ms`);
      controller.abort(error);
      reject(error);
    }, timeoutMs);
  });
  try {
    const guidance = await Promise.race([
      (async () => hook({ ...input, signal: controller.signal }))(),
      timeout,
    ]);
    return guidance ?? {};
  } finally {
    clearTimeout(timer);
  }
}

function withContext(prompt: SystemPrompt | undefined, context: string): SystemPrompt {
  if (prompt === undefined) return context;
  // After everything else, so a cached prompt prefix stays valid from turn to turn.
  return typeof prompt === 'string' ? `${prompt}\n\n${context}` : [...prompt, new TextBlock(context)];
}

/**
 * Applies guidance to the invocation that runs with `invocationState`, and returns the function that
 * undoes it. Leaves the agent as it found it when it throws.
 */
export async function applyGuidance(
  agent: Agent,
  { context = [], tools = [] }: TurnGuidance,
  invocationState: Record<string, unknown>,
): Promise<() => void> {
  const undo: (() => void)[] = [];
  const undoAll = () => {
    for (const step of undo.splice(0).reverse()) step();
  };
  try {
    if (tools.length > 0) {
      // Connects MCP servers and registers their tools, so a name they share with one of these is
      // replaced here rather than failing the turn later.
      await agent.initialize();
      // The registry is shared with a turn already running, which must keep its own tools. This
      // turn is refused by the agent anyway.
      if (agent.isInvoking) throw new Error('the agent is already running a turn');
      const registry = agent.toolRegistry;
      for (const tool of tools) {
        const previous = registry.get(tool.name);
        registry.addOrReplace([tool]);
        undo.push(() => (previous === undefined ? registry.remove(tool.name) : registry.addOrReplace([previous])));
      }
    }
    if (context.length > 0) {
      const text = context.join('\n');
      undo.push(
        agent.addMiddleware(InvokeModelStage.Input, (call: InvokeModelContext) =>
          call.invocationState === invocationState
            ? { ...call, systemPrompt: withContext(call.systemPrompt, text) }
            : call,
        ),
      );
    }
    return undoAll;
  } catch (error) {
    undoAll();
    throw error;
  }
}
