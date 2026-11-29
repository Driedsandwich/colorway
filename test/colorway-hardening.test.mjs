// In-process transport, matching inprocess.test.mjs: real handlers, no sockets, no browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Readable, Writable } from 'node:stream';
import { cp, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const KEY = 'hardening-test-key-never-exposed';
const PASSCODE = 'hardening-passcode';
const SECRET = 'hardening-session-secret';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jYU4AAAAASUVORK5CYII=', 'base64');
const OPTIONS = { colors: Object.fromEntries(['thumb', 'index', 'middle', 'ring', 'little'].map(finger => [finger, '#112233'])) };
const OFF_ORIGIN = 'http://169.254.169.254/latest/meta-data/iam/security-credentials/';
const MARKER = 'off-origin-response-marker';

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
  assert.equal(url.hostname, '127.0.0.1', 'In-process transport accepts localhost URLs only');
  const req = Readable.from(options.body === undefined ? [] : [Buffer.from(options.body)]);
  req.method = options.method ?? 'GET';
  req.url = `${url.pathname}${url.search}`;
  req.headers = { host: url.host, ...Object.fromEntries(new Headers(options.headers)) };
  req.socket = { encrypted: false };
  const res = new MemoryResponse();
  const finished = new Promise((done, reject) => { res.once('finish', done); res.once('error', reject); });
  server.emit('request', req, res);
  await finished;
  return new Response(Buffer.concat(res.chunks), { status: res.statusCode, headers: Object.fromEntries(res.headers) });
}

function provider(mode = 'success', { resultCount = 0 } = {}) {
  const base = 'http://127.0.0.1:12345';
  const tasks = new Map();
  let fileCount = 0;
  const state = { release: false };
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const path = new URL(req.url, base).pathname;
    const json = (status, value) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
    if (req.method === 'POST' && path === '/s2s/v2.0/file') {
      json(200, { status: 200, data: { files: [{ file_id: `file-${++fileCount}`, requests: [{
        url: mode === 'hostile-upload' ? OFF_ORIGIN : `${base}/upload`, method: 'PUT', headers: {},
      }] }] } });
    } else if (req.method === 'PUT' && path === '/upload') {
      res.writeHead(200); res.end();
    } else if (req.method === 'POST' && path === '/s2s/v2.0/task/nail-vto') {
      const id = `task-${tasks.size + 1}`;
      tasks.set(id, { polls: 0 });
      json(200, { status: 200, data: { task_id: id } });
    } else if (req.method === 'GET' && path.startsWith('/s2s/v2.0/task/nail-vto/')) {
      const id = path.split('/').at(-1), task = tasks.get(id);
      task.polls++;
      const running = mode === 'hold' ? !state.release : task.polls < 2;
      if (running) { json(200, { status: 200, data: { task_status: 'running' } }); return; }
      let results;
      if (mode === 'hostile-result') results = { url: OFF_ORIGIN };
      else if (mode === 'many-results') results = { images: Array.from({ length: resultCount }, (_, index) => ({ url: `${base}/many/${index}.png` })) };
      else results = { url: `${base}/result/${id}.png` };
      json(200, { status: 200, data: { task_status: 'success', results } });
    } else if (req.method === 'GET' && (path.startsWith('/many/') || path.startsWith('/result/'))) {
      res.writeHead(200, { 'Content-Type': 'image/png' }); res.end(PNG);
    } else json(500, { error: 'unexpected route' });
  });
  return { base, state, fetch: (url, options) => dispatch(server, url, options) };
}

async function fixture(t, { fake, mode = 'live', pollOptions = {} } = {}) {
  const parent = join(ROOT, '.test-work');
  await mkdir(parent, { recursive: true });
  const workspace = await mkdtemp(join(parent, 'hardening-'));
  const appDir = join(workspace, 'app'), dataDir = join(workspace, 'data');
  await mkdir(appDir);
  await Promise.all(['server.mjs', 'lib', 'public'].map(name => cp(join(ROOT, name), join(appDir, name), { recursive: true })));
  const { createApplication } = await import(pathToFileURL(join(appDir, 'server.mjs')).href);
  const fetched = [];
  const fetchImpl = async (url, options) => {
    const value = String(url);
    fetched.push(value);
    if (value.startsWith(fake.base)) return fake.fetch(value, options);
    return new Response(Buffer.from(MARKER), { status: 200, headers: { 'Content-Type': 'text/plain' } });
  };
  const app = await createApplication({
    MODE: mode, APP_PASSCODE: PASSCODE, SESSION_SECRET: SECRET, DATA_DIR: dataDir,
    YOUCAM_API_KEY: KEY, YOUCAM_BASE_URL: fake.base,
  }, { fetchImpl, pollOptions: { initialDelayMs: 5, maxDelayMs: 10, timeoutMs: 500, ...pollOptions } });
  t.after(async () => {
    await app.close().catch(error => { if (error.code !== 'ERR_SERVER_NOT_RUNNING') throw error; });
    await rm(workspace, { recursive: true, force: true });
  });
  async function request(path, { cookie, json, ...options } = {}) {
    const response = await dispatch(app.server, `http://127.0.0.1:23456${path}`, {
      ...options, headers: { ...(cookie ? { Cookie: cookie } : {}), ...(json ? { 'Content-Type': 'application/json' } : {}), ...options.headers },
      ...(json ? { body: JSON.stringify(json) } : {}),
    });
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.equal(bytes.includes(Buffer.from(KEY)), false, 'An application response contained the API key');
    return { status: response.status, headers: response.headers, bytes, value: response.headers.get('content-type')?.includes('application/json') ? JSON.parse(bytes.toString()) : null };
  }
  return { app: Object.assign(app, { request }), dataDir, fetched, request };
}

async function login(app) {
  const response = await app.request('/login', { method: 'POST', json: { passcode: PASSCODE } });
  assert.equal(response.status, 200);
  return response.headers.get('set-cookie').split(';')[0];
}

async function upload(app, cookie) {
  const response = await app.request('/api/uploads', { method: 'POST', cookie, headers: { 'Content-Type': 'image/png' }, body: PNG });
  assert.equal(response.status, 201);
  return response.value.uploadId;
}

async function submit(app, cookie, uploadId) {
  return app.request('/api/tasks', { method: 'POST', cookie, json: { feature: 'nail', uploadId, options: OPTIONS } });
}

async function waitFor(check, message) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) { const result = await check(); if (result) return result; await delay(5); }
  assert.fail(message);
}

async function completed(app, cookie, id) {
  return waitFor(async () => {
    const result = await app.request(`/api/tasks/${id}`, { cookie });
    assert.equal(result.status, 200);
    return ['success', 'error'].includes(result.value.status) && result.value;
  }, 'Task did not finish within the local test deadline');
}

test('repeated login failures are rate limited', async t => {
  const fake = provider(), f = await fixture(t, { fake });
  const statuses = [];
  for (let index = 0; index < 200; index++) {
    const response = await f.request('/login', { method: 'POST', json: { passcode: `wrong-${index}` } });
    statuses.push(response.status);
    if (response.status === 429) break;
  }
  assert.equal(statuses.includes(429), true, 'wrong passcodes were accepted without a limit');
});

test('result URLs supplied by the provider are not fetched off origin', async t => {
  const fake = provider('hostile-result'), f = await fixture(t, { fake });
  const cookie = await login(f.app);
  const accepted = await submit(f.app, cookie, await upload(f.app, cookie));
  assert.equal(accepted.status, 202);
  await completed(f.app, cookie, accepted.value.id);
  assert.equal(f.fetched.some(url => url.includes('169.254.169.254')), false, 'the server fetched an off-origin result URL');
});

test('upload instructions supplied by the provider do not reach off-origin hosts', async t => {
  const fake = provider('hostile-upload'), f = await fixture(t, { fake });
  const cookie = await login(f.app);
  const accepted = await submit(f.app, cookie, await upload(f.app, cookie));
  assert.equal(accepted.status, 202);
  await completed(f.app, cookie, accepted.value.id);
  assert.equal(f.fetched.some(url => url.includes('169.254.169.254')), false, 'the server uploaded to an off-origin URL');
});

test('provider result lists are bounded', async t => {
  const count = 1200;
  const fake = provider('many-results', { resultCount: count }), f = await fixture(t, { fake });
  const cookie = await login(f.app);
  const accepted = await submit(f.app, cookie, await upload(f.app, cookie));
  assert.equal(accepted.status, 202);
  await completed(f.app, cookie, accepted.value.id);
  const downloaded = f.fetched.filter(url => url.includes('/many/')).length;
  assert.equal(downloaded < count, true, 'every provider-supplied result URL was downloaded');
});

test('authenticated uploads and task submissions are rate limited', async t => {
  const fake = provider('success'), f = await fixture(t, { fake, mode: 'mock' });
  const cookie = await login(f.app);
  let limited = false, uploadId;
  for (let index = 0; index < 600 && !limited; index++) {
    const response = await f.app.request('/api/uploads', { method: 'POST', cookie, headers: { 'Content-Type': 'image/png' }, body: PNG });
    if (response.status === 429) limited = true;
    else { assert.equal(response.status, 201); uploadId = response.value.uploadId; }
  }
  for (let index = 0; index < 600 && !limited; index++) {
    const response = await submit(f.app, cookie, uploadId);
    if (response.status === 429) limited = true;
    else assert.equal(response.status, 202);
  }
  assert.equal(limited, true, 'authenticated uploads and tasks were accepted without a limit');
});
