import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import * as color from '../public/color.mjs';

const page = readFileSync(new URL('../public/colorway.js', import.meta.url), 'utf8');
const boot = page.indexOf('// ---------------------------------------------------------------- Boot');
assert.ok(boot > 0);
const script = page.slice(0, boot).replace(/^import .* from '\/color\.mjs';$/m, '');

function element() {
  return {
    classList: { toggle(_, active) { this.active = active; } },
    style: { setProperty() {}, removeProperty() {} },
    dataset: {},
    append() {},
    replaceChildren() {},
    setAttribute() {},
    querySelectorAll() { return []; },
  };
}

async function rerender(hairSucceeds) {
  const nodes = new Map();
  const node = (selector) => {
    if (selector.startsWith('#progress-list li')) return null;
    if (!nodes.has(selector)) nodes.set(selector, element());
    return nodes.get(selector);
  };
  const pixel = { width: 1, height: 1, data: [200, 16, 46, 255] };
  const calls = [];
  const responses = {
    '/api/colorways': { id: 'run', status: 'running' },
    '/api/colorways/run': {
      status: hairSucceeds ? 'partial' : 'error',
      surfaces: {
        lip: { status: 'error', error: 'Provider refused the photo.' },
        ...(hairSucceeds ? {
          hair: { status: 'success', results: [{ contentType: 'image/png', url: '/api/results/hair/result.png' }] },
        } : {}),
      },
    },
  };
  const context = {
    ...color, URL, location: { origin: 'http://localhost' }, window: { addEventListener() {} },
    setTimeout: (callback) => callback(),
    Image: class {
      naturalWidth = 1;
      naturalHeight = 1;
      set src(url) {
        assert.equal(url, 'http://localhost/api/results/hair/result.png');
        this.onload();
      }
    },
    document: {
      querySelector: node,
      querySelectorAll: () => [],
      createTextNode: (text) => text,
      createElement(tag) {
        return tag === 'canvas'
          ? { ...element(), getContext: () => ({ drawImage() {}, getImageData: () => pixel }) }
          : element();
      },
    },
    async fetch(url, options) {
      calls.push(url);
      assert.ok(Object.hasOwn(responses, url), `unexpected request to ${url}`);
      if (url === '/api/colorways') {
        assert.deepEqual(Object.keys(JSON.parse(options.body).surfaces), hairSucceeds ? ['lip', 'hair'] : ['lip']);
      }
      return { ok: true, json: async () => responses[url] };
    },
    hairSucceeds,
  };

  const result = await runInNewContext(`${script}
    (async () => {
      const previous = measureColor({ width: 1, height: 1, data: [155, 33, 46, 255] }, state.color);
      board = { color: state.color, surfaces: {}, cards: {} };
      for (const name of hairSucceeds ? ['lip', 'hair'] : ['lip']) {
        board.surfaces[name] = { ...newRecord(name), status: 'success', uploadId: 'photo-' + name,
          hasResult: true, measured: previous, history: [{ input: board.color, score: previous.score }] };
        board.cards[name] = buildCard(name);
      }
      await matchBetter();
      return { score: board.surfaces.lip.measured.score, lipStatus: board.surfaces.lip.status };
    })()
  `, context);
  assert.deepEqual(calls, ['/api/colorways', '/api/colorways/run']);
  assert.equal(result.lipStatus, 'error');
  return { ...result, status: node('#status') };
}

test('Match better reports a failed rerender and keeps the previous result', async () => {
  const { score, status } = await rerender(false);
  assert.ok(score < 85);
  assert.match(status.textContent, /did not produce a new result/i);
  assert.match(status.textContent, /previous result/i);
  assert.equal(status.classList.active, true);
});

test('Match better reports new scores only for surfaces with a new result', async () => {
  const { score, status } = await rerender(true);
  assert.match(status.textContent, /Hair \(ombre tips\) 100/);
  assert.match(status.textContent, /Failed: Lips/);
  assert.doesNotMatch(status.textContent, new RegExp(`Lips ${score}`));
});

test('Match better shows why the outfit upload failed when no rerender could be sent', async () => {
  const status = element();
  const calls = [];
  const pixel = { width: 1, height: 1, data: [155, 33, 46, 255] };
  const photo = { width: 24, height: 24, data: Array.from({ length: 576 }, (_, p) => {
    const garment = p % 24 >= 8 && p % 24 < 16 && p >= 192 && p < 384;
    return garment ? [155, 33, 46, 255] : [255, 255, 255, 255];
  }).flat() };
  const canvas = {
    getContext: () => ({ getImageData: () => photo, putImageData() {} }),
    toBlob: (callback) => callback(new Blob(['photo'], { type: 'image/jpeg' })),
  };
  const context = {
    ...color, pixel, canvas, window: { addEventListener() {} },
    ImageData: class {},
    document: {
      querySelector(selector) {
        if (selector.startsWith('#progress-list li')) return null;
        return selector === '#status' ? status : element();
      },
      querySelectorAll: () => [],
      createTextNode: (text) => text,
      createElement: (tag) => tag === 'canvas' ? canvas : element(),
    },
    async fetch(url) {
      calls.push(url);
      return { ok: false, status: 413, json: async () => ({ error: 'Request exceeds the size limit.' }) };
    },
  };

  await runInNewContext(`${script}
    (async () => {
      const measured = measureColor(pixel, state.color);
      board = { color: state.color, garment: { canvas }, surfaces: {}, cards: {} };
      board.surfaces.outfit = { ...newRecord('outfit'), status: 'success', uploadId: 'body',
        hasResult: true, measured, history: [{ input: board.color, score: measured.score }] };
      board.cards.outfit = buildCard('outfit');
      await matchBetter();
    })()
  `, context);

  assert.deepEqual(calls, ['/api/uploads']);
  assert.match(status.textContent, /Outfit.*Upload failed.*Request exceeds the size limit\./i);
  assert.match(status.textContent, /Nothing was retried automatically/);
  assert.doesNotMatch(status.textContent, /New scores/i);
  assert.equal(status.classList.active, true);
});
