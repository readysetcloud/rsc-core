import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import rehypeSanitize from 'rehype-sanitize';
import type { QuickReply } from './protocol';
import type { ChatMessage as ChatMessageData } from './useAgentChat';

// A single chat bubble. Presentational only — styled with the token utility
// classes shipped by the @readysetcloud/ui tailwind preset so it inherits the
// host app's theme (light/dark) automatically.

function Markdown({ children }: { children: string }) {
  return (
    <ReactMarkdown remarkPlugins={[remarkGfm]} rehypePlugins={[rehypeSanitize]}>
      {children}
    </ReactMarkdown>
  );
}

export interface ChatMessageProps {
  message: ChatMessageData;
  /** Quick replies shown as chips under the bubble. Pass them for the latest agent message only. */
  suggestions?: readonly QuickReply[];
  /** Called with the tapped chip. Chips show only when this is set. */
  onReply?: (reply: QuickReply) => void;
  /** Shows the chips but does not let them be tapped (e.g. while disconnected). */
  replyDisabled?: boolean;
}

export function ChatMessage({ message, suggestions = [], onReply, replyDisabled = false }: ChatMessageProps) {
  const isUser = message.sender === 'user';
  // An agent turn can be quick replies alone; an empty bubble above them would only be noise.
  const hasBubble = Boolean(message.text || message.thinking);
  const hasReplies = onReply !== undefined && suggestions.length > 0;
  if (!hasBubble && !hasReplies) return null;

  return (
    <div className={`flex flex-col ${isUser ? 'items-end' : 'items-start'}`}>
      {hasBubble && (
        <div
          className={[
            'max-w-[80%] rounded-lg px-4 py-2',
            isUser
              ? 'bg-primary-600 text-white'
              : message.error
                ? 'bg-error-100 text-error-700'
                : 'card text-foreground',
          ].join(' ')}
        >
          {message.thinking && (
            <details className="mb-2 text-sm text-muted-foreground">
              <summary className="cursor-pointer select-none">Thinking</summary>
              <div className="prose prose-sm mt-1 max-w-none">
                <Markdown>{message.thinking}</Markdown>
              </div>
            </details>
          )}
          <div className="prose prose-sm max-w-none">
            <Markdown>{message.text}</Markdown>
          </div>
          <div className="mt-1 text-right text-xs text-muted-foreground">
            {message.timestamp.toLocaleTimeString()}
          </div>
        </div>
      )}
      {hasReplies && (
        <div role="group" aria-label="Suggested replies" className="mt-2 flex max-w-[80%] flex-wrap gap-2">
          {suggestions.map((reply, index) => (
            <button
              key={`${index}-${reply.label}`}
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => onReply(reply)}
              disabled={replyDisabled}
            >
              {reply.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
