import { EventEmitter } from 'node:events';

class ConversationBus extends EventEmitter {}

export const conversationBus = new ConversationBus();

conversationBus.setMaxListeners(0);

export const publishConversation = (evt) => {
  try {
    conversationBus.emit('conversation', { ...evt, at: new Date().toISOString() });
  } catch (e) {
    console.warn('[conversation-bus] publish failed:', e.message);
  }
};
