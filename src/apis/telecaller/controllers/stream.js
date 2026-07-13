import { conversationBus } from '../../../utils/conversationEvents.js';

export const streamConversations = (req, res) => {
  const username = req.user?.username || null;
  const role = req.user?.role;
  const isManager = role === 'manager' || role === 'admin';

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });

  req.socket.setTimeout(0);

  let alive = true;

  function cleanup() {
    if (!alive) return;
    alive = false;
    clearInterval(heartbeat);
    conversationBus.off('conversation', onEvent);
    try { res.end(); } catch {   }
  }

  const safeWrite = (chunk) => {
    if (!alive || res.writableEnded) return;
    try { res.write(chunk); } catch { cleanup(); }
  };

  const onEvent = (evt) => {

    if (!isManager && evt.assignedTo && username && evt.assignedTo !== username) return;
    safeWrite(`event: conversation\ndata: ${JSON.stringify(evt)}\n\n`);
  };

  const heartbeat = setInterval(() => safeWrite(`: ping ${Date.now()}\n\n`), 25_000);

  conversationBus.on('conversation', onEvent);
  req.on('close', cleanup);
  res.on('close', cleanup);

  safeWrite('retry: 5000\n\n');
  safeWrite(': connected\n\n');
};
