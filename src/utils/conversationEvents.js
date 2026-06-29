// In-process pub/sub for live WhatsApp conversation updates (Server-Sent Events).
//
// The inbound webhook (customer reply) and the manual reply endpoint (rep reply)
// publish here; the SSE stream (controllers/stream.js) subscribes and forwards events
// to connected dashboards so the chat thread + awaiting-reply badges update instantly.
//
// The gateway runs as a SINGLE fork process (ecosystem.config.cjs instances:1) with the
// BullMQ workers inline in the same PID, so a module-level EventEmitter reaches every SSE
// client with no external broker. If the gateway is ever scaled to multiple processes,
// swap this for Redis pub/sub (ioredis is already a dependency).

import { EventEmitter } from 'node:events';

class ConversationBus extends EventEmitter {}

export const conversationBus = new ConversationBus();
// One listener per open SSE connection — a busy dashboard can exceed the default 10.
conversationBus.setMaxListeners(0);

// Publish a conversation event. Best-effort: a publish must never break the webhook or
// the reply send. evt: { oppId:number, assignedTo:string|null, direction:'inbound'|'outbound', intent?:string }
export const publishConversation = (evt) => {
  try {
    conversationBus.emit('conversation', { ...evt, at: new Date().toISOString() });
  } catch (e) {
    console.warn('[conversation-bus] publish failed:', e.message);
  }
};
