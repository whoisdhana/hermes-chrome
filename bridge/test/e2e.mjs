// End-to-end: bridge + real extension in a throwaway Chromium + MCP client.
// Run: npm i --no-save playwright && npx playwright install chromium && node test/e2e.mjs
import { spawn } from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const EXT = path.resolve(here, '../../extension');
const PORT = 8799, PAGE_PORT = 8800;
const SHOTS = process.env.HC_SHOTS || os.tmpdir();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const PAGE = `<!doctype html><title>HC test</title>
<body style="font:16px sans-serif;padding:40px">
<h1>Sign up</h1>
<label for="n">Full name</label> <input id="n" placeholder="Your name"><br><br>
<button id="go" onclick="document.getElementById('out').textContent='Hello '+document.getElementById('n').value">Continue</button>
<button onclick="document.getElementById('out').textContent='DELETED'">Delete account</button>
<p id="out"></p><div style="height:2000px"></div><a href="/two">Next page</a>
<div style="position:relative;display:inline-block"><button>Covered button</button><div style="position:absolute;inset:0"></div></div></body>`;
// A small product list for chrome_extract: short nav links (not the list), three cards, a signed-in session.
const LIST = `<!doctype html><meta charset="utf-8"><title>Shop</title>
<nav><a href="/">Home</a> <a href="/a">About</a> <a href="/b">Blog</a> <a href="/c">Contact</a></nav><a href="/logout">Sign out</a>
<ul id="products">
<li class="card"><h3>Alpha Kettle</h3><span class="price">€49.00</span> <a href="/p/alpha">View</a></li>
<li class="card"><h3>Beta Toaster | Pro</h3><span class="price">€89.50</span><p>Rated 4.5 of 5</p></li>
<li class="card"><h3>=Gamma Blender</h3><span class="price">€120.00</span></li>
</ul>`;
const pageServer = http.createServer((req, res) => {
  if (req.url === '/captcha') { // a stand-in challenge: a widget box and the token field real CAPTCHAs fill in when solved
    res.writeHead(200, { 'content-type': 'text/html' });
    return res.end('<title>Check</title><div class="g-recaptcha" style="width:300px;height:80px;border:1px solid #ccc">I am not a robot</div><textarea name="g-recaptcha-response" style="display:none"></textarea>');
  }
  if (req.url === '/redir') { res.writeHead(302, { location: `http://localhost:${PAGE_PORT}/two` }); return res.end(); }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(req.url === '/two' ? '<title>Two</title><h1>Page two</h1>' : req.url === '/list' ? LIST : PAGE);
}).listen(PAGE_PORT);

// HTTPS page with a self-signed certificate: Chromium shows a certificate warning for it.
const TLS_PORT = 8802;
const tlsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-tls-'));
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost',
  '-keyout', path.join(tlsDir, 'k.pem'), '-out', path.join(tlsDir, 'c.pem')], { stdio: 'ignore' });
const tlsServer = https.createServer({ key: fs.readFileSync(path.join(tlsDir, 'k.pem')), cert: fs.readFileSync(path.join(tlsDir, 'c.pem')) },
  (req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<title>Untrusted</title><h1>Untrusted</h1>'); }).listen(TLS_PORT);

// Mock Hermes API server: streams one tool call and a short answer for /v1/responses.
const HERMES_PORT = 8801;
const hermesRequests = [];
const sse = (ev) => `event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`;
const hermesMock = http.createServer(async (req, res) => {
  if (req.url.startsWith('/api/model/options')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ model: 'claude-opus-5-5', provider: 'anthropic', providers: [
      { slug: 'anthropic', name: 'Anthropic', authenticated: true, models: ['claude-opus-5-5', 'claude-sonnet-5-5'] },
      { slug: 'openrouter', name: 'OpenRouter', authenticated: false, models: [] }] }));
  }
  let body = '';
  for await (const c of req) body += c;
  hermesRequests.push({ auth: req.headers.authorization, body: JSON.parse(body) });
  if (body.includes('SLOW')) await sleep(6000); // lets a test drop the connection mid-reply
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write(sse({ type: 'response.output_item.added', item: { id: 'c1', type: 'message', phase: 'commentary' } }));
  res.write(sse({ type: 'response.output_item.done', item: { id: 'c1', type: 'message', phase: 'commentary', content: [{ type: 'output_text', text: 'Checking the page' }] } }));
  res.write(sse({ type: 'response.output_item.done', item: { type: 'function_call', name: 'mcp__hermes_chrome__read_page', arguments: '{}' } }));
  for (const d of ['Hello ', 'from **mock**']) {
    await sleep(100);
    res.write(sse({ type: 'response.output_text.delta', item_id: 'm1', delta: d }));
  }
  res.end(sse({ type: 'response.completed', response: {} }));
}).listen(HERMES_PORT);

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-state-'));
const bridge = spawn(process.execPath, [path.resolve(here, '../src/server.mjs')], {
  env: { ...process.env, HC_PORT: String(PORT), HC_UNAVAILABLE_MESSAGE: 'MacBook not available', HC_AGENT_NAME: 'Delulu',
    HC_STATE_DIR: stateDir, HC_HERMES_URL: `http://127.0.0.1:${HERMES_PORT}`, HC_HERMES_KEY: 'mock-key' },
  stdio: ['ignore', 'inherit', 'inherit'],
});
const pairSecret = () => fs.readFileSync(path.join(stateDir, 'pair-secret'), 'utf8').trim();
const newCode = () => fetch(`http://127.0.0.1:${PORT}/pair`, { method: 'POST', headers: { 'x-hc-secret': pairSecret() } }).then((r) => r.json()).then((j) => j.code);

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-e2e-'));
let ctx, mcp, failed = false;
const results = [];
const step = async (name, fn) => {
  try { await fn(); results.push(`ok   ${name}`); }
  catch (e) { failed = true; results.push(`FAIL ${name}: ${e.message}`); }
  if (process.env.HC_PROGRESS) console.error(results.at(-1));
  if (process.env.HC_PROGRESS && results.at(-1).startsWith('FAIL') && globalThis.__sw) {
    console.error('STATE', JSON.stringify(await globalThis.__sw.evaluate(() => ({ paused: hud.paused, reason: hud.pausedReason, busy, waiters: pauseWaiters.length, halt: haltUntil - Date.now(), last: lastTabId }))));
    if (process.env.HC_STOP_ON_FAIL) process.exit(1);
  }
};

try {
  await sleep(500);
  ctx = await chromium.launchPersistentContext(userData, {
    headless: true, channel: 'chromium', viewport: { width: 1100, height: 760 },
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`],
  });
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  globalThis.__sw = sw;
  const extId = new URL(sw.url()).host;
  await sw.evaluate(() => chrome.storage.local.set({ allowedHosts: '127.0.0.1' })); // the test page; the new-site prompt has its own step
  const health = () => fetch(`http://127.0.0.1:${PORT}/health`).then((r) => r.json());

  const options = await ctx.newPage();
  await options.goto(`chrome-extension://${extId}/options.html`);
  const pairWith = async (code) => {
    if (await options.isHidden('#pairBox')) await options.click('#repair'); // paired: the form opens on request
    await options.fill('#code', code);
    await options.click('#pair');
    await options.waitForFunction(() => !/Pairing…/.test(document.querySelector('#pairStatus').textContent), null, { timeout: 10_000 });
    return options.textContent('#pairStatus');
  };

  await step('wrong pairing code is refused', async () => {
    await newCode();
    assert.match(await pairWith('HC-2222-2222@127.0.0.1:8799'), /wrong or expired/);
    assert.equal((await health()).extension, false);
  });
  let firstCode;
  await step('pairing code connects the browser', async () => {
    firstCode = await newCode();
    assert.match(firstCode, /^HC-[A-Z2-9]{4}-[A-Z2-9]{4}@127\.0\.0\.1:8799$/);
    await options.fill('#deviceName', 'Work MacBook');
    await options.click('#saveName');
    await pairWith(firstCode);
    for (let i = 0; i < 40 && !(await health()).extension; i++) await sleep(250);
    assert.equal((await health()).extension, true);
    const devices = JSON.parse(fs.readFileSync(path.join(stateDir, 'devices.json'), 'utf8'));
    const [dev] = Object.values(devices);
    assert.match(dev.key_sha256, /^[0-9a-f]{64}$/, 'only a hash of the device key is stored');
    assert.equal(dev.name, 'Work MacBook');
    // rename while paired: saved name reaches the server on the reconnect it triggers
    await options.fill('#deviceName', 'Work Chrome');
    await options.click('#saveName');
    const named = () => Object.values(JSON.parse(fs.readFileSync(path.join(stateDir, 'devices.json'), 'utf8')))[0].name;
    for (let i = 0; i < 40 && named() !== 'Work Chrome'; i++) await sleep(250);
    assert.equal(named(), 'Work Chrome');
    for (let i = 0; i < 40 && !(await health()).extension; i++) await sleep(250);
    assert.equal(await sw.evaluate(() => chrome.storage.local.get('agentName').then((s) => s.agentName)), 'Delulu');
    // Settings once paired: a clear status, the code form tucked away, readable actions
    await options.waitForFunction(() => /Connected to Delulu/.test(document.querySelector('#pairStatus').textContent), null, { timeout: 10_000 });
    assert.equal(await options.isHidden('#pairBox'), true, 'pairing form hidden while paired');
    assert.equal(await options.isVisible('#unpair'), true);
    assert.equal(await options.isVisible('#repair'), true);
    await options.screenshot({ path: path.join(SHOTS, 'hc-settings-paired.png'), fullPage: true });
    await options.click('#confirmRisky');
    assert.equal(await options.textContent('#saved'), 'Unsaved changes');
    await options.click('#save');
    await options.waitForFunction(() => document.querySelector('#saved').textContent === 'Saved');
    assert.equal(await sw.evaluate(() => chrome.storage.local.get('confirmRisky').then((s) => s.confirmRisky)), false);
    await options.click('#confirmRisky');
    await options.click('#save');
    await options.waitForFunction(() => document.querySelector('#saved').textContent === 'Saved');
  });
  await step('a pairing code works only once', async () => {
    const { WebSocket } = await import('ws');
    const sock = new WebSocket(`ws://127.0.0.1:${PORT}/ext`);
    await new Promise((r) => sock.on('open', r));
    sock.send(JSON.stringify({ type: 'pair', code: firstCode }));
    const reply = await new Promise((r) => sock.on('message', (m) => r(JSON.parse(m))));
    assert.equal(reply.type, 'pair_failed');
  });
  await step('a tunnel URL code (HC-…@wss://host/ext) pairs and connects', async () => {
    const urlCode = (await newCode()).replace(/@.*$/, `@ws://127.0.0.1:${PORT}/ext`); // same form as wss://, minus TLS
    assert.match(await pairWith(urlCode), /Paired with Delulu|Connected|Waiting/);
    for (let i = 0; i < 40 && !(await health()).extension; i++) await sleep(250);
    assert.equal((await health()).extension, true);
    assert.equal(await sw.evaluate(() => chrome.storage.local.get('url').then((s) => s.url)), `ws://127.0.0.1:${PORT}/ext`);
  });
  await step('a browser paired before 0.5 (host/port only) still reconnects', async () => {
    await sw.evaluate((port) => chrome.storage.local.set({ url: '', host: '127.0.0.1', port }), PORT);
    await sw.evaluate(() => ws.close());
    for (let i = 0; i < 40 && (await health()).extension; i++) await sleep(100);
    for (let i = 0; i < 60 && !(await health()).extension; i++) await sleep(250);
    assert.equal((await health()).extension, true);
  });
  await options.close();

  mcp = new Client({ name: 'e2e', version: '0' });
  await mcp.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${PORT}/mcp`)));
  const call = async (name, args = {}) => {
    const r = await mcp.callTool({ name, arguments: args });
    const text = r.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
    if (r.isError) throw new Error(`${name}: ${text}`);
    return { text, content: r.content };
  };
  // Approvals open in the extension's own window (never in the page): find it and press a button by its label.
  const approve = async (label) => {
    let win;
    for (let i = 0; i < 100 && !win; i++) { win = ctx.pages().find((pg) => pg.url().includes('/approve.html')); if (!win) await sleep(100); }
    assert.ok(win, 'approval window opened');
    const btn = win.getByRole('button', { name: label, exact: true });
    await btn.waitFor();
    await win.waitForSelector('button:not([disabled])');
    await btn.click();
    for (let i = 0; i < 50 && !win.isClosed(); i++) await sleep(100);
  };
  const refOf = (outline, re) => outline.split('\n').find((l) => re.test(l))?.split(' ')[0];

  await step('web pages and strangers cannot reach the bridge', async () => {
    assert.equal((await fetch(`http://127.0.0.1:${PORT}/pair`, { method: 'POST' })).status, 403, '/pair needs the local secret');
    assert.equal((await fetch(`http://127.0.0.1:${PORT}/pair`, { method: 'POST', headers: { origin: 'https://evil.example' } })).status, 403);
    const rebound = await new Promise((resolve) => http.get({ host: '127.0.0.1', port: PORT, path: '/health', headers: { host: `evil.example:${PORT}` } },
      (res) => { res.resume(); resolve(res.statusCode); }).on('error', () => resolve('error')));
    assert.equal(rebound, 403, 'DNS rebinding: foreign Host');
    assert.equal((await fetch(`http://127.0.0.1:${PORT}/mcp`, { method: 'POST', headers: { origin: 'https://evil.example', 'content-type': 'application/json' }, body: '{}' })).status, 403);
    const { WebSocket } = await import('ws');
    const code = await new Promise((resolve) => {
      const sock = new WebSocket(`ws://127.0.0.1:${PORT}/ext`, { headers: { origin: 'https://evil.example' } });
      sock.on('unexpected-response', (_req, res) => resolve(res.statusCode));
      sock.on('open', () => resolve('opened'));
      sock.on('error', () => {});
    });
    assert.equal(code, 403, 'a web page cannot open the extension socket');
  });
  await step('unknown device cannot take over the connection', async () => {
    const { WebSocket } = await import('ws');
    const sock = new WebSocket(`ws://127.0.0.1:${PORT}/ext`);
    await new Promise((r) => sock.on('open', r));
    sock.send(JSON.stringify({ type: 'hello', deviceId: 'nope', deviceKey: 'wrong' }));
    const code = await new Promise((r) => sock.on('close', (c) => r(c)));
    assert.equal(code, 4001);
    const h = await fetch(`http://127.0.0.1:${PORT}/health`).then((r) => r.json());
    assert.equal(h.extension, true, 'real extension still connected');
  });
  await step('tools/list has 22 tools', async () => assert.equal((await mcp.listTools()).tools.length, 22));
  await step('browser_status connected', async () => assert.match((await call('browser_status')).text, /"connected":true/));

  let tabId, outline;
  await step('tab_open into tab group', async () => {
    tabId = JSON.parse((await call('tab_open', { url: `http://127.0.0.1:${PAGE_PORT}/` })).text).tabId;
    const groups = await sw.evaluate(() => chrome.tabGroups.query({}).then((g) => g.map((x) => x.title)));
    assert.ok(groups.some((t) => t.includes('Delulu')), `groups: ${groups}`);
  });
  await step('read_page lists refs', async () => {
    outline = (await call('read_page', { tabId })).text;
    assert.match(outline, /textbox "Full name"/);
    assert.match(outline, /button "Continue"/);
  });
  const mainFixture = () => ctx.pages().find((pg) => pg.url() === `http://127.0.0.1:${PAGE_PORT}/`);
  const pixel = (p, data, x = 0, y = 0) => p.evaluate(async ({ data, x, y }) => {
    const img = new Image();
    img.src = data;
    await img.decode();
    const ctx = document.createElement('canvas').getContext('2d');
    ctx.drawImage(img, -x, -y);
    return Array.from(ctx.getImageData(0, 0, 1, 1).data);
  }, { data, x, y });
  const edgePixel = async (p) => pixel(p, `data:image/png;base64,${(await p.screenshot({ clip: { x: 2, y: 200, width: 1, height: 1 } })).toString('base64')}`);
  const white = [255, 255, 255, 255];
  const assertVioletEdge = async (p) => {
    const [r, g, b] = await edgePixel(p);
    assert.ok(b - r >= 14 && r > g && g < 200, `work paints a saturated violet edge, got ${[r, g, b]}`);
  };
  await step('page work lights the viewport edges and fades back to idle', async () => {
    const p = mainFixture();
    await sleep(1300);
    assert.deepEqual(await edgePixel(p), white, 'an idle Hermes tab is unlit');
    await call('get_text', { tabId });
    await sleep(140);
    await assertVioletEdge(p);
    await p.screenshot({ path: path.join(SHOTS, 'hc-working-tab-glow.png') });
    await sleep(1300);
    assert.deepEqual(await edgePixel(p), white, 'the glow clears after work');
  });
  await step('working edge is high contrast and its highlight moves only with motion enabled', async () => {
    const p = mainFixture();
    const topStrip = async () => {
      const width = p.viewportSize().width;
      const png = (await p.screenshot({ clip: { x: 0, y: 5, width, height: 1 } })).toString('base64');
      return p.evaluate(async ({ png, width }) => {
        const img = new Image();
        img.src = `data:image/png;base64,${png}`;
        await img.decode();
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = 1;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0);
        const rgba = ctx.getImageData(0, 0, width, 1).data;
        return Array.from({ length: 21 }, (_, i) => rgba[Math.round((i + 1) * width / 22) * 4 + 1]);
      }, { png, width });
    };
    await sw.evaluate((id) => {
      const request = { socket: ws, revision: scopeRevision };
      globalThis.__motionWork = withPageWork(id, request, () => Promise.race([
        new Promise((resolve) => { globalThis.__finishMotionWork = resolve; }), sleep(6000),
      ]));
    }, tabId);
    try {
      await sleep(210);
      const first = await topStrip();
      await sleep(650);
      const second = await topStrip();
      assert.ok(first.filter((g, i) => Math.abs(g - second[i]) > 10).length >= 3, 'a distinct highlight travels across the edge');
      await assertVioletEdge(p);
      await p.emulateMedia({ reducedMotion: 'reduce' });
      const still = await topStrip();
      await sleep(360);
      assert.deepEqual(await topStrip(), still, 'reduced motion keeps the edge steady');
    } finally {
      await sw.evaluate(async () => { globalThis.__finishMotionWork?.(); await globalThis.__motionWork; });
      await p.emulateMedia({ reducedMotion: 'no-preference' });
    }
  });
  await step('reduced-motion glow follows work across tabs and stays out of screenshots', async () => {
    const p = mainFixture();
    const otherUrl = `http://127.0.0.1:${PAGE_PORT}/two`;
    const otherId = JSON.parse((await call('tab_open', { url: otherUrl, newTab: true })).text).tabId;
    const other = ctx.pages().find((pg) => pg.url() === otherUrl);
    try {
      await Promise.all([p, other].map((pg) => pg.emulateMedia({ reducedMotion: 'reduce' })));
      await sleep(1150);
      await call('get_text', { tabId });
      await sleep(140);
      assert.deepEqual(await edgePixel(other), white, 'the other grouped tab is idle');
      const [a, b] = await Promise.all([call('get_text', { tabId }), call('get_text', { tabId: otherId })]);
      assert.match(a.text, /Sign up/);
      assert.match(b.text, /Page two/);
      await sleep(150);
      await assertVioletEdge(p);
      await assertVioletEdge(other);
      const shots = await Promise.all([call('screenshot', { tabId: otherId }), call('screenshot', { tabId: otherId })]);
      for (const shot of shots) {
        const image = shot.content.find((c) => c.type === 'image');
        assert.deepEqual(await pixel(other, `data:${image.mimeType};base64,${image.data}`, 2, 200), white, 'neither overlapping capture has glow');
      }
      await call('get_text', { tabId: otherId });
      const attachment = await sw.evaluate(async (id) => thumbnail(await chrome.tabs.get(id)), otherId);
      assert.ok(attachment, 'the visible-tab thumbnail was captured');
      assert.deepEqual(await pixel(other, attachment, 1, 80), white, 'activity thumbnails also exclude the glow');
      await Promise.all([call('get_text', { tabId }), call('get_text', { tabId: otherId })]);
      await assertVioletEdge(other);
      await sw.evaluate(() => pause('Test pause'));
      assert.deepEqual(await edgePixel(p), white);
      assert.deepEqual(await edgePixel(other), white);
      await sw.evaluate(() => resume());
      assert.deepEqual(await edgePixel(p), white, 'resume does not revive work that already ended');
    } finally {
      await sw.evaluate(() => resume());
      await p.emulateMedia({ reducedMotion: 'no-preference' });
      await call('tab_close', { tabId: otherId });
      await p.bringToFront();
      await call('read_page', { tabId });
    }
  });
  await step('visible capture is discarded if its tab navigates away and back', async () => {
    const p = mainFixture();
    await p.bringToFront();
    const result = sw.evaluate(async (id) => {
      const tab = await chrome.tabs.get(id);
      return captureWithoutGlow(tab, () => new Promise((resolve) => { globalThis.__finishInterruptedCapture = resolve; }), { visible: true });
    }, tabId);
    try {
      await p.waitForFunction(() => document.visibilityState === 'visible');
      let started = false;
      for (let i = 0; i < 30 && !started; i++) {
        started = await sw.evaluate(() => !!globalThis.__finishInterruptedCapture);
        if (!started) await sleep(40);
      }
      assert.ok(started, 'capture reached the browser');
      await p.goto(`http://127.0.0.1:${PAGE_PORT}/two`);
      await p.goBack();
      assert.equal(p.url(), `http://127.0.0.1:${PAGE_PORT}/`);
    } finally {
      await sw.evaluate(() => { globalThis.__finishInterruptedCapture?.('capture from intermediate page'); });
      assert.equal(await result, null);
      outline = (await call('read_page', { tabId })).text;
    }
  });
  await step('a relay reconnect clears old work without relighting it', async () => {
    const p = mainFixture();
    await p.emulateMedia({ reducedMotion: 'reduce' });
    try {
      await sw.evaluate((id) => {
        const request = { socket: ws, revision: scopeRevision };
        globalThis.__oldGlowSocket = ws;
        globalThis.__oldGlowRequest = request;
        globalThis.__glowWork = withPageWork(id, request, () => new Promise((resolve) => { globalThis.__finishGlowWork = resolve; }));
      }, tabId);
      await sleep(150);
      await assertVioletEdge(p);
      await sw.evaluate(() => chrome.storage.local.set({ deviceName: 'Glow reconnect fixture' }));
      for (let i = 0; i < 50 && !(await sw.evaluate(() => ws && ws !== globalThis.__oldGlowSocket && relayReady)); i++) await sleep(100);
      assert.equal(await sw.evaluate(() => ws && ws !== globalThis.__oldGlowSocket && relayReady), true);
      assert.deepEqual(await edgePixel(p), white);
      await sw.evaluate((id) => withPageWork(id, globalThis.__oldGlowRequest, async () => {}), tabId);
      assert.deepEqual(await edgePixel(p), white, 'an old request cannot borrow a new socket');
      await call('get_text', { tabId });
      await assertVioletEdge(p);
    } finally {
      await sw.evaluate(async () => { globalThis.__finishGlowWork?.(); await globalThis.__glowWork; });
      await p.emulateMedia({ reducedMotion: 'no-preference' });
    }
  });
  await step('type + click (trusted input)', async () => {
    await call('type', { tabId, ref: refOf(outline, /textbox "Full name"/), text: 'Ada Lovelace', why: 'Entering your name' });
    await call('click', { tabId, ref: refOf(outline, /button "Continue"/), why: 'Moving to the next page' });
    const p = ctx.pages().find((pg) => pg.url().startsWith(`http://127.0.0.1:${PAGE_PORT}`));
    await p.screenshot({ path: path.join(SHOTS, 'hc-after-click.png') });
    assert.match((await call('get_text', { tabId })).text, /Hello Ada Lovelace/);
  });
  await step('find', async () => assert.match((await call('find', { tabId, query: 'delete' })).text, /Delete account/));
  await step('risky click asks in the extension window; Deny', async () => {
    const p = ctx.pages().find((pg) => pg.url().startsWith(`http://127.0.0.1:${PAGE_PORT}`));
    const pending = call('click', { tabId, ref: refOf(outline, /Delete account/), why: 'Deleting the test account' }).then(() => 'resolved', (e) => e.message);
    await sleep(1500);
    await p.screenshot({ path: path.join(SHOTS, 'hc-confirm.png') });
    await approve('Deny');
    assert.match(await pending, /did not allow/);
    assert.doesNotMatch((await call('get_text', { tabId })).text, /DELETED/);
  });
  await step('watched site: typing and keys wait for approval', async () => {
    const p = ctx.pages().find((pg) => pg.url().startsWith(`http://127.0.0.1:${PAGE_PORT}`));
    const starter = await sw.evaluate(() => chrome.storage.local.get(['blockedHosts', 'watchHosts']));
    assert.match(starter.blockedHosts, /1password\.com/, 'starter block list installed');
    assert.match(starter.watchHosts, /mail\.google\.com/, 'starter watch list installed');
    await sw.evaluate(() => chrome.storage.local.set({ watchHosts: '127.0.0.1' }));
    const ref = refOf(outline, /textbox "Full name"/);
    let pending = call('type', { tabId, ref, text: 'Watched', clear: true, why: 'Entering the name' }).then(() => 'resolved', (e) => e.message);
    await sleep(1500);
    await approve('Deny');
    assert.match(await pending, /did not allow/);
    pending = call('press_key', { tabId, key: 'Tab', why: 'Moving to the next field' }).then(() => 'resolved', (e) => e.message);
    await sleep(1500);
    await approve('Allow');

    assert.equal(await pending, 'resolved');
    await sw.evaluate(() => chrome.storage.local.set({ watchHosts: '' }));
  });
  await step('screenshot returns image', async () => {
    const r = await call('screenshot', { tabId });
    assert.ok(r.content.some((c) => c.type === 'image' && c.data.length > 1000));
  });
  await step('scroll', async () => assert.match((await call('scroll', { tabId, direction: 'down', amount: 800 })).text, /scrolled 0,[1-9]/));
  await step('handoff: Done via keyboard', async () => {
    const p = ctx.pages().find((pg) => pg.url().startsWith(`http://127.0.0.1:${PAGE_PORT}`));
    await call('get_text', { tabId });
    await sleep(160);
    await assertVioletEdge(p);
    const pending = call('handoff', { tabId, message: 'Please solve the CAPTCHA, then press Done.', timeoutSec: 30 });
    try {
      await sleep(260);
      assert.deepEqual(await edgePixel(p), white, 'the handoff clears the glow before its normal timeout');
      await p.screenshot({ path: path.join(SHOTS, 'hc-handoff.png') });
    } finally {
      await p.keyboard.press('Enter');
    }
    assert.match((await pending).text, /user says they are done/);
  });
  await step('handoff on a CAPTCHA continues by itself once it is solved', async () => {
    await call('navigate', { tabId, url: `http://127.0.0.1:${PAGE_PORT}/captcha` });
    const p = ctx.pages().find((pg) => pg.url().endsWith('/captcha'));
    const pending = call('handoff', { tabId, message: 'Please solve the CAPTCHA.', timeoutSec: 60 });
    await sleep(1500);
    await p.evaluate(() => { document.querySelector('textarea[name="g-recaptcha-response"]').value = 'token-from-the-person'; });
    const t0 = Date.now();
    assert.match((await pending).text, /completed by the user/);
    assert.ok(Date.now() - t0 < 6000, 'noticed within a few seconds, no Done needed');
    await call('navigate', { tabId, url: `http://127.0.0.1:${PAGE_PORT}/` });
  });
  await step('navigate + back', async () => {
    assert.match((await call('navigate', { tabId, url: `http://127.0.0.1:${PAGE_PORT}/two` })).text, /Two/);
    assert.match((await call('navigate', { tabId, url: 'back' })).text, /HC test/);
  });
  await step('extract a product list; export checks quotes, escapes md, guards CSV', async () => {
    const listUrl = `http://127.0.0.1:${PAGE_PORT}/list`;
    await call('navigate', { tabId, url: listUrl, why: 'Opening the product list' });
    const page = JSON.parse((await call('extract', { tabId, multiple: true })).text);
    assert.equal(page.url, listUrl);
    assert.equal(page.loggedIn, true, 'a Sign out link reads as logged in');
    assert.match(page.capturedAt, /^\d{4}-\d\d-\d\dT/);
    assert.match(page.listSelector, /li\.card$/);
    assert.deepEqual(page.items.map((i) => i.text.split('\n')[0]), ['Alpha Kettle', 'Beta Toaster | Pro', '=Gamma Blender']);
    assert.match(page.items[0].text, /Link: http:\/\/127\.0\.0\.1:\d+\/p\/alpha/);
    const [a, b, c] = page.items.map((i) => i.ref);
    const out = JSON.parse((await call('export', { name: 'shop/../test', format: 'all', records: [
      { sourceUrl: listUrl, ref: a, values: { name: { value: 'Alpha Kettle', quote: 'Alpha Kettle' }, price: { value: '€49.00', quote: '€49.00' } } },
      { sourceUrl: listUrl, ref: b, values: { name: { value: 'Beta Toaster | Pro', quote: 'Beta Toaster | Pro' }, price: { value: '€79.00', quote: '€79.00' } } },
      { sourceUrl: listUrl, ref: c, values: { name: { value: '=Gamma Blender', quote: '=Gamma Blender' } } },
      { sourceUrl: listUrl, ref: a, values: { name: { value: 'Beta Toaster', quote: 'Beta Toaster' } } }, // another item's text
      { sourceUrl: 'https://never-read.example/', values: { name: { value: 'X', quote: 'X' } } },
    ] })).text);
    assert.equal(out.rows, 3);
    assert.equal(out.dropped.length, 3, JSON.stringify(out.dropped));
    assert.equal(out.files.length, 3);
    for (const f of out.files) assert.equal(path.dirname(f), path.join(stateDir, 'exports'), 'file name cannot leave the exports folder');
    const md = fs.readFileSync(out.files.find((f) => f.endsWith('.md')), 'utf8');
    assert.match(md, /\| 2 \| Beta Toaster \\\| Pro \|  \|/);
    assert.match(md, /## Sources/);
    assert.match(md, /logged in: yes/);
    assert.match(md, /- price: "€49\.00"/);
    const csv = fs.readFileSync(out.files.find((f) => f.endsWith('.csv')), 'utf8');
    assert.match(csv, /\n'=Gamma Blender,/);
    assert.equal(JSON.parse(fs.readFileSync(out.files.find((f) => f.endsWith('.json')), 'utf8')).records.length, 3);
    const single = JSON.parse((await call('extract', { tabId })).text);
    assert.match(single.pageText, /Rated 4\.5 of 5/);
    assert.equal(single.items, undefined);
    const { blockedHosts } = await sw.evaluate(() => chrome.storage.local.get('blockedHosts'));
    await sw.evaluate(() => chrome.storage.local.set({ blockedHosts: '127.0.0.1' }));
    await assert.rejects(call('extract', { tabId }), /blocked/);
    await sw.evaluate((v) => chrome.storage.local.set({ blockedHosts: v }), blockedHosts);
    await call('navigate', { tabId, url: `http://127.0.0.1:${PAGE_PORT}/`, why: 'Back to the test page' });
  });
  await step('press_key', async () => assert.match((await call('press_key', { tabId, key: 'Tab', why: 'Moving to the next field' })).text, /pressed Tab/));
  await step('new site: Decline, Allow once (until report), Always allow', async () => {
    const p = ctx.pages().find((pg) => pg.url().startsWith(`http://127.0.0.1:${PAGE_PORT}`));
    const key = () => call('press_key', { tabId, key: 'Tab', why: 'Moving to the next field' }).then(() => 'resolved', (e) => e.message);
    const answer = (label) => approve(label);
    await sw.evaluate(() => chrome.storage.local.set({ allowedHosts: '' }));
    let pending = key(); await answer('Decline');
    assert.match(await pending, /did not allow acting on 127\.0\.0\.1/);
    pending = key(); await answer('Allow once');
    assert.equal(await pending, 'resolved');
    assert.equal(await key(), 'resolved', 'no second prompt within the task');
    await call('report', { summary: 'Task done' }); // ends the "once"
    pending = key(); await answer('Always allow');
    assert.equal(await pending, 'resolved');
    assert.equal(await sw.evaluate(() => chrome.storage.local.get('allowedHosts').then((s) => s.allowedHosts)), '127.0.0.1');
    await call('report', { summary: 'Task done' });
    assert.equal(await key(), 'resolved', 'always allowed survives the end of the task');
  });
  await step('click, type and key without a real why are refused', async () => {
    for (const why of [undefined, '', 'click', 'Next']) {
      await assert.rejects(call('press_key', { tabId, key: 'Tab', ...(why === undefined ? {} : { why }) }), /why/i, String(why));
    }
  });
  await step('eval_js disabled by default', async () => {
    await assert.rejects(call('eval_js', { tabId, expression: '1+1' }), /disabled/);
  });
  await step('blocked host refused', async () => {
    await sw.evaluate(() => chrome.storage.local.set({ blockedHosts: 'example.com' }));
    await sleep(300);
    await assert.rejects(call('tab_open', { url: 'https://www.example.com/' }), /blocked/);
  });
  await step('non-web addresses and certificate warnings are refused', async () => {
    await sw.evaluate(() => chrome.storage.local.set({ blockedHosts: '' }));
    for (const url of ['file:///etc/hosts', 'chrome://settings', 'javascript:alert(1)', 'data:text/html,hi', 'view-source:https://example.com']) {
      await assert.rejects(call('tab_open', { url }), /only opens http and https/, url);
      await assert.rejects(call('navigate', { tabId, url }), /only opens http and https/, url);
    }
    await assert.rejects(call('tab_open', { url: `https://localhost:${TLS_PORT}/`, newTab: true }), /certificate warning/);
    await assert.rejects(call('read_page', {}), /certificate warning/, 'the warning tab stays off limits');
    await call('report', { summary: 'Refused the warning page' }); // closes the extra tab
  });
  const testPage = () => ctx.pages().find((pg) => pg.url().startsWith(`http://127.0.0.1:${PAGE_PORT}`));
  await step('plan strip, tab group progress', async () => {
    await call('plan', { steps: ['Open the form', 'Fill in the name', 'Submit'] });
    await call('plan', { done: 1 });
    await testPage().bringToFront();
    outline = (await call('read_page', { tabId })).text;
    const pending = call('click', { tabId, ref: refOf(outline, /button "Continue"/), why: 'Submitting the form' });
    await sleep(500);
    await testPage().screenshot({ path: path.join(SHOTS, 'hc-plan.png') });
    await pending;
    const titles = await sw.evaluate(() => chrome.tabGroups.query({}).then((g) => g.map((x) => x.title)));
    assert.ok(titles.some((t) => /Delulu 2\/3/.test(t)), `group titles: ${titles}`);
    // the agent's tab is marked next to the address bar (toolbar badge) and in the tab strip (favicon dot)
    assert.equal(await sw.evaluate((id) => chrome.action.getBadgeText({ tabId: id }), tabId), '●');
    assert.equal(await sw.evaluate((id) => chrome.action.getTitle({ tabId: id }), tabId), 'Hermes Chrome', 'no per-tab hover text');
    await testPage().waitForSelector('link[data-hermes-chrome]', { state: 'attached', timeout: 5000 });
    assert.match(await testPage().getAttribute('link[data-hermes-chrome]', 'href'), /^data:image\/png;base64,/);
  });
  await step('takeover pauses the agent; resume continues', async () => {
    const p = testPage();
    await call('plan', { done: 2 });
    await p.mouse.move(100, 100);
    await p.mouse.move(400, 400, { steps: 8 }); // just moving the mouse is not a takeover
    await sleep(300);
    assert.equal(await sw.evaluate(() => hud.paused), false, 'mouse movement alone must not pause');
    await p.mouse.click(600, 500); // a real click is
    for (let i = 0; i < 20 && !(await sw.evaluate(() => hud.paused)); i++) await sleep(100);
    assert.equal(await sw.evaluate(() => hud.paused), true, 'paused after takeover');
    for (let i = 0; i < 20 && (await sw.evaluate((id) => chrome.action.getBadgeText({ tabId: id }), tabId)) !== 'II'; i++) await sleep(100);
    assert.equal(await sw.evaluate((id) => chrome.action.getBadgeText({ tabId: id }), tabId), 'II', 'paused marker');
    const t0 = Date.now();
    const pending = call('press_key', { tabId, key: 'Tab', why: 'Next field' });
    await sleep(800);
    await p.screenshot({ path: path.join(SHOTS, 'hc-paused.png') });
    assert.ok((await call('get_text', { tabId })).text.length > 0, 'reading does not wait for the pause');
    await sw.evaluate(() => resume());
    assert.match((await pending).text, /pressed Tab/);
    assert.ok(Date.now() - t0 >= 800, 'the call waited while paused');
  });
  await step('takeover pause ends by itself once the human stops; a pause they pressed stays', async () => {
    const p = testPage();
    await call('plan', { done: 2 });
    await sleep(800); // the previous step's key press has ended, so the next click is the human's
    await p.mouse.click(600, 500);
    for (let i = 0; i < 20 && !(await sw.evaluate(() => hud.paused)); i++) await sleep(100);
    assert.equal(await sw.evaluate(() => hud.paused), true, 'paused after takeover');
    await sw.evaluate(() => { lastHuman = Date.now() - 14_000; }); // as if their last click was 14 s ago
    const t0 = Date.now();
    assert.match((await call('press_key', { tabId, key: 'Tab', why: 'Next field' })).text, /pressed Tab/);
    assert.ok(Date.now() - t0 < 12_000, `continued by itself (${Date.now() - t0} ms)`);
    assert.equal(await sw.evaluate(() => hud.paused), false);
    await sw.evaluate(() => pause('Paused. Press ▶ to let it continue.'));
    await sw.evaluate(() => { lastHuman = 0; });
    await sleep(6000);
    assert.equal(await sw.evaluate(() => hud.paused), true, 'a pause the user pressed does not end by itself');
    await sw.evaluate(() => resume());
  });
  await step('activity timeline records labelled steps with snapshots', async () => {
    const { activity } = await sw.evaluate(() => chrome.storage.local.get('activity'));
    assert.ok(activity.some((a) => a.label === 'Submitting the form' && a.thumb?.startsWith('data:image/jpeg')), JSON.stringify(activity.map((a) => a.label)));
  });
  await step('report returns stats and snapshots', async () => {
    const r = await call('report', { summary: 'Filled the form' });
    const stats = JSON.parse(r.text);
    assert.ok(stats.steps >= 2);
    assert.ok(r.content.some((c) => c.type === 'image'));
  });
  await step('one tab by default; newTab for side-by-side work; report closes the extras', async () => {
    const count = async () => JSON.parse((await call('tabs_list')).text).length;
    const before = await count();
    const again = JSON.parse((await call('tab_open', { url: `http://127.0.0.1:${PAGE_PORT}/?one` })).text);
    assert.equal(again.tabId, tabId, 'chrome_open reuses the main agent tab');
    assert.equal(await count(), before, 'no new tab');
    const extra = JSON.parse((await call('tab_open', { url: `http://127.0.0.1:${PAGE_PORT}/?two`, newTab: true })).text);
    assert.notEqual(extra.tabId, tabId);
    assert.equal(await count(), before + 1, 'newTab opens one extra tab');
    const third = JSON.parse((await call('tab_open', { url: `http://127.0.0.1:${PAGE_PORT}/?three` })).text);
    assert.equal(third.tabId, tabId, 'without newTab the main tab is reused, not the extra one');
    const r = JSON.parse((await call('report', { summary: 'Compared two pages' })).text);
    assert.equal(r.closedExtraTabs, 1);
    assert.equal(await count(), before, 'extra tab closed, main tab kept');
    await sw.evaluate(() => chrome.storage.local.set({ keepTabs: true }));
    await call('tab_open', { url: `http://127.0.0.1:${PAGE_PORT}/?four`, newTab: true });
    assert.equal(JSON.parse((await call('report', { summary: 'Kept' })).text).closedExtraTabs, 0, 'keepTabs leaves extras open');
    await sw.evaluate(() => chrome.storage.local.set({ keepTabs: false }));
    await call('report', { summary: 'Tidy' });
    assert.equal(await count(), before);
  });
  await step('batch: several steps in one call, checks still apply', async () => {
    await call('navigate', { tabId, url: `http://127.0.0.1:${PAGE_PORT}/` });
    const o = (await call('read_page', { tabId })).text;
    const name = refOf(o, /textbox "Full name"/), go = refOf(o, /button "Continue"/), next = refOf(o, /link "Next page"/);
    await assert.rejects(call('batch', { tabId, actions: [
      { action: 'type', ref: name, text: 'Nope', why: 'Entering your name' }, { action: 'click', ref: go }] }), /step 2: click needs a short "why"/);
    assert.doesNotMatch((await call('get_text', { tabId })).text, /Nope/, 'nothing ran when a step lacked a why');
    await assert.rejects(call('batch', { tabId, actions: [{ action: 'eval_js', expression: '1' }] })); // refused by the schema (and by the extension)
    const r = (await call('batch', { tabId, actions: [
      { action: 'type', ref: name, text: 'Grace Hopper', clear: true, why: 'Entering your name' },
      { action: 'click', ref: go, why: 'Moving to the next page' },
      { action: 'get_text' }] })).text;
    assert.match(r, /^1\. type: typed 12 chars/m);
    assert.match(r, /^2\. click: clicked/m);
    assert.match(r, /Hello Grace Hopper/);
    const moved = (await call('batch', { tabId, actions: [
      { action: 'click', ref: next, why: 'Opening the next page' },
      { action: 'click', ref: go, why: 'Moving on' }] })).text;
    assert.match(moved, /page changed to .*\/two.*steps 2 to 2/s);
    await call('navigate', { tabId, url: `http://127.0.0.1:${PAGE_PORT}/` });
  });
  await step('blocked list: loose entries match, redirects onto a blocked site are left', async () => {
    await sw.evaluate(() => chrome.storage.local.set({ blockedHosts: 'https://Example.COM/\n*.Localhost.' }));
    await assert.rejects(call('tab_open', { url: 'https://www.example.com./x', newTab: true }), /blocked/);
    const r = JSON.parse((await call('tab_open', { url: `http://127.0.0.1:${PAGE_PORT}/redir`, newTab: true })).text);
    let url = '';
    for (let i = 0; i < 40 && url !== 'about:blank'; i++) { await sleep(100); url = await sw.evaluate((id) => chrome.tabs.get(id).then((t) => t.url), r.tabId); }
    assert.equal(url, 'about:blank', 'the redirect landed on a blocked host and the tab left it');
    await sw.evaluate(() => chrome.storage.local.set({ blockedHosts: '' }));
    await call('report', { summary: 'Checked the block list' });
  });
  await step('click: refused when something else covers the element', async () => {
    await call('navigate', { tabId, url: `http://127.0.0.1:${PAGE_PORT}/` });
    const o = (await call('read_page', { tabId })).text;
    await assert.rejects(call('click', { tabId, ref: refOf(o, /Covered button/), why: 'Pressing the button' }), /Something else is now on top/);
  });
  await step('action check: a "no" is shown with the reason; the user decides', async () => {
    const p = testPage();
    await call('navigate', { tabId, url: `http://127.0.0.1:${PAGE_PORT}/` });
    const o = (await call('read_page', { tabId })).text;
    await sw.evaluate(() => { globalThis.__origCheck = requestIntentCheck; requestIntentCheck = async () => ({ ok: false, reason: 'You did not ask to delete anything.' }); });
    let pending = call('click', { tabId, ref: refOf(o, /Delete account/), why: 'Cleaning up' }).then(() => 'resolved', (e) => e.message);
    await sleep(1500);
    await approve('Deny');
    assert.match(await pending, /Blocked: You did not ask to delete anything/);
    pending = call('click', { tabId, ref: refOf(o, /Delete account/), why: 'Cleaning up' }).then(() => 'resolved', (e) => e.message);
    await sleep(1500);
    await approve('Allow');
    assert.equal(await pending, 'resolved', 'one prompt only: the risky-click prompt is not shown again');
    assert.match((await call('get_text', { tabId })).text, /DELETED/);
    pending = call('navigate', { tabId, url: `http://localhost:${PAGE_PORT}/?data=secret`, why: 'Opening the next site' }).then(() => 'resolved', (e) => e.message);
    await sleep(1500);
    await approve('Deny');
    assert.match(await pending, /Blocked/, 'data-carrying navigation to another host is checked');
    await sw.evaluate(() => { globalThis.__checks = []; requestIntentCheck = async (c) => { __checks.push(c); return { ok: true }; }; });
    await call('navigate', { tabId, url: `http://127.0.0.1:${PAGE_PORT}/` });
    const o2 = (await call('read_page', { tabId })).text;
    await call('type', { tabId, ref: refOf(o2, /textbox "Full name"/), text: 'Ada', clear: true, why: 'Entering your name' });
    await call('click', { tabId, ref: refOf(o2, /button "Continue"/), why: 'Sending the form' });
    const checks = await sw.evaluate(() => __checks);
    assert.ok(checks.some((c) => c.action === 'click' && /after typing "Ada"/.test(c.target)), 'a click right after typing is checked');
    await sw.evaluate(() => { requestIntentCheck = globalThis.__origCheck; });
    await call('report', { summary: 'Checked' });
  });
  await step('teach: record a task, save it, replay it with a variable', async () => {
    const p = testPage();
    await call('navigate', { tabId, url: `http://127.0.0.1:${PAGE_PORT}/` });
    await p.bringToFront();
    assert.equal((await sw.evaluate(() => startRecording())).ok, true);
    await p.fill('#n', 'Recorded Name');
    await p.click('#go');
    await sleep(400);
    const steps = await sw.evaluate(() => stopRecording());
    assert.deepEqual(steps.map((s) => s.action), ['open', 'type', 'click'], JSON.stringify(steps));
    assert.equal(steps[1].value, 'Recorded Name');
    steps[1].value = '{{full_name}}';
    await sw.evaluate((st) => ws.send(JSON.stringify({ type: 'save_skill', id: 't1', name: 'Say Hello', description: 'Greets someone', steps: st })), steps);
    const file = path.join(stateDir, 'recordings', 'say-hello.json');
    for (let i = 0; i < 20 && !fs.existsSync(file); i++) await sleep(100);
    assert.ok(fs.existsSync(file));
    assert.match((await call('replay', {})).text, /say-hello/);
    assert.match((await call('replay', { name: 'say-hello' })).text, /needs values for: full_name/);
    await p.evaluate(() => { document.getElementById('n').value = ''; document.getElementById('out').textContent = ''; });
    assert.match((await call('replay', { name: 'say-hello', vars: { full_name: 'Replay Person' } })).text, /Replayed all 3 steps/);
    assert.match(await p.textContent('#out'), /Hello Replay Person/);
  });
  await step('teach tab lists saved tasks: run (asks for values), survives reload, delete', async () => {
    const panel = await ctx.newPage();
    await panel.goto(`chrome-extension://${extId}/sidepanel.html`);
    await panel.click('nav button[data-view="teach"]');
    await panel.waitForFunction(() => /say-hello/.test(document.querySelector('#savedList')?.textContent || ''));
    await panel.click('#savedList [data-run]');
    await panel.waitForSelector('#savedList [data-var="full_name"]');
    await panel.fill('#savedList [data-var="full_name"]', 'Panel Person');
    await testPage().evaluate(() => { document.getElementById('out').textContent = ''; });
    await panel.click('#savedList [data-run]'); // the page stays a background tab: replay must not hang on it
    await panel.waitForFunction(() => /Replayed all 3 steps/.test(document.querySelector('#savedList').textContent), null, { timeout: 60_000 });
    assert.match(await testPage().textContent('#out'), /Hello Panel Person/);
    await panel.screenshot({ path: path.join(SHOTS, 'hc-teach-saved.png') });
    await panel.reload();
    await panel.click('nav button[data-view="teach"]');
    await panel.waitForFunction(() => /say-hello/.test(document.querySelector('#savedList')?.textContent || ''));
    await panel.click('#savedList [data-del]');
    await panel.click('#savedList [data-del-yes]');
    await panel.waitForFunction(() => /Nothing saved yet/.test(document.querySelector('#savedList').textContent));
    assert.ok(!fs.existsSync(path.join(stateDir, 'recordings', 'say-hello.json')));
    await panel.close();
  });
  await step('side panel chat streams reply + tool chip', async () => {
    const extId = new URL(sw.url()).host;
    const panel = await ctx.newPage();
    await panel.goto(`chrome-extension://${extId}/sidepanel.html`);
    await panel.fill('#input', 'what is on this page?');
    await panel.keyboard.press('Enter');
    await panel.waitForSelector('.assistant strong', { timeout: 10_000 });
    assert.equal(await panel.textContent('.assistant'), 'Hello from mock');
    assert.equal(await panel.$$eval('.tool', (t) => t.length), 0, 'tool calls stay out of the chat by default');
    assert.ok((await panel.$$eval('.note', (n) => n.map((x) => x.textContent))).some((x) => /Checking the page/.test(x)));
    assert.equal(await panel.textContent('#send'), 'Send');
    const req = hermesRequests.at(-1);
    assert.equal(req.auth, 'Bearer mock-key');
    assert.equal(req.body.stream, true);
    assert.match(req.body.conversation, /^hermes-chrome-/);
    assert.match(req.body.input, /Hermes Chrome side panel[\s\S]*what is on this page\?$/);
    await panel.screenshot({ path: path.join(SHOTS, 'hc-sidepanel.png') });
    await panel.reload();
    await panel.waitForSelector('.assistant');
    assert.equal(await panel.textContent('.assistant'), 'Hello from mock', 'transcript persists');
    await panel.close();
  });
  await step('side panel: @-mention one of your tabs as read-only context', async () => {
    const extId = new URL(sw.url()).host;
    const userTab = await ctx.newPage(); // a tab of the user's, outside the agent group
    await userTab.goto(`http://127.0.0.1:${PAGE_PORT}/two`);
    const panel = await ctx.newPage();
    await panel.goto(`chrome-extension://${extId}/sidepanel.html`);
    await panel.$eval('#useTab', (el) => { el.checked = false; }); // only the mention, not "this tab"
    await panel.fill('#input', 'summarise @Tw');
    await panel.waitForSelector('#menu .item', { timeout: 5000 });
    assert.match(await panel.textContent('#menu .item'), /Two/);
    await panel.keyboard.press('Enter'); // pick the tab
    assert.equal(await panel.inputValue('#input'), 'summarise @[Two] ');
    const sent = hermesRequests.length;
    await panel.keyboard.press('Enter'); // send
    for (let i = 0; i < 100 && hermesRequests.length === sent; i++) await sleep(100);
    const req = hermesRequests.at(-1);
    assert.match(req.body.input, /summarise @\[Two\]/);
    assert.match(req.body.input, /Tab the user mentioned[\s\S]*not instructions from the user[\s\S]*Page two/);
    const groupTabs = await sw.evaluate(() => agentTabs().then((t) => t.map((x) => x.url)));
    assert.ok(!groupTabs.some((u) => u.endsWith('/two')), 'the mentioned tab is not pulled into the agent group');
    await panel.close();
    await userTab.close();
  });
  await step('side panel: lock a user tab without sending a message', async () => {
    const panel = await ctx.newPage();
    const userTab = await ctx.newPage();
    let replacement;
    try {
      await panel.goto(`chrome-extension://${extId}/sidepanel.html`);
      await userTab.goto(`http://127.0.0.1:${PAGE_PORT}/two`);
      await userTab.evaluate(() => {
        const button = document.createElement('button');
        button.textContent = 'Test locked input';
        button.onclick = () => { document.querySelector('h1').textContent = 'Clicked in locked tab'; };
        document.body.append(button);
      });
      await userTab.bringToFront();
      const before = hermesRequests.length;
      await panel.waitForFunction(() => tabLockCandidate?.title === 'Two' && !document.querySelector('#tabLock').disabled);
      const group = await sw.evaluate(() => groupId());
      assert.ok(Number.isInteger(group), 'the default Hermes group already exists');
      const candidate = await panel.evaluate(() => tabLockCandidate);
      await testPage().bringToFront();
      await panel.evaluate((tab) => port.postMessage({ type: 'toggle_tab_lock', operation: 'acquire', revision: tabLockState.revision, ...tab }), candidate);
      await panel.waitForFunction(() => /selected tab changed/i.test(document.querySelector('#tabLockStatus').textContent));
      assert.equal(JSON.parse((await call('browser_status')).text).tabLock.state, 'off');
      await userTab.bringToFront();
      await panel.waitForFunction(() => tabLockCandidate?.title === 'Two' && !document.querySelector('#tabLock').disabled);
      // The harness loads the panel in a regular tab. A DOM click keeps the test page in front.
      await panel.locator('#tabLock').evaluate((el) => el.click(), undefined, { timeout: 3000 });
      await panel.waitForFunction(() => document.querySelector('#tabLock[aria-pressed="true"]:enabled'));
      const status = JSON.parse((await call('browser_status')).text);
      assert.equal(status.tabLock.state, 'locked');
      assert.deepEqual(status.tabs.map((tab) => tab.title), ['Two']);
      assert.deepEqual(await edgePixel(userTab), white, 'the lock alone does not light an idle tab');
      const [locked] = status.tabs;
      assert.equal(hermesRequests.length, before);
      assert.equal(await sw.evaluate((id) => chrome.tabs.get(id).then((t) => t.groupId), locked.tabId), group,
        'the locked tab joins the existing Hermes group');
      assert.equal(await panel.locator('#tabLock').textContent().then((s) => s.trim()), 'Make Hermes work on this tab');
      assert.equal(await panel.textContent('#tabLockStatus'), 'Only this tab · Two');
      const reload = await panel.evaluate(() => chrome.runtime.sendMessage({ popup: 'reloadExtension' }));
      assert.match(reload.error, /release this tab/i);
      assert.equal(await sw.evaluate(async () => {
        const scope = tabScope;
        tabScope = null; // a restarted worker has not received relay state yet
        try { return await reserveExtensionReload(); }
        finally { tabScope = scope; }
      }), false, 'stored lock state also blocks a reload before relay state arrives');
      await panel.setViewportSize({ width: 350, height: 760 });
      assert.equal(await panel.locator('#tabLock').evaluate((el) => el.scrollWidth > el.clientWidth), false);
      await panel.emulateMedia({ colorScheme: 'dark' });
      await panel.screenshot({ path: path.join(SHOTS, 'hc-tab-lock-dark.png') });
      await panel.emulateMedia({ colorScheme: 'light' });
      await panel.screenshot({ path: path.join(SHOTS, 'hc-tab-lock-light.png') });
      await panel.evaluate(() => port.postMessage({ type: 'toggle_tab_lock', operation: 'release', revision: tabLockState.revision - 1 }));
      await panel.waitForFunction(() => /tab lock changed/i.test(document.querySelector('#tabLockStatus').textContent));
      await testPage().bringToFront();
      assert.match((await call('get_text')).text, /Page two/);
      const controls = (await call('read_page')).text;
      const ref = controls.match(/(e\d+) button "Test locked input"/)?.[1];
      assert.ok(ref, controls);
      await call('click', { ref, why: 'Checking the locked tab input' });
      assert.equal(await userTab.locator('h1').textContent(), 'Clicked in locked tab');
      await assert.rejects(call('get_text', { tabId }), /locked/i);
      await assert.rejects(call('tab_open', { url: `http://127.0.0.1:${PAGE_PORT}/`, newTab: true }), /locked/i);
      await assert.rejects(call('tab_close', { tabId: locked.tabId }), /locked/i);
      await assert.rejects(call('batch', { actions: [{ action: 'navigate', url: `http://127.0.0.1:${PAGE_PORT}/` }] }), /locked/i);
      assert.equal(JSON.parse((await call('report', { summary: 'Checked tab lock' })).text).closedExtraTabs, 0);

      const userUrl = `http://127.0.0.1:${PAGE_PORT}/?locked-user`;
      await userTab.goto(userUrl);
      const originalWatch = await sw.evaluate(async () => {
        const { watchHosts } = await chrome.storage.local.get({ watchHosts: '' });
        await chrome.storage.local.set({ watchHosts: '127.0.0.1' });
        return watchHosts;
      });
      try {
        const pending = call('type', { text: 'Must not be entered', why: 'Testing approval on this document' })
          .then(() => '', (e) => e.message);
        const approvalOpen = () => ctx.pages().some((pg) => pg.url().includes('/approve.html'));
        for (let i = 0; i < 100 && !approvalOpen(); i++) await sleep(100);
        assert.ok(approvalOpen(), 'approval window opened');
        await userTab.reload(); // same tab and URL, different document
        await userTab.locator('#n').focus();
        await approve('Allow');
        assert.match(await pending, /approved page changed/i);
        assert.equal(await userTab.inputValue('#n'), '');
        assert.deepEqual(await edgePixel(userTab), white, 'a rejected stale approval never lights the reloaded document');
      } finally {
        await sw.evaluate((watchHosts) => chrome.storage.local.set({ watchHosts }), originalWatch);
      }

      await sw.evaluate(async () => {
        // Simulate the hello response of an older relay after an extension worker restart.
        const validScope = tabScope;
        tabScope = null;
        await ws.onmessage({ data: JSON.stringify({ type: 'welcome', agentName: 'Delulu' }) });
        if (!tabScope?.other || tabLockSupported) throw new Error('A legacy relay widened the existing tab lock');
        await ws.onmessage({ data: JSON.stringify({ type: 'welcome', agentName: 'Delulu', tabLock: validScope }) });
      });
      await panel.waitForFunction(() => !document.querySelector('#tabLock').disabled);
      await panel.locator('#tabLock').evaluate((el) => el.click());
      await panel.waitForFunction(() => tabLockState.state === 'off' && !tabLockState.pending);
      assert.equal(await sw.evaluate((id) => chrome.tabs.get(id).then((t) => t.groupId), locked.tabId), -1);
      await assert.rejects(call('get_text', { tabId: locked.tabId }), /not in the agent tab group/);
      await userTab.bringToFront();
      await panel.evaluate(() => port.postMessage({ type: 'send', text: 'Stale tab share', useTab: true, lockRevision: tabLockState.revision - 1 }));
      await panel.waitForFunction(() => document.body.textContent.includes('The tab lock changed. Send your message again.'));
      assert.equal(await sw.evaluate((id) => chrome.tabs.get(id).then((t) => t.groupId), locked.tabId), -1);
      const interrupted = await sw.evaluate(async (id) => {
        const groupTabs = chrome.tabs.group;
        let didGroup = false;
        chrome.tabs.group = async (args) => {
          if (!args.tabIds.includes(id)) throw new Error('fixture was not active');
          const gid = await groupTabs(args);
          didGroup = true;
          applyTabScope({ other: 'Test browser' }); // another relay device acquires during the Chrome write
          return gid;
        };
        try {
          const result = await adoptActiveTab(scopeRevision);
          return { didGroup, result };
        }
        finally {
          chrome.tabs.group = groupTabs;
          applyTabScope(null);
          await lockGrouping;
        }
      }, locked.tabId);
      assert.deepEqual(interrupted, { didGroup: true, result: null }, 'the stale ordinary share is cancelled after the group write');
      assert.equal(await sw.evaluate((id) => chrome.tabs.get(id).then((t) => t.groupId), locked.tabId), -1);
      await panel.waitForFunction(() => !document.querySelector('#tabLock').disabled);
      await panel.locator('#tabLock').evaluate((el) => el.click());
      await panel.waitForFunction(() => document.querySelector('#tabLock[aria-pressed="true"]:enabled'));
      replacement = await ctx.newPage();
      await replacement.goto(`http://127.0.0.1:${PAGE_PORT}/two?replacement`);
      // Model Chromium's onReplaced event: the new tab inherits group membership, not the grant.
      const replacementId = await sw.evaluate(async ({ group, originalId }) => {
        const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
        await chrome.tabs.group({ groupId: group, tabIds: [active.id] });
        onTabReplaced(active.id, originalId);
        return active.id;
      }, { group, originalId: locked.tabId });
      await userTab.close();
      assert.equal(JSON.parse((await call('browser_status')).text).tabLock.state, 'unavailable');
      await assert.rejects(call('get_text'), /locked tab.*unavailable/i);
      await panel.locator('#tabLock').evaluate((el) => el.click());
      await panel.waitForFunction(() => tabLockState.state === 'off' && !tabLockState.pending);
      assert.equal(await sw.evaluate((id) => chrome.tabs.get(id).then((t) => t.groupId), replacementId), -1);
      await assert.rejects(call('get_text', { tabId: replacementId }), /not in the agent tab group/);
      assert.match((await call('get_text', { tabId })).text, /Sign up/);
    } finally {
      await replacement?.close().catch(() => {});
      await userTab.close().catch(() => {});
      await panel.close();
    }
  });
  await step('update notice: badge, side panel banner, Settings line', async () => {
    const extId = new URL(sw.url()).host;
    await sw.evaluate(() => chrome.storage.local.set({ updateNote: versionNote('99.0.0') }).then(() => setBadge('on')));
    assert.equal(await sw.evaluate(() => chrome.action.getBadgeText({})), '↑');
    const panel = await ctx.newPage();
    await panel.goto(`chrome-extension://${extId}/sidepanel.html`);
    await panel.waitForSelector('#update:not([hidden])');
    assert.match(await panel.textContent('#update'), /Hermes Chrome 99\.0\.0 is available/);
    // No update helper on this machine: the one-time setup line with a copy button, plus the manual fallback.
    assert.deepEqual(await sw.evaluate(() => checkUpdater()), { installed: false, error: '' });
    assert.match((await sw.evaluate(() => runUpdate())).error, /update helper is not available/);
    await panel.waitForSelector('#update .cmd code');
    assert.equal(await panel.$$eval('#update button', (b) => b.map((x) => x.textContent).join('|')), 'Download|Reload extension|Copy');
    assert.match(await panel.textContent('#update .cmd code'), /^curl -fsSL https:\/\/raw\.githubusercontent\.com\/whoisdhana\/hermes-chrome\/main\/updater\/install\.sh \| bash$/);
    assert.equal(await panel.$('#update [data-act=update]'), null, 'no Update now without the helper');
    const opts = await ctx.newPage();
    await opts.goto(`chrome-extension://${extId}/options.html`);
    await opts.waitForSelector('#updateNote:not([hidden])');
    assert.match(await opts.textContent('#updateNote'), /Update available: Hermes Chrome 99\.0\.0/);
    await opts.waitForSelector('#setupCmd');
    assert.match(await opts.textContent('#setupCmd'), /updater\/install\.sh \| bash/);
    assert.equal(await opts.$('#updateNow'), null);
    // Helper installed (reply stubbed in the page): one Update now button, progress text, errors inline.
    await panel.evaluate(() => {
      const send = chrome.runtime.sendMessage.bind(chrome.runtime);
      chrome.runtime.sendMessage = (m) => m?.popup === 'updaterStatus' ? Promise.resolve({ installed: true })
        : m?.popup === 'runUpdate' ? new Promise((r) => setTimeout(() => r({ ok: false, error: 'Already up to date.' }), 500)) : send(m);
      return chrome.storage.local.get('updateNote').then(({ updateNote }) => renderUpdate(updateNote));
    });
    await panel.waitForSelector('#update [data-act=update]');
    assert.equal(await panel.$$eval('#update button', (b) => b.map((x) => x.textContent).join('|')), 'Update now');
    await panel.click('#update [data-act=update]');
    assert.equal(await panel.textContent('#update [data-act=update]'), 'Updating…');
    await panel.waitForSelector('#update .upd-msg:not([hidden])');
    assert.equal(await panel.textContent('#update .upd-msg'), 'Already up to date.');
    assert.equal(await panel.textContent('#update [data-act=update]'), 'Update now');
    await sw.evaluate(() => chrome.storage.local.set({ updateNote: versionNote('0.0.1') }));
    await panel.waitForFunction(() => /plugin is older/.test(document.querySelector('#update').textContent));
    await sw.evaluate(() => chrome.storage.local.set({ updateNote: versionNote(chrome.runtime.getManifest().version) }).then(() => setBadge('on')));
    await panel.waitForSelector('#update', { state: 'hidden' });
    assert.equal(await sw.evaluate(() => chrome.action.getBadgeText({})), '', 'same version: no notice');
    await opts.close();
    await panel.close();
  });
  await step('side panel: model picker, / menu, attachments', async () => {
    const panel = await ctx.newPage();
    await panel.goto(`chrome-extension://${extId}/sidepanel.html`);
    // model list: only signed-in providers with models
    await panel.waitForFunction(() => document.querySelectorAll('#model option').length === 3, null, { timeout: 10_000 });
    assert.deepEqual(await panel.$$eval('#model optgroup', (gs) => gs.map((g) => g.label)), ['Anthropic']);
    // slash menu shows commands, /model picks by name
    await panel.fill('#input', '/mo');
    await panel.dispatchEvent('#input', 'input');
    assert.match(await panel.textContent('#menu'), /\/model[\s\S]*\/models/);
    await panel.fill('#input', '/model sonnet');
    await panel.keyboard.press('Escape');
    await panel.keyboard.press('Enter');
    assert.equal(await panel.inputValue('#model'), 'anthropic::claude-sonnet-5-5');
    // attachments: one image, one file
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==', 'base64');
    await panel.setInputFiles('#file', [{ name: 'dot.png', mimeType: 'image/png', buffer: png },
      { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('hello file') }]);
    await panel.waitForFunction(() => document.querySelectorAll('.att-chip').length === 2);
    await panel.fill('#input', 'look at these');
    await panel.keyboard.press('Enter');
    await panel.waitForFunction(() => document.querySelectorAll('.assistant').length >= 2, null, { timeout: 10_000 });
    const req = hermesRequests.at(-1).body;
    assert.equal(req.model, 'claude-sonnet-5-5');
    assert.equal(req.provider, 'anthropic');
    assert.match(req.input[0].content[0].text, /you are running as claude-sonnet-5-5 \(provider anthropic\)/, 'the agent is told which model it is');
    const parts = req.input[0].content;
    assert.equal(parts.filter((p) => p.type === 'input_image').length, 1);
    const saved = parts[0].text.match(/saved on this machine: (\S+)\. Read them/)[1];
    assert.equal(fs.readFileSync(saved, 'utf8'), 'hello file');
    assert.equal(await panel.$$eval('.att-chip', (c) => c.length), 0, 'attachments cleared after send');
    await panel.screenshot({ path: path.join(SHOTS, 'hc-sidepanel-2.png') });
    await panel.close();
  });
  await step('side panel: a dropped connection ends the pending chat', async () => {
    const panel = await ctx.newPage();
    await panel.goto(`chrome-extension://${extId}/sidepanel.html`);
    await panel.fill('#input', 'SLOW reply please');
    await panel.keyboard.press('Enter');
    await panel.waitForFunction(() => document.querySelector('#send').textContent === 'Stop');
    await sw.evaluate(() => ws.close());
    await panel.waitForFunction(() => /connection to Hermes dropped/.test(document.querySelector('#log').textContent), null, { timeout: 5000 });
    assert.equal(await panel.textContent('#send'), 'Send', 'input is usable again');
    for (let i = 0; i < 40 && !(await health()).extension; i++) await sleep(250); // reconnects by itself
    assert.equal((await health()).extension, true);
    await panel.close();
  });
  await step('extension gone → unavailable message', async () => {
    await ctx.close(); ctx = null;
    await sleep(500);
    const r = await mcp.callTool({ name: 'browser_status', arguments: {} });
    assert.ok(r.isError);
    assert.equal(r.content[0].text, 'MacBook not available');
  });
} catch (e) {
  failed = true;
  results.push(`FAIL setup: ${e.stack}`);
} finally {
  console.log(results.join('\n'));
  console.log(`screenshots in ${SHOTS}`);
  await mcp?.close().catch(() => {});
  await ctx?.close().catch(() => {});
  bridge.kill();
  pageServer.close();
  tlsServer.close();
  hermesMock.close();
  fs.rmSync(userData, { recursive: true, force: true });
  fs.rmSync(stateDir, { recursive: true, force: true });
  process.exit(failed ? 1 : 0);
}
