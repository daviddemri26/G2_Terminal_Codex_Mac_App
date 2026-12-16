// The TLS peer can invoke only named bridge operations. No URLs, HTTP headers,
// shell commands or filesystem paths are part of this protocol.
export const PULSE = 5000;
export const STALE = 14000;
export const MAX_BYTES = 8 * 1024 * 1024;
export const MAX_REQUESTS = 32;
export const MAX_STREAMS = 8;
export const SERVER_NAME = 'terminal-gateway';
export const CLIENT_NAME = 'terminal-mac';
export const UUID = /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
export const WRITES = new Set(['prompt', 'interrupt', 'permission', 'question']);

export function failure(statusCode, outcomeUnknown = false) {
  const message = outcomeUnknown ? 'Delivery unconfirmed. Check the Codex Mac App before sending again.'
    : statusCode === 403 ? 'Mac access is read-only.'
    : statusCode === 404 ? 'This Mac conversation is unavailable.'
    : statusCode === 409 ? 'Check the current conversation in the Codex Mac App.'
    : statusCode === 429 ? 'Too many requests to the Mac.'
    : 'Mac unavailable.';
  return Object.assign(new Error(message), { statusCode, outcomeUnknown });
}

// One full-duplex, versioned connection. Never let application traffic mask a
// broken return path. Timers also cover expiry after sleep or a suspended VM.
export function channel(socket, onMessage, onClose) {
  socket.setNoDelay(true);
  let lastPong = Date.now(), tail = '', bytes = 0;
  let sent = 0, received = 0;
  function send(message) {
    if (socket.destroyed) return false;
    const packet = JSON.stringify(message) + '\n';
    if (socket.writableLength + Buffer.byteLength(packet) > MAX_BYTES) {
      socket.destroy();
      return false;
    }
    socket.write(packet);
    return true;
  }
  const heartbeat = setInterval(() => send({ ping: ++sent }), PULSE);
  let watchdog;
  function arm() {
    clearTimeout(watchdog);
    watchdog = setTimeout(() => socket.destroy(), STALE);
  }
  arm();
  socket.setEncoding('utf8');
  socket.on('data', chunk => {
    try {
      for (const line of chunk.split(/(?<=\n)/)) {
        bytes += Buffer.byteLength(line);
        if (bytes > MAX_BYTES || Date.now() - lastPong >= STALE) return socket.destroy();
        tail += line;
        if (!line.endsWith('\n')) continue;
        const packet = JSON.parse(tail);
        tail = '';
        bytes = 0;
        if (Number.isSafeInteger(packet.ping)) send({ pong: packet.ping });
        else if (Number.isSafeInteger(packet.pong) && packet.pong > received && packet.pong <= sent) {
          received = packet.pong;
          lastPong = Date.now();
          arm();
        } else onMessage(packet);
        if (socket.destroyed) return;
      }
    } catch { socket.destroy(); }
  });
  socket.on('error', () => socket.destroy());
  socket.once('close', () => {
    clearInterval(heartbeat);
    clearTimeout(watchdog);
    onClose();
  });
  return { send, destroy: () => socket.destroy() };
}
