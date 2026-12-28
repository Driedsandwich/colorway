import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import * as color from '../public/color.mjs';

const page = readFileSync(new URL('../public/colorway.js', import.meta.url), 'utf8');
const boot = page.indexOf('// ---------------------------------------------------------------- Boot');
assert.ok(boot > 0);
const script = page.slice(0, boot).replace(/^import .* from '\/color\.mjs';$/m, '');

function photoPicker({ selected = ['nail'], fetch = () => assert.fail('Unexpected request') } = {}) {
  const elements = new Map();
  const pending = new Map();
  function element(selector) {
    if (!elements.has(selector)) {
      elements.set(selector, {
        classList: { add() {}, remove() {}, toggle() {} },
        checked: selected.some((name) => selector === `#inc-${name}`),
        addEventListener(type, listener) { this[type] = listener; },
        append() {}, replaceChildren() {}, setAttribute() {}, scrollIntoView() {},
        dataset: {}, style: { setProperty() {}, removeProperty() {} },
      });
    }
    return elements.get(selector);
  }
  const context = {
    ...color, fetch, matchMedia: () => ({ matches: true }),
    window: { addEventListener() {} },
    document: {
      querySelector: (selector) => selector.startsWith('#progress-list li') ? null : element(selector),
      querySelectorAll: () => [],
      createElement(tag) {
        if (tag !== 'canvas') return element(Symbol(tag));
        let drawnImage;
        return {
          getContext: () => ({ fillRect() {}, drawImage: (image) => { drawnImage = image; } }),
          toBlob: (callback) => callback({ size: 1024, photo: drawnImage.name }),
        };
      },
    },
    URL: { createObjectURL: (blob) => `blob:${blob.photo}`, revokeObjectURL() {} },
    createImageBitmap: (file) => new Promise((resolve) => pending.set(file.name, resolve)),
  };
  runInNewContext(`${script}\ninitPhotos(); $('#generate-button').addEventListener('click', generate); refreshPlan();`, context);
  return {
    select(name, key = 'hand') {
      const input = element(`#${key}-input`);
      input.files = [{ name, type: 'image/png', size: 1024 }];
      input.change({ target: input });
    },
    async decode(name) {
      pending.get(name)({ name, width: 32, height: 24 });
      await new Promise(setImmediate);
    },
    thumbnail: () => element('#thumb-hand').src,
    generateDisabled: () => element('#generate-button').disabled,
    planSummary: () => element('#plan-summary').textContent,
    generate: () => element('#generate-button').click(),
  };
}

test('a slow earlier photo cannot replace the most recently selected photo', async () => {
  const picker = photoPicker();
  picker.select('older');
  picker.select('newer');
  await picker.decode('newer');
  assert.equal(picker.thumbnail(), 'blob:newer');
  await picker.decode('older');
  assert.equal(picker.thumbnail(), 'blob:newer');
});

test('Generate waits while a selected photo is replacing the previous one', async () => {
  const picker = photoPicker();
  picker.select('older');
  await picker.decode('older');
  assert.equal(picker.generateDisabled(), false);
  picker.select('newer');
  assert.equal(picker.generateDisabled(), true);
  await picker.decode('newer');
  assert.equal(picker.generateDisabled(), false);
  assert.equal(picker.thumbnail(), 'blob:newer');
});

test('Generate can run a ready surface while a photo for an incomplete outfit is preparing', async () => {
  const picker = photoPicker({ selected: ['nail', 'outfit'] });
  picker.select('hand');
  await picker.decode('hand');
  assert.equal(picker.generateDisabled(), false);

  picker.select('body', 'body');
  assert.equal(picker.generateDisabled(), false, 'the outfit still needs a garment photo');
  assert.match(picker.planSummary(), /needs .*garment photo/);
});

test('a board keeps the photo chosen when generation started for both face surfaces', async () => {
  const uploads = [];
  let finishUpload;
  let submitted;
  const picker = photoPicker({
    selected: ['lip', 'hair'],
    async fetch(path, options) {
      if (path === '/api/uploads') {
        const name = options.body.photo;
        uploads.push(name);
        if (name === 'original') await new Promise((resolve) => { finishUpload = resolve; });
        return { ok: true, json: async () => ({ uploadId: name }) };
      }
      assert.equal(path, '/api/colorways');
      submitted = JSON.parse(options.body).surfaces;
      return { ok: true, json: async () => ({ status: 'error', surfaces: {} }) };
    },
  });

  picker.select('original', 'face');
  await picker.decode('original');
  const generating = picker.generate();
  assert.equal(typeof finishUpload, 'function');
  picker.select('replacement', 'face');
  await picker.decode('replacement');
  finishUpload();
  await generating;
  assert.deepEqual(uploads, ['original']);
  assert.deepEqual(submitted, { lip: { uploadId: 'original' }, hair: { uploadId: 'original' } });
});
