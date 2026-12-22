// Limits and provider-URL rules, checked through the real request handler with an in-process transport.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Readable, Writable } from 'node:stream';
import { cp, mkdir, mkdtemp, readFile, rm, truncate, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const KEY = 'limits-test-key-never-exposed';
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
  const taskRequests = [];
  let files = 0;
  const state = { hold: false, release: false, uploadUrl: null, results: null };
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const path = new URL(req.url, base).pathname;
    const json = (status, value) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
    if (req.method === 'POST' && /^\/s2s\/v2\.0\/.*file$/.test(path)) {
      json(200, { status: 200, data: { files: [{ file_id: `file-${++files}`, requests: [{ url: state.uploadUrl ?? `${base}/upload`, method: 'PUT', headers: {} }] }] } });
    } else if (req.method === 'PUT') {
      res.writeHead(200); res.end();
    } else if (req.method === 'POST' && path.startsWith('/s2s/v2.0/task/')) {
      taskRequests.push(JSON.parse(Buffer.concat(chunks).toString()));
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
  return { base, tasks, taskRequests, state, fetch: (url, options) => dispatch(server, url, options) };
}

async function fixture(t, { env = {}, mode = 'live', usage, pollOptions = {}, maxResultStoreBytes, retainedBytes } = {}) {
  const parent = join(ROOT, '.test-work');
  await mkdir(parent, { recursive: true });
  const workspace = await mkdtemp(join(parent, 'limits-'));
  const appDir = join(workspace, 'app'), dataDir = join(workspace, 'data');
  await mkdir(appDir);
  await Promise.all(['server.mjs', 'lib', 'public'].map(name => cp(join(ROOT, name), join(appDir, name), { recursive: true })));
  if (usage) { await mkdir(dataDir, { recursive: true }); await writeFile(join(dataDir, 'usage.jsonl'), usage); }
  if (retainedBytes) {
    const directory = join(dataDir, 'results', 'retained');
    await mkdir(directory, { recursive: true });
    const file = join(directory, 'result-1.bin');
    await writeFile(file, '');
    await truncate(file, retainedBytes);
  }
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
  const start = () => createApplication(fullEnv, { fetchImpl, maxResultStoreBytes,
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

// --- Login -------------------------------------------------------------------------------------

test('a few wrong passcodes do not block the correct one', async t => {
  const f = await fixture(t);
  for (let i = 0; i < 3; i++) assert.equal((await attempt(f, `wrong-${i}`)).status, 401);
  await login(f);
});

test('the eleventh failure from one client is refused, and so is the correct passcode', async t => {
  const f = await fixture(t);
  for (let i = 0; i < 10; i++) assert.equal((await attempt(f, `wrong-${i}`, { remote: '198.51.100.1' })).status, 401, `attempt ${i + 1}`);
  const blocked = await attempt(f, 'wrong-10', { remote: '198.51.100.1' });
  assert.equal(blocked.status, 429);
  assert.ok(retryAfter(blocked) <= 15 * 60);
  assert.equal((await attempt(f, PASSCODE, { remote: '198.51.100.1' })).status, 429);
});

test('another client is not blocked by one client\'s failures', async t => {
  const f = await fixture(t);
  for (let i = 0; i < 11; i++) await attempt(f, `wrong-${i}`, { remote: '198.51.100.1' });
  await login(f, { remote: '198.51.100.2' });
});

test('behind a trusted proxy only the last forwarded entry identifies the client', async t => {
  const f = await fixture(t, { env: { TRUST_PROXY: '1' } });
  const statuses = [];
  for (let i = 0; i < 11; i++) {
    statuses.push((await attempt(f, `wrong-${i}`, { remote: '10.0.0.1', headers: { 'X-Forwarded-For': `203.0.113.${i + 1}, 192.0.2.7` } })).status);
  }
  assert.deepEqual(statuses, [...Array(10).fill(401), 429]);
  await login(f, { remote: '10.0.0.1', headers: { 'X-Forwarded-For': '192.0.2.8' } });
});

test('without TRUST_PROXY the forwarded header is ignored', async t => {
  const f = await fixture(t);
  const statuses = [];
  for (let i = 0; i < 11; i++) {
    statuses.push((await attempt(f, `wrong-${i}`, { remote: '198.51.100.9', headers: { 'X-Forwarded-For': `203.0.113.${i + 1}` } })).status);
  }
  assert.deepEqual(statuses, [...Array(10).fill(401), 429]);
});

test('correct passcodes from other clients still work during login throttling', async t => {
  const f = await fixture(t);
  for (let client = 0; client < 20; client++) {
    for (let i = 0; i < 5; i++) assert.equal((await attempt(f, 'wrong', { remote: `198.51.100.${client + 10}` })).status, 401);
  }
  await login(f, { remote: '198.51.100.200' });
});

test('login throttling delays failures with a bounded number of waiting responses', async t => {
  const f = await fixture(t);
  for (let client = 10; client < 30; client++) {
    for (let i = 0; i < 5; i++) assert.equal((await attempt(f, 'wrong', { remote: `198.51.100.${client}` })).status, 401);
  }
  const replies = [];
  const attempts = Array.from({ length: 17 }, (_, i) =>
    attempt(f, 'wrong', { remote: `192.0.2.${i + 1}` }).then(reply => { replies.push(reply); return reply; }));
  try {
    const overflow = await Promise.race(attempts);
    assert.equal(overflow.status, 429);
    retryAfter(overflow);
    assert.deepEqual(replies.map(reply => reply.status), [429]);
    await login(f, { remote: '192.0.2.100' });
    assert.deepEqual(replies.map(reply => reply.status), [429]);
    const settled = await Promise.all(attempts);
    assert.equal(settled.filter(reply => reply.status === 401).length, 16);
  } finally { await Promise.allSettled(attempts); }
});

test('a successful login clears that client\'s failures', async t => {
  const f = await fixture(t);
  for (let i = 0; i < 9; i++) await attempt(f, 'wrong', { remote: '198.51.100.3' });
  await login(f, { remote: '198.51.100.3' });
  for (let i = 0; i < 9; i++) assert.equal((await attempt(f, 'wrong', { remote: '198.51.100.3' })).status, 401);
});

// --- Provider URLs -----------------------------------------------------------------------------

test('task input selects the uploaded photo by ID', async t => {
  const f = await fixture(t);
  const cookie = await login(f), id = await uploadId(f, cookie);
  for (const [feature, options] of [
    ['hairstyle-preset', { templateId: 'sample-template' }],
    ['beard', { templateId: 'sample-template' }],
    ['clothes-v2', { templateId: 'sample-template' }],
    ['makeup', {}],
  ]) {
    const rejected = await f.request('/api/tasks', { method: 'POST', cookie,
      json: { feature, uploadId: id, options: { ...options, srcFileUrl: 'https://example.invalid/photo.png' } } });
    assert.equal(rejected.status, 400);
    const accepted = await f.request('/api/tasks', { method: 'POST', cookie, json: { feature, uploadId: id, options } });
    assert.equal(accepted.status, 202);
    assert.equal((await finished(f, cookie, accepted.value.id)).status, 'success');
    assert.deepEqual(f.fake.taskRequests.at(-1).src_file_id, `file-${f.fake.taskRequests.length}`);
    assert.equal(Object.hasOwn(f.fake.taskRequests.at(-1), 'src_file_url'), false);
  }
  assert.equal(f.fake.taskRequests.length, 4);
});

test('signed URLs on the provider\'s documented hosts still work', async t => {
  const f = await fixture(t);
  f.fake.state.uploadUrl = 'https://yce-us.s3-accelerate.amazonaws.com/demo/ttl30/upload';
  f.fake.state.results = id => ({ url: `https://cdn.makeupar.com/out/${id}.png` });
  const cookie = await login(f);
  const accepted = await submit(f, cookie, await uploadId(f, cookie));
  assert.equal(accepted.status, 202);
  const job = await finished(f, cookie, accepted.value.id);
  assert.equal(job.status, 'success', job.error);
  assert.equal(job.results.filter(file => file.contentType === 'image/png').length, 1);
});

const REFUSED = [
  'http://yce-us.s3-accelerate.amazonaws.com/x',
  'https://10.0.0.5/x',
  'https://169.254.169.254/latest/meta-data/',
  'https://[::1]/x',
  'https://localhost/x',
  'https://127.0.0.1:12345/x',
  'https://amazonaws.com.evil.example/x',
  'https://evilamazonaws.com/x',
  'https://yce-us.s3-accelerate.amazonaws.com:8443/x',
  'https://yce-us.s3-accelerate.amazonaws.com./x',
  'https://user:pw@cdn.makeupar.com/x',
];

test('upload instructions pointing outside the allowed hosts are never contacted', async t => {
  for (const target of REFUSED) {
    await t.test(target, async t => {
      const f = await fixture(t);
      f.fake.state.uploadUrl = target;
      const cookie = await login(f);
      const accepted = await submit(f, cookie, await uploadId(f, cookie));
      const job = await finished(f, cookie, accepted.value.id);
      assert.equal(job.status, 'error');
      assert.equal(f.fetched.includes(new URL(target).href) || f.fetched.includes(target), false, 'refused upload URL was fetched');
      assert.equal(f.fake.tasks.size, 0, 'no provider task may start after a refused upload');
      assert.equal(JSON.stringify(job).includes(new URL(target).hostname), false, 'error must not echo the host');
    });
  }
});

test('result URLs outside the allowed hosts are never fetched', async t => {
  for (const target of REFUSED) {
    await t.test(target, async t => {
      const f = await fixture(t);
      f.fake.state.results = id => ({ bad: target, good: `${f.fake.base}/result/${id}.png` });
      const cookie = await login(f);
      const accepted = await submit(f, cookie, await uploadId(f, cookie));
      const job = await finished(f, cookie, accepted.value.id);
      assert.equal(job.status, 'error');
      assert.equal(f.fetched.includes(new URL(target).href) || f.fetched.includes(target), false, 'refused result URL was fetched');
      assert.equal(f.fetched.some(url => url.includes('/result/')), true, 'allowed result in the same task is still saved');
    });
  }
});

test('YOUCAM_ASSET_HOSTS replaces the default host list', async t => {
  const f = await fixture(t, { env: { YOUCAM_ASSET_HOSTS: 'example-cdn.test' } });
  f.fake.state.results = id => ({ ours: `https://a.example-cdn.test/r/${id}.png`, old: 'https://cdn.makeupar.com/r.png' });
  const cookie = await login(f);
  const accepted = await submit(f, cookie, await uploadId(f, cookie));
  await finished(f, cookie, accepted.value.id);
  assert.equal(f.fetched.some(url => url.startsWith('https://a.example-cdn.test/')), true);
  assert.equal(f.fetched.some(url => url.startsWith('https://cdn.makeupar.com/')), false);
});

test('an invalid YOUCAM_ASSET_HOSTS stops the server from starting', async t => {
  const f = await fixture(t);
  for (const value of ['10.0.0.1', 'bad host', 'localhost', 'example.com/path']) {
    await assert.rejects(() => f.createApplication({ ...f.fullEnv, DATA_DIR: join(dirname(f.dataDir), `bad-hosts-${value.length}`), YOUCAM_ASSET_HOSTS: value }),
      /YOUCAM_ASSET_HOSTS/, value);
  }
});

// --- Result saving -----------------------------------------------------------------------------

test('several results are all saved', async t => {
  const f = await fixture(t);
  f.fake.state.results = id => ({ a: `${f.fake.base}/r/${id}-1.png`, b: [`${f.fake.base}/r/${id}-2.png`, { c: `${f.fake.base}/r/${id}-3.png` }] });
  const cookie = await login(f);
  const accepted = await submit(f, cookie, await uploadId(f, cookie));
  const job = await finished(f, cookie, accepted.value.id);
  assert.equal(job.status, 'success', job.error);
  assert.equal(job.results.filter(file => file.contentType === 'image/png').length, 3);
});

test('at most eight result URLs are downloaded per task', async t => {
  const f = await fixture(t);
  f.fake.state.results = id => ({ images: Array.from({ length: 20 }, (_, i) => `${f.fake.base}/r/${id}-${i}.png`) });
  const cookie = await login(f);
  const accepted = await submit(f, cookie, await uploadId(f, cookie));
  const job = await finished(f, cookie, accepted.value.id);
  assert.equal(job.status, 'error');
  assert.equal(f.fetched.filter(url => url.includes('/r/')).length, 8);
});

test('saved result bytes per task stop at 60 MiB', async t => {
  const f = await fixture(t);
  f.fake.state.results = () => ({ images: [1, 2, 3].map(i => `${f.fake.base}/big/${i}.png`) });
  const cookie = await login(f);
  const accepted = await submit(f, cookie, await uploadId(f, cookie));
  const job = await finished(f, cookie, accepted.value.id);
  assert.equal(job.status, 'error');
  const taskId = [...f.fake.tasks.keys()][0];
  const metadata = JSON.parse(await readFile(join(f.dataDir, 'results', taskId, 'metadata.json'), 'utf8'));
  assert.equal(metadata.files.length, 2);
  assert.equal(metadata.files.reduce((sum, file) => sum + file.bytes, 0) <= 60 * MIB, true);
});

test('result nesting deeper than 32 levels is not followed', async t => {
  const f = await fixture(t);
  f.fake.state.results = id => {
    let value = { url: `${f.fake.base}/deep/${id}.png` };
    for (let i = 0; i < 40; i++) value = { next: value };
    return value;
  };
  const cookie = await login(f);
  const accepted = await submit(f, cookie, await uploadId(f, cookie));
  const job = await finished(f, cookie, accepted.value.id);
  assert.equal(job.status, 'error');
  assert.equal(f.fetched.some(url => url.includes('/deep/')), false, 'a URL below the depth limit was fetched');
});

test('IP-literal hosts stay refused even when a configured suffix would match them', async t => {
  const f = await fixture(t, { env: { YOUCAM_ASSET_HOSTS: '0.0.1,example-cdn.test' } });
  f.fake.state.results = id => ({ ip: 'https://127.0.0.1/r.png', ok: `https://a.example-cdn.test/r/${id}.png` });
  const cookie = await login(f);
  const accepted = await submit(f, cookie, await uploadId(f, cookie));
  await finished(f, cookie, accepted.value.id);
  assert.equal(f.fetched.some(url => url.startsWith('https://127.0.0.1/')), false, 'an IP-literal URL was fetched');
  assert.equal(f.fetched.some(url => url.startsWith('https://a.example-cdn.test/')), true);
});

// --- Capacity ----------------------------------------------------------------------------------

test('stored photos are capped at one hundred', async t => {
  const f = await fixture(t, { mode: 'mock' });
  const cookie = await login(f);
  for (let i = 0; i < 100; i++) assert.equal((await upload(f, cookie)).status, 201, `upload ${i + 1}`);
  const refused = await upload(f, cookie);
  assert.equal(refused.status, 429);
  assert.equal(refused.headers.get('retry-after'), '60');
});

test('stored photo bytes are capped at 200 MiB', async t => {
  const f = await fixture(t, { mode: 'mock' });
  const cookie = await login(f);
  const photo = Buffer.concat([PNG, Buffer.alloc(10 * MIB - PNG.length)]);
  for (let i = 0; i < 20; i++) assert.equal((await upload(f, cookie, photo)).status, 201, `upload ${i + 1}`);
  assert.equal((await upload(f, cookie, PNG)).status, 429);
});

test('the queue accepts four running and thirty-two waiting tasks, then refuses', async t => {
  const f = await fixture(t);
  f.fake.state.hold = true;
  const cookie = await login(f), id = await uploadId(f, cookie);
  const statuses = [];
  for (let i = 0; i < 40; i++) statuses.push((await submit(f, cookie, id)).status);
  assert.deepEqual(statuses, [...Array(36).fill(202), ...Array(4).fill(429)]);
  f.fake.state.release = true;
});

test('a ColorWay that does not fit in the queue creates nothing', async t => {
  const f = await fixture(t);
  f.fake.state.hold = true;
  const cookie = await login(f), id = await uploadId(f, cookie);
  for (let i = 0; i < 35; i++) assert.equal((await submit(f, cookie, id)).status, 202);
  const colorway = await f.request('/api/colorways', { method: 'POST', cookie, json: { color: '#C8102E', surfaces: { nail: { uploadId: id }, lip: { uploadId: id } } } });
  assert.equal(colorway.status, 429);
  assert.equal((await submit(f, cookie, id)).status, 202, 'one more single task still fits (31 + 1 = 32)');
  assert.equal((await submit(f, cookie, id)).status, 429);
  f.fake.state.release = true;
});

test('tasks start only while their largest result still fits the result capacity', async t => {
  const f = await fixture(t, { maxResultStoreBytes: 150 * MIB });
  f.fake.state.hold = true;
  const cookie = await login(f), id = await uploadId(f, cookie);
  const accepted = await Promise.all(Array.from({ length: 6 }, () => submit(f, cookie, id)));
  assert.deepEqual(accepted.map(reply => reply.status), Array(6).fill(202));
  await waitFor(() => f.fake.tasks.size === 2, 'two running tasks');
  const jobs = await Promise.all(accepted.map(reply => f.request(`/api/tasks/${reply.value.id}`, { cookie })));
  assert.equal(jobs.filter(reply => reply.value.status === 'queued').length, 4);
  assert.equal(f.fake.tasks.size, 2);
  f.fake.state.release = true;
  for (const reply of accepted) assert.equal((await finished(f, cookie, reply.value.id)).status, 'success');
});

test('a waiting task without room for its result ends before the provider is called', async t => {
  const f = await fixture(t, { maxResultStoreBytes: 100 * MIB });
  f.fake.state.hold = true;
  f.fake.state.results = () => ({ images: [1, 2, 3].map(i => `${f.fake.base}/big/${i}.png`) });
  const cookie = await login(f), id = await uploadId(f, cookie);
  const first = await submit(f, cookie, id), second = await submit(f, cookie, id);
  assert.deepEqual([first.status, second.status], [202, 202]);
  await waitFor(() => f.fake.tasks.size === 1, 'one running task');
  f.fake.state.release = true;
  await finished(f, cookie, first.value.id);
  const ended = await finished(f, cookie, second.value.id);
  assert.equal(ended.status, 'error');
  assert.match(ended.error, /stored results/i);
  assert.equal(f.fake.tasks.size, 1);
  assert.equal((await f.request('/api/usage', { cookie })).value.liveTasks, 1);
});

test('default result capacity accepts all four surfaces of a live ColorWay', async t => {
  const f = await fixture(t);
  f.fake.state.hold = true;
  const cookie = await login(f), id = await uploadId(f, cookie), garmentUploadId = await uploadId(f, cookie);
  const accepted = await f.request('/api/colorways', { method: 'POST', cookie, json: {
    color: '#C8102E', surfaces: { nail: { uploadId: id }, lip: { uploadId: id },
      hair: { uploadId: id }, outfit: { uploadId: id, garmentUploadId } },
  } });
  assert.equal(accepted.status, 202);
  assert.equal(Object.keys(accepted.value.surfaces).length, 4);
  await waitFor(() => f.fake.tasks.size === 4, 'four running tasks');
  f.fake.state.release = true;
  const board = await waitFor(async () => {
    const { value } = await f.request(`/api/colorways/${accepted.value.id}`, { cookie });
    return value.status !== 'running' && value;
  }, 'ColorWay finished');
  assert.equal(board.status, 'success');
  for (const surface of Object.values(board.surfaces)) {
    assert.equal(surface.results.length, 1);
    const download = await f.request(surface.results[0].url, { cookie });
    assert.equal(download.status, 200);
    assert.equal(download.headers.get('content-type'), 'image/png');
  }
  assert.equal((await submit(f, cookie, id)).status, 202);
});

test('stored result capacity releases a completed reservation down to its saved size', async t => {
  const f = await fixture(t, { maxResultStoreBytes: 100 * MIB, env: { RETENTION_HOURS: '1' } });
  f.fake.state.results = () => ({ images: [1, 2, 3].map(i => `${f.fake.base}/big/${i}.png`) });
  const cookie = await login(f), id = await uploadId(f, cookie);
  const accepted = await submit(f, cookie, id);
  assert.equal(accepted.status, 202);
  assert.equal((await finished(f, cookie, accepted.value.id)).status, 'error');
  const refused = await submit(f, cookie, id);
  assert.equal(refused.status, 429);
  assert.match(refused.value.error, /stored results/i);
  await f.app.sweep(Date.now() + 2 * 3600_000);
  assert.equal((await submit(f, cookie, await uploadId(f, cookie))).status, 202);
});

test('stored result capacity includes retained files from a previous start', async t => {
  const f = await fixture(t, { retainedBytes: 240 * MIB, env: { RETENTION_HOURS: '1' } });
  const cookie = await login(f);
  const refused = await submit(f, cookie, await uploadId(f, cookie));
  assert.equal(refused.status, 429);
  assert.match(refused.value.error, /stored results/i);
  await f.app.sweep(Date.now() + 2 * 3600_000);
  assert.equal((await submit(f, cookie, await uploadId(f, cookie))).status, 202);
});

test('the live daily cap counts tasks that have not finished yet', async t => {
  const f = await fixture(t, { env: { LIVE_TASK_LIMIT: '3' } });
  f.fake.state.hold = true;
  const cookie = await login(f), id = await uploadId(f, cookie);
  const statuses = [];
  for (let i = 0; i < 4; i++) statuses.push((await submit(f, cookie, id)).status);
  assert.deepEqual(statuses, [202, 202, 202, 429]);
  f.fake.state.release = true;
  await waitFor(async () => (await f.request('/api/usage', { cookie })).value.liveTasks === 3, 'three usage records');
  assert.equal((await submit(f, cookie, id)).status, 429, 'finished tasks still count for 24 hours');
});

test('the live daily cap applies to every job of a ColorWay', async t => {
  const f = await fixture(t, { env: { LIVE_TASK_LIMIT: '3' } });
  f.fake.state.hold = true;
  const cookie = await login(f), id = await uploadId(f, cookie);
  for (let i = 0; i < 2; i++) assert.equal((await submit(f, cookie, id)).status, 202);
  const both = await f.request('/api/colorways', { method: 'POST', cookie, json: { color: '#C8102E', surfaces: { nail: { uploadId: id }, lip: { uploadId: id } } } });
  assert.equal(both.status, 429);
  const one = await f.request('/api/colorways', { method: 'POST', cookie, json: { color: '#C8102E', surfaces: { nail: { uploadId: id } } } });
  assert.equal(one.status, 202);
  f.fake.state.release = true;
});

test('the live daily cap survives a restart through usage.jsonl and forgets records older than a day', async t => {
  const now = Date.now();
  const line = time => `${JSON.stringify({ time: new Date(time).toISOString(), feature: 'nail', estimatedUnits: 1, status: 'success' })}\n`;
  const recent = await fixture(t, { env: { LIVE_TASK_LIMIT: '3' }, usage: line(now - 60_000).repeat(3) });
  let cookie = await login(recent);
  assert.equal((await submit(recent, cookie, await uploadId(recent, cookie))).status, 429);
  const old = await fixture(t, { env: { LIVE_TASK_LIMIT: '3' }, usage: line(now - 25 * 3600_000).repeat(3) });
  cookie = await login(old);
  assert.equal((await submit(old, cookie, await uploadId(old, cookie))).status, 202);
});

test('an invalid LIVE_TASK_LIMIT stops the server from starting', async t => {
  const f = await fixture(t);
  for (const value of ['0', '-1', '2.5', 'abc']) {
    await assert.rejects(() => f.createApplication({ ...f.fullEnv, DATA_DIR: join(dirname(f.dataDir), `bad-limit-${value.length}`), LIVE_TASK_LIMIT: value }),
      /LIVE_TASK_LIMIT/, value);
  }
  const ok = await f.createApplication({ ...f.fullEnv, DATA_DIR: join(dirname(f.dataDir), 'ok-limit'), LIVE_TASK_LIMIT: '5' });
  await ok.close().catch(error => { if (error.code !== 'ERR_SERVER_NOT_RUNNING') throw error; });
});

test('mock mode has no live daily cap', async t => {
  const f = await fixture(t, { mode: 'mock', env: { LIVE_TASK_LIMIT: '1' } });
  const cookie = await login(f);
  for (let i = 0; i < 3; i++) {
    const accepted = await submit(f, cookie, await uploadId(f, cookie));
    assert.equal(accepted.status, 202);
    await finished(f, cookie, accepted.value.id);
  }
});
