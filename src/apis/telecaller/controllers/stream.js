// SSE live stream of WhatsApp conversation events for the logged-in user's leads.
//
//   GET /api/telecaller/stream/conversations?token=<jwt>
//
// Browser EventSource cannot send an Authorization header, so the route chain
// (tokenFromQuery → telecallerAuth, wired in routes/index.js) authenticates the JWT from
// the query string. Managers/admins receive every event; other roles only their own leads'
// events. The client reacts by re-fetching the affected lead + queue counts — the payload
// is a lightweight signal, not the message body.

import { conversationBus } from '../../../utils/conversationEvents.js';

export const streamConversations = (req, res) => {
  const username = req.user?.username || null;
  const role = req.user?.role;
  const isManager = role === 'manager' || role === 'admin';

  // SSE headers. This gateway has no compression middleware, but X-Accel-Buffering:no
  // guards an nginx/Apache reverse proxy from buffering the stream in production.
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  // Defeat Node's default 300s request timeout — this response must stay open indefinitely.
  req.socket.setTimeout(0);

  let alive = true;

  function cleanup() {
    if (!alive) return;
    alive = false;
    clearInterval(heartbeat);
    conversationBus.off('conversation', onEvent);
    try { res.end(); } catch { /* already closed */ }
  }

  const safeWrite = (chunk) => {
    if (!alive || res.writableEnded) return;
    try { res.write(chunk); } catch { cleanup(); }
  };

  const onEvent = (evt) => {
    // Owner-scope: a rep only sees their own leads; managers/admins see all.
    if (!isManager && evt.assignedTo && username && evt.assignedTo !== username) return;
    safeWrite(`event: conversation\ndata: ${JSON.stringify(evt)}\n\n`);
  };

  // Heartbeat keeps idle proxies/load-balancers from dropping the connection.
  const heartbeat = setInterval(() => safeWrite(`: ping ${Date.now()}\n\n`), 25_000);

  conversationBus.on('conversation', onEvent);
  req.on('close', cleanup);
  res.on('close', cleanup);

  safeWrite('retry: 5000\n\n');   // EventSource reconnect backoff hint
  safeWrite(': connected\n\n');
};
