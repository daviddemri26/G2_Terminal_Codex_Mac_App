import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createGateway } from './http.mjs';

const reference = JSON.parse(readFileSync(new URL('./compatibility.json', import.meta.url), 'utf8'));

test('gateway authenticates and advertises every pinned Terminal client route', async t => {
  const stateDir = mkdtempSync(join(tmpdir(), 'g2-terminal-contract-'));
  t.after(() => rmSync(stateDir, { force: true, recursive: true }));
  const token = 'synthetic-only';
  const gateway = createGateway({ server: new EventEmitter(), token, stateDir });
  const listener = createServer(gateway.handler);
  t.after(async () => {
    await new Promise(resolve => listener.close(resolve));
    gateway.close();
  });
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const base = 'http://127.0.0.1:' + listener.address().port;
  const headers = { authorization: 'Bearer ' + token };
  for (const route of reference.clientRoutes) {
    const [method, path] = route.split(' ');
    const url = base + path.replace(':id', 'synthetic');
    const unauthenticated = await fetch(url, { method });
    assert.equal(unauthenticated.status, 401, route);
    await unauthenticated.body.cancel();
    // Check the registered verb without sending any prompt or approval.
    const probe = await fetch(url, { headers, method: 'PUT' });
    assert.equal(probe.status, 405, route);
    assert.equal(probe.headers.get('allow'), method, route);
    await probe.body.cancel();
  }
  const providers = await fetch(base + '/api/providers', { headers });
  assert.deepEqual((await providers.json()).providers.map(provider => provider.id), ['codex']);
  const info = await fetch(base + '/api/info?provider=codex', { headers });
  assert.equal((await info.json()).version, reference.version);
});
