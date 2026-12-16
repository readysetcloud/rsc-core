// Failures as this client reports them. A provider's own error can quote what it
// was sent (a JSON parse error quotes the response, an SDK error carries the
// provider's text), and that is a user's conversation. So none of it is passed
// on: not the message, not the original error as a `cause`.

export type DecisionErrorCode =
  /** It did not finish in time. */
  | 'timeout'
  /** The API key could not be fetched. */
  | 'credentials'
  /** It could not be reached, or answered with an error: see `status`. */
  | 'request_failed'
  /** It answered, but not with decisions. */
  | 'invalid_response'
  /** No question got a usable answer from anyone. */
  | 'unanswered';

const MESSAGES: Record<DecisionErrorCode, string> = {
  timeout: 'did not answer in time',
  credentials: 'could not get an API key',
  request_failed: 'request failed',
  invalid_response: 'sent an unusable response',
  unanswered: 'no question could be answered',
};

/** Safe to log: it holds a classification and an HTTP status, and nothing that was sent or received. */
export class DecisionError extends Error {
  override readonly name = 'DecisionError';
  constructor(
    readonly backend: string,
    readonly code: DecisionErrorCode,
    /** The HTTP status, when there was one. */
    readonly status?: number,
    cause?: DecisionError,
  ) {
    super(
      `${backend}: ${MESSAGES[code]}${status === undefined ? '' : ` (status ${status})`}`,
      cause === undefined ? {} : { cause },
    );
  }
}

/** Reduces whatever was thrown to what is safe to report. */
export function toDecisionError(error: unknown, backend: string): DecisionError {
  if (error instanceof DecisionError) return error;
  // AWS SDK errors carry the status here.
  const status = (error as { $metadata?: { httpStatusCode?: unknown } } | null | undefined)?.$metadata?.httpStatusCode;
  return new DecisionError(backend, 'request_failed', typeof status === 'number' ? status : undefined);
}

/** Parses a response, without letting the parser's error quote it. */
export function parseJson(text: string, backend: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new DecisionError(backend, 'invalid_response');
  }
}
