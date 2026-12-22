// Unit-based live limit, proxy hop count and the saved-results cap (addition v2), via the real request handler.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Readable, Writable } from 'node:stream';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const KEY = 'units-test-key-never-exposed';
const PASSCODE = 'limits-passcode';
const SECRET = 'limits-session-secret';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jYU4AAAAASUVORK5CYII=', 'base64');
const NAIL = { colors: Object.fromEntries(['thumb', 'index', 'middle', 'ring', 'little'].map(finger => [finger, '#112233'])) };
const MIB = 1024 * 1024;
const MARKER = 'not-the-provider';
// Hosts the tests route to the fake provider. Anything else answers with MARKER and must never be fetched.
const ROUTED = new Set(['yce-us.s3-accelerate.amazonaws.com', 'cdn.makeupar.com', 'a.example-cdn.test']);
const BIG = Buffer.concat([PNG, Buffer.alloc(21 * MIB - PNG.length)]);

class MemoryResponse extends Writable {
  constructor() { super(); this.headers = new Map(); this.chunks = []; this.statusCode = 200; this.headersSent = false; }
  setHeader(name, value) { this.headers.set(name.toLowerCase(), value); }
  writeHead(status, headers = {}) {
    this.statusCode = status; this.headersSent = true;
    for (const [name, value] of Object.entries(headers)) this.setHeader(name, value);
    return this;
  }
  _write(chunk, encoding, done) { this.chunks.push(Buffer.from(chunk)); done(); }
}

async function dispatch(server, value, options = {}) {
  const url = new URL(value);
  const req = Readable.from(options.body === undefined ? [] : [Buffer.from(options.body)]);
  req.method = options.method ?? 'GET';
  req.url = `${url.pathname}${url.search}`;
  req.headers = { host: url.host, ...Object.fromEntries(new Headers(options.headers)) };
  req.socket = { encrypted: false, ...(options.remote ? { remoteAddress: options.remote } : {}) };
  const res = new MemoryResponse();
  const finished = new Promise((done, reject) => { res.once('finish', done); res.once('error', reject); });
  server.emit('request', req, res);
  await finished;
  return new Response(Buffer.concat(res.chunks), { status: res.statusCode, headers: Object.fromEntries(res.headers) });
}

// Generic fake provider: any file endpoint, any task endpoint. `state` steers upload URLs, results and holding.
function provider() {
  const base = 'http://127.0.0.1:12345';
  const tasks = new Map();
  let files = 0;
  const state = { hold: false, release: false, uploadUrl: null, results: null };
  const server = http.createServer(async (req, res) => {
    for await (const chunk of req) void chunk;
    const path = new URL(req.url, base).pathname;
    const json = (status, value) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
    if (req.method === 'POST' && /^\/s2s\/v2\.0\/.*file$/.test(path)) {
      json(200, { status: 200, data: { files: [{ file_id: `file-${++files}`, requests: [{ url: state.uploadUrl ?? `${base}/upload`, method: 'PUT', headers: {} }] }] } });
    } else if (req.method === 'PUT') {
      res.writeHead(200); res.end();
    } else if (req.method === 'POST' && path.startsWith('/s2s/v2.0/task/')) {
      const id = `task-${tasks.size + 1}`;
      tasks.set(id, { polls: 0 });
      json(200, { status: 200, data: { task_id: id } });
    } else if (req.method === 'GET' && path.startsWith('/s2s/v2.0/task/')) {
      const id = path.split('/').at(-1), task = tasks.get(id);
      task.polls++;
      const running = state.hold ? !state.release : task.polls < 2;
      if (running) { json(200, { status: 200, data: { task_status: 'running' } }); return; }
      json(200, { status: 200, data: { task_status: 'success', results: state.results ? state.results(id) : { url: `${base}/result/${id}.png` } } });
    } else if (req.method === 'GET' && path.startsWith('/big/')) {
      res.writeHead(200, { 'Content-Type': 'image/png' }); res.end(BIG);
    } else if (req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'image/png' }); res.end(PNG);
    } else json(500, { error: 'unexpected route' });
  });
  return { base, tasks, state, fetch: (url, options) => dispatch(server, url, options) };
}

async function fixture(t, { env = {}, mode = 'live', usage, pollOptions = {} } = {}) {
  const parent = join(ROOT, '.test-work');
  await mkdir(parent, { recursive: true });
  const workspace = await mkdtemp(join(parent, 'units-'));
  const appDir = join(workspace, 'app'), dataDir = join(workspace, 'data');
  await mkdir(appDir);
  await Promise.all(['server.mjs', 'lib', 'public'].map(name => cp(join(ROOT, name), join(appDir, name), { recursive: true })));
  if (usage) { await mkdir(dataDir, { recursive: true }); await writeFile(join(dataDir, 'usage.jsonl'), usage); }
  const { createApplication } = await import(pathToFileURL(join(appDir, 'server.mjs')).href);
  const fake = provider();
  const fetched = [];
  const fetchImpl = async (url, options) => {
    const value = String(url);
    fetched.push(value);
    if (value.startsWith(`${fake.base}/`)) return fake.fetch(value, options);
    const parsed = new URL(value);
    if (parsed.protocol === 'https:' && ROUTED.has(parsed.hostname) && !parsed.port) return fake.fetch(`${fake.base}${parsed.pathname}`, options);
    return new Response(Buffer.from(MARKER), { status: 200, headers: { 'Content-Type': 'text/plain' } });
  };
  const fullEnv = { MODE: mode, APP_PASSCODE: PASSCODE, SESSION_SECRET: SECRET, DATA_DIR: dataDir,
    YOUCAM_API_KEY: KEY, YOUCAM_BASE_URL: fake.base, ...env };
  const start = () => createApplication(fullEnv, { fetchImpl,
    pollOptions: { initialDelayMs: 5, maxDelayMs: 10, timeoutMs: 20_000, ...pollOptions } });
  const app = await start();
  t.after(async () => {
    fake.state.release = true;
    await app.close().catch(error => { if (error.code !== 'ERR_SERVER_NOT_RUNNING') throw error; });
    await rm(workspace, { recursive: true, force: true });
  });
  async function request(path, { cookie, json, remote, ...options } = {}) {
    const response = await dispatch(app.server, `http://127.0.0.1:23456${path}`, {
      ...options, remote,
      headers: { ...(cookie ? { Cookie: cookie } : {}), ...(json ? { 'Content-Type': 'application/json' } : {}), ...options.headers },
      ...(json ? { body: JSON.stringify(json) } : {}),
    });
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.equal(bytes.includes(Buffer.from(KEY)), false, 'An application response contained the API key');
    return { status: response.status, headers: response.headers, value: response.headers.get('content-type')?.includes('application/json') ? JSON.parse(bytes.toString()) : null };
  }
  return { app, fake, fetched, dataDir, request, start, fullEnv, createApplication };
}

const attempt = (f, passcode, extra = {}) => f.request('/login', { method: 'POST', json: { passcode }, ...extra });
async function login(f, extra = {}) {
  const response = await attempt(f, PASSCODE, extra);
  assert.equal(response.status, 200);
  return response.headers.get('set-cookie').split(';')[0];
}
async function upload(f, cookie, body = PNG) {
  return f.request('/api/uploads', { method: 'POST', cookie, headers: { 'Content-Type': 'image/png' }, body });
}
async function uploadId(f, cookie) { const r = await upload(f, cookie); assert.equal(r.status, 201); return r.value.uploadId; }
const submit = (f, cookie, id) => f.request('/api/tasks', { method: 'POST', cookie, json: { feature: 'nail', uploadId: id, options: NAIL } });
async function waitFor(check, message, ms = 10_000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) { const result = await check(); if (result) return result; await delay(5); }
  assert.fail(message);
}
const finished = (f, cookie, id) => waitFor(async () => {
  const r = await f.request(`/api/tasks/${id}`, { cookie });
  return ['success', 'error'].includes(r.value?.status) && r.value;
}, 'task did not finish');
function retryAfter(response) {
  const value = Number(response.headers.get('retry-after'));
  assert.equal(Number.isInteger(value) && value >= 1, true, '429 must carry Retry-After in whole seconds');
  return value;
}

const facial = (f, cookie, id) => f.request('/api/tasks', { method: 'POST', cookie, json: { feature: 'facial-color-tones', uploadId: id, options: {} } });
const usageLine = (time, units) => `${JSON.stringify({ time: new Date(time).toISOString(), feature: units === 20 || units === null ? 'facial-color-tones' : 'nail', estimatedUnits: units, status: 'success' })}\n`;

// --- Proxy hops -------------------------------------------------------------------------------

test('with two trusted hops the next-to-last forwarded entry identifies the client', async t => {
  const f = await fixture(t, { env: { TRUST_PROXY: '1', TRUST_PROXY_HOPS: '2' } });
  const statuses = [];
  for (let i = 0; i < 11; i++) {
    statuses.push((await attempt(f, `wrong-${i}`, { headers: { 'X-Forwarded-For': `203.0.113.${i + 1}, 192.0.2.7, 198.18.0.1` } })).status);
  }
  assert.deepEqual(statuses, [...Array(10).fill(401), 429]);
  await login(f, { headers: { 'X-Forwarded-For': '192.0.2.8, 198.18.0.1' } });
});

test('with two trusted hops a single forwarded entry is used as the client', async t => {
  const f = await fixture(t, { env: { TRUST_PROXY: '1', TRUST_PROXY_HOPS: '2' } });
  const statuses = [];
  for (let i = 0; i < 11; i++) statuses.push((await attempt(f, 'wrong', { headers: { 'X-Forwarded-For': '192.0.2.9' } })).status);
  assert.deepEqual(statuses, [...Array(10).fill(401), 429]);
  await login(f, { headers: { 'X-Forwarded-For': '192.0.2.10' } });
});

test('an invalid TRUST_PROXY_HOPS stops the server from starting', async t => {
  const f = await fixture(t);
  for (const value of ['0', '-1', '1.5', 'abc']) {
    await assert.rejects(() => f.createApplication({ ...f.fullEnv, DATA_DIR: join(dirname(f.dataDir), `bad-hops-${value.length}`), TRUST_PROXY: '1', TRUST_PROXY_HOPS: value }),
      /TRUST_PROXY_HOPS/, value);
  }
});

// --- Live units -------------------------------------------------------------------------------

test('the default unit limit admits five 20-unit tasks and refuses the sixth', async t => {
  const f = await fixture(t);
  f.fake.state.hold = true;
  const cookie = await login(f), id = await uploadId(f, cookie);
  const statuses = [];
  for (let i = 0; i < 6; i++) {
    const response = await facial(f, cookie, id);
    statuses.push(response.status);
    if (i === 5) assert.match(response.value.error, /unit/i);
  }
  assert.deepEqual(statuses, [202, 202, 202, 202, 202, 429]);
  assert.equal((await submit(f, cookie, id)).status, 429, 'a 1-unit task does not fit either');
  f.fake.state.release = true;
});

test('units, not task counts, decide the live unit limit', async t => {
  const f = await fixture(t, { env: { LIVE_UNIT_LIMIT: '21' } });
  f.fake.state.hold = true;
  const cookie = await login(f), id = await uploadId(f, cookie);
  assert.equal((await facial(f, cookie, id)).status, 202);
  assert.equal((await submit(f, cookie, id)).status, 202);
  const refused = await submit(f, cookie, id);
  assert.equal(refused.status, 429);
  assert.equal(refused.headers.get('retry-after'), '60');
  assert.match(refused.value.error, /unit/i);
  f.fake.state.release = true;
});

test('a ColorWay is refused when its units do not fit', async t => {
  const f = await fixture(t, { env: { LIVE_UNIT_LIMIT: '3' } });
  f.fake.state.hold = true;
  const cookie = await login(f), id = await uploadId(f, cookie);
  assert.equal((await submit(f, cookie, id)).status, 202);
  assert.equal((await submit(f, cookie, id)).status, 202);
  const both = await f.request('/api/colorways', { method: 'POST', cookie, json: { color: '#C8102E', surfaces: { nail: { uploadId: id }, lip: { uploadId: id } } } });
  assert.equal(both.status, 429);
  const one = await f.request('/api/colorways', { method: 'POST', cookie, json: { color: '#C8102E', surfaces: { nail: { uploadId: id } } } });
  assert.equal(one.status, 202);
  f.fake.state.release = true;
});

test('completed live usage counts during a write interruption and is saved on recovery', async t => {
  const f = await fixture(t, { env: { LIVE_UNIT_LIMIT: '21', LIVE_TASK_LIMIT: '2' } });
  const cookie = await login(f), id = await uploadId(f, cookie);
  const usagePath = join(f.dataDir, 'usage.jsonl');
  await mkdir(usagePath);
  const first = await facial(f, cookie, id);
  assert.equal(first.status, 202);
  assert.match((await finished(f, cookie, first.value.id)).error, /usage log/i);
  assert.equal((await f.request('/api/usage', { cookie })).value.estimatedUnits, 20);
  const refused = await facial(f, cookie, id);
  assert.equal(refused.status, 429);
  assert.match(refused.value.error, /unit/i);

  await rm(usagePath, { recursive: true });
  const second = await submit(f, cookie, id);
  assert.equal(second.status, 202);
  assert.equal((await finished(f, cookie, second.value.id)).status, 'success');
  const exhausted = await submit(f, cookie, id);
  assert.equal(exhausted.status, 429);
  assert.match(exhausted.value.error, /task limit/i);
  const rows = (await readFile(usagePath, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(rows.map(row => row.estimatedUnits), [20, 1]);
  assert.equal((await f.request('/api/usage', { cookie })).value.estimatedUnits, 21);
});

test('recorded units within a day count, older ones do not, and unknown units count as 20', async t => {
  const now = Date.now();
  const recent = await fixture(t, { env: { LIVE_UNIT_LIMIT: '20' }, usage: usageLine(now - 60_000, 20) });
  let cookie = await login(recent);
  assert.equal((await submit(recent, cookie, await uploadId(recent, cookie))).status, 429);
  const unknown = await fixture(t, { env: { LIVE_UNIT_LIMIT: '20' }, usage: usageLine(now - 60_000, null) });
  cookie = await login(unknown);
  assert.equal((await submit(unknown, cookie, await uploadId(unknown, cookie))).status, 429);
  const old = await fixture(t, { env: { LIVE_UNIT_LIMIT: '20' }, usage: usageLine(now - 25 * 3600_000, 20) });
  cookie = await login(old);
  assert.equal((await submit(old, cookie, await uploadId(old, cookie))).status, 202);
});

test('an invalid LIVE_UNIT_LIMIT stops the server from starting', async t => {
  const f = await fixture(t);
  for (const value of ['0', '-5', '2.5', 'abc']) {
    await assert.rejects(() => f.createApplication({ ...f.fullEnv, DATA_DIR: join(dirname(f.dataDir), `bad-units-${value.length}`), LIVE_UNIT_LIMIT: value }),
      /LIVE_UNIT_LIMIT/, value);
  }
});

test('mock mode has no live unit limit', async t => {
  const f = await fixture(t, { mode: 'mock', env: { LIVE_UNIT_LIMIT: '1' } });
  const cookie = await login(f);
  for (let i = 0; i < 2; i++) {
    const accepted = await facial(f, cookie, await uploadId(f, cookie));
    assert.equal(accepted.status, 202);
    await finished(f, cookie, accepted.value.id);
  }
});
