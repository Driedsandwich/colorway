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
