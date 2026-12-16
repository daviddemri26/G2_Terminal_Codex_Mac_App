import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { createGateway } from './http.mjs';
import { Local } from './local.mjs';
import { createMacRelay } from './relay.mjs';

process.umask(0o077);
const { STATE_DIRECTORY: stateDir, CREDENTIALS_DIRECTORY: secrets, TERMINAL_SOCKET: socketPath } = process.env;
const read = name => readFileSync(join(secrets, name));
const server = new Local({ stateDir, socketPath });
const relay = createMacRelay({ key: read('server.key'), cert: read('server.crt'), ca: read('ca.crt'), stateDir });
const gateway = createGateway({ token: read('token').toString().trim(), stateDir, server, mac: relay.mac });
const http = createServer({ requestTimeout: 20000, headersTimeout: 10000 }, gateway.handler);
http.maxConnections = 64;
relay.listener.maxConnections = 12;
relay.listener.listen(3457, '127.0.0.1');
await server.probe();
http.listen(3456, '127.0.0.1');
const timers = [
  setInterval(() => server.probe(), 5000),
  setInterval(() => server.tick(), 1200),
];
if (process.env.NOTIFY_SOCKET) timers.push(setInterval(() => {
  execFile('/usr/bin/systemd-notify', ['WATCHDOG=1'], { timeout: 3000 }, () => {});
}, 8000));
function stop() {
  timers.forEach(clearInterval);
  http.close();
  gateway.close();
  http.closeAllConnections();
  server.close();
  relay.close();
  setTimeout(() => process.exit(0), 3000).unref();
}
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
