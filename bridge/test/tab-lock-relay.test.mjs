import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { on, once } from 'node:events';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import WebSocket from 'ws';

const server = fileURLToPath(new URL('../src/server.mjs', import.meta.url));
const A = '01234567-89ab-4def-8123-456789abcdef';
const B = '11234567-89ab-4def-8123-456789abcdef';

async function fixture(t, timeoutMs = 2_000) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hc-relay-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const reservation = net.createServer().listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const { port } = reservation.address();
  await promisify(reservation.close.bind(reservation))();
  const base = `http://127.0.0.1:${port}`;
  const env = { ...process.env, HC_PORT: String(port), HC_HOST: '127.0.0.1', HC_STATE_DIR: dir,
    HC_MCP_TOKEN: '', HC_MCP_ALLOW_REMOTE: '0', HC_HERMES_URL: '', HC_UNAVAILABLE_MESSAGE: 'Browser not available',
    HC_CALL_TIMEOUT_MS: String(timeoutMs) };
  async function start() {
    const child = spawn(process.execPath, [server], { env, stdio: ['ignore', 'ignore', 'pipe'] });
    const exit = once(child, 'exit');
    let log = '';
    child.stderr.on('data', (s) => { log += s; });
    async function stop() { child.kill(); await exit; }
    t.after(stop);
    for (let attempt = 0; attempt < 100; attempt++) {
      if (child.exitCode !== null) break;
      if (await fetch(`${base}/health`).then((r) => r.ok, () => false)) return stop;
      await delay(20);
    }
    assert.fail(`Test relay did not start: ${log}`);
  }
  const stop = await start();
  const client = new Client({ name: 'relay-test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
  t.after(() => client.close());
  async function socket(first) {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ext`);
    const closed = once(ws, 'close');
    t.after(async () => { ws.terminate(); await closed; });
    const frames = on(ws, 'message', { close: ['close'], signal: AbortSignal.timeout(6_000) });
    const send = (msg) => ws.send(JSON.stringify(msg));
    const receive = async () => {
      const { value, done } = await frames.next();
      assert.equal(done, false, 'expected a frame before WebSocket closed');
      return JSON.parse(value[0]);
    };
    await once(ws, 'open');
    send(first);
    const welcome = await receive();
    const lock = async (token, expected) => {
      send({ type: 'tab_lock', requestId: 'lock', token, expected });
      return receive();
    };
    const sync = async () => {
      send({ type: 'ping' });
      assert.equal((await receive()).type, 'pong');
    };
    const close = async () => { ws.close(); await closed; };
    return { welcome, send, receive, lock, sync, close, closed };
  }
  const secret = (await fs.readFile(path.join(dir, 'pair-secret'), 'utf8')).trim();
  async function pair(deviceName) {
    const response = await fetch(`${base}/pair`, { method: 'POST', headers: { 'x-hc-secret': secret } });
    assert.equal(response.status, 200);
    const { code } = await response.json();
    const { welcome } = await socket({ type: 'pair', code, deviceName });
    assert.equal(welcome.type, 'paired');
    return { deviceId: welcome.deviceId, deviceKey: welcome.deviceKey };
  }
  const connect = (creds, version = 1) => socket({ type: 'hello', ...creds, ...(version ? { tabLockVersion: version } : {}) });
  const call = () => client.callTool({ name: 'get_text', arguments: {} });
  return { base, env, secret, start, stop, pair, connect, call };
}

test('standalone tab lock waits for a timed-out remote call to finish', { timeout: 8_000 }, async (t) => {
  const relay = await fixture(t, 120);
  const device = await relay.connect(await relay.pair('Chrome'));
  assert.equal(device.welcome.type, 'welcome');
  const caller = relay.call();
  const request = await device.receive();
  assert.equal(request.method, 'get_text');
  assert.match((await caller).content[0].text, /timed out/);
  device.send({ type: 'tab_lock_idle' }); // an idle frame can cross a request on this same socket
  assert.match((await device.lock(A, null)).error ?? '', /running/);
  device.send({ id: request.id, result: { text: 'finished' } });
  assert.deepEqual((await device.lock(A, null)).scope, { token: A });
});

test('standalone release waits for a timed-out locked call to finish', { timeout: 8_000 }, async (t) => {
  const relay = await fixture(t, 120);
  const device = await relay.connect(await relay.pair('Chrome'));
  assert.deepEqual((await device.lock(A, null)).scope, { token: A });
  const caller = relay.call();
  const request = await device.receive();
  assert.equal(request.tabLock, A);
  assert.match((await caller).content[0].text, /timed out/);
  assert.match((await device.lock(null, A)).error ?? '', /running/);
  device.send({ id: request.id, error: 'Stopped (remote work finished)' });
  assert.equal((await device.lock(null, A)).scope, null);
});

test('only a current, capable socket for the affected device can confirm retired work', { timeout: 8_000 }, async (t) => {
  const relay = await fixture(t);
  const a = await relay.pair('Browser A');
  const b = await relay.pair('Browser B');
  const old = await relay.connect(a);
  const caller = relay.call();
  const request = await old.receive();
  const other = await relay.connect(b);
  assert.equal((await old.closed)[0], 4000);
  assert.match((await caller).content[0].text, /Browser not available/);
  other.send({ type: 'tab_lock_idle' });
  assert.match((await other.lock(B, null)).error ?? '', /Browser A/);
  const legacy = await relay.connect(a, 0);
  assert.equal(legacy.welcome.type, 'welcome');
  assert.equal(legacy.welcome.tabLock, null);
  legacy.send({ type: 'tab_lock_idle' });
  await legacy.sync();
  const legacyCall = relay.call();
  const legacyRequest = await legacy.receive();
  assert.equal(legacyRequest.tabLock, null);
  legacy.send({ id: legacyRequest.id, result: { text: 'legacy works while unlocked' } });
  assert.equal((await legacyCall).content[0].text, 'legacy works while unlocked');
  const replacement = await relay.connect(a);
  replacement.send({ id: request.id, result: { text: 'not the dispatch socket' } });
  assert.match((await replacement.lock(A, null)).error ?? '', /Browser A/);
  replacement.send({ type: 'tab_lock_idle' });
  assert.deepEqual((await replacement.lock(A, null)).scope, { token: A });
});

test('standalone tab lock rejects stale release requests', { timeout: 8_000 }, async (t) => {
  const relay = await fixture(t);
  const a = await relay.connect(await relay.pair('Chrome'));
  assert.deepEqual((await a.lock(A, null)).scope, { token: A });
  assert.equal((await a.lock(null, A)).scope, null);
  assert.deepEqual((await a.lock(B, null)).scope, { token: B });
  const stale = await a.lock(null, A);
  assert.match(stale.error ?? '', /changed/);
  assert.deepEqual(stale.scope, { token: B });
  a.send({ type: 'tab_lock', token: null, requestId: 'missing-expected' });
  assert.match((await a.receive()).error ?? '', /Unsupported/);
});

test('unconfirmed locked work survives relay restart and needs idle or local recovery', { timeout: 8_000 }, async (t) => {
  const relay = await fixture(t);
  const creds = await relay.pair('Chrome');
  const a = await relay.connect(creds);
  assert.deepEqual((await a.lock(A, null)).scope, { token: A });
  const caller = relay.call().catch((error) => error);
  assert.equal((await a.receive()).tabLock, A);
  await relay.stop(); // restart without a response or a WebSocket close handshake
  await caller;
  await relay.start();
  const b = await relay.connect(creds);
  assert.deepEqual(b.welcome.tabLock, { token: A });
  assert.match((await b.lock(null, A)).error ?? '', /may still be running/);
  const unlock = (headers, browserStopped) => fetch(`${relay.base}/unlock`, { method: 'POST',
    headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ browserStopped }) });
  const auth = { 'x-hc-secret': relay.secret };
  assert.equal((await unlock({}, true)).status, 403);
  assert.equal((await unlock({ ...auth, origin: 'https://example.test' }, true)).status, 403);
  assert.equal((await unlock({ ...auth, forwarded: 'for=203.0.113.1' }, true)).status, 403);
  assert.equal((await unlock(auth, true)).status, 409);
  await b.close();
  assert.equal((await unlock(auth, false)).status, 409);
  const { stdout } = await promisify(execFile)(process.execPath, [server, 'unlock', '--browser-stopped'], { env: relay.env });
  assert.match(stdout, /Unlocked/);
  const fresh = await relay.connect(creds);
  assert.equal(fresh.welcome.tabLock, null);
  assert.deepEqual((await fresh.lock(B, null)).scope, { token: B });
  const normal = await promisify(execFile)(process.execPath, [server, 'unlock'], { env: relay.env });
  assert.match(normal.stdout, /Unlocked/);
  assert.deepEqual(await fresh.receive(), { type: 'tab_lock', scope: null });
});
