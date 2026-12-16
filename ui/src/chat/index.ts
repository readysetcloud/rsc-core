// @readysetcloud/ui/chat — React chat surface for the AgentCore agent.
// Kept on its own subpath (like ./auth) so apps that don't render chat don't
// pull in react-markdown & friends.

export { Chat, type ChatProps } from './Chat';
export { ChatMessage, type ChatMessageProps } from './ChatMessage';
export {
  useAgentChat,
  type UseAgentChat,
  type UseAgentChatOptions,
  type ChatMessage as ChatMessageData,
} from './useAgentChat';
export {
  WebSocketChatClient,
  type WebSocketChatClientOptions,
  type ChatConnectionTarget,
} from './WebSocketChatClient';
export type {
  ServerMessage,
  ClientMessage,
  QuickReply,
  AgentStreamEventBody,
  ConnectionStatus,
  ServerMessageListener,
} from './protocol';
