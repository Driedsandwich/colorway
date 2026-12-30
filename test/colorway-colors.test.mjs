import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import * as colors from '../public/color.mjs';

const page = readFileSync(new URL('../public/colorway.js', import.meta.url), 'utf8');
const boot = page.indexOf('// ---------------------------------------------------------------- Boot');
assert.ok(boot > 0);
const script = page.slice(0, boot).replace(/^import .* from '\/color\.mjs';$/m, '');
const run = (code, document, getComputedStyle) => runInNewContext(`${script}\n${code}`, {
  ...colors, document, getComputedStyle, window: { addEventListener() {} },
});

function ratio(left, right) {
  const light = (hex) => {
    const [r, g, b] = colors.hexToRgb(hex).map(v => v <= 10 ? v / 3294.6 : ((v / 255 + .055) / 1.055) ** 2.4);
    return .05 + .2126 * r + .7152 * g + .0722 * b;
  };
  const q = light(left) / light(right);
  return Math.max(q, 1 / q);
}

for (const [foreground, background, sample] of [
  ['--accent-ink', '--accent', '#89807c'],
  ['--accent-text', '--accent-soft', '#21825a'],
  ['--accent-text', '#ffffff', '#007cec'],
]) {
  test(`theme keeps 4.5 contrast for ${foreground} on ${background} after writing CSS`, () => {
    const css = new Map();
    const apply = run('setTheme', { documentElement: { style: { setProperty: (k, v) => css.set(k, v) } } });
    for (const hex of [sample, '#ffffff', '#000000', '#ff0000', '#718c43', '#ab7864', '#256ac6']) {
      apply(hex);
      assert.equal(css.get('--accent'), hex);
      const value = ratio(css.get(foreground), css.get(background) ?? background);
      assert.ok(value >= 4.5, `${hex} gave ${value}`);
    }
  });
}

test('button and step text do not switch before their matching backgrounds', () => {
  const css = readFileSync(new URL('../public/colorway.css', import.meta.url), 'utf8');
  for (const selector of ['button.primary', '.badge-num']) {
    const rule = css.split('\n').find(line => line.startsWith(`${selector} {`));
    assert.ok(rule, selector);
    const transitions = rule.match(/transition:\s*([^;}]+)/)?.[1] ?? '';
    assert.doesNotMatch(transitions, /\b(?:all|background(?:-color)?)\b/, selector);
  }
});

async function openPhotoPicker({ width, height, rect, border, scale = 1, red, green }) {
  const events = new Map();
  const canvas = {
    addEventListener: (event, fn) => events.set(event, fn),
    clientLeft: Math.round(border), clientTop: Math.round(border),
    getBoundingClientRect: () => rect,
    getContext: () => ({
      drawImage() {}, beginPath() {}, arc() {}, stroke() {},
      getImageData(x, y, w, h) {
        const data = new Uint8ClampedArray(w * h * 4);
        for (let row = 0; row < h; row++) {
          for (let col = 0; col < w; col++) {
            const pixel = 4 * (row * w + col);
            data[pixel] = x + col === red ? 250 : 50;
            data[pixel + 1] = y + row === green ? 250 : 50;
            data[pixel + 2] = 50;
            data[pixel + 3] = 255;
          }
        }
        return { data };
      },
    }),
  };
  const input = { ...canvas, files: [{}] };
  const form = { value: '' };
  run(`
    loadDownscaled = async () => ({ width: ${width}, height: ${height} });
    setColor = say = () => {};
    initPhotoPicker();
  `, {
    querySelector: s => s === '#pick-canvas' ? canvas : s === '#inspiration-input' ? input : form,
    createElement: () => canvas,
  }, () => ({
    width: `${rect.width / scale}px`, height: `${rect.height / scale}px`,
    borderLeftWidth: `${border}px`, borderTopWidth: `${border}px`,
  }));
  await events.get('change')();
  return { form, pointer: events.get('pointerdown'), keydown: events.get('keydown') };
}

test('photo pick takes the clicked pixel on both axes and supports keyboard sampling', async () => {
  const { form, pointer, keydown } = await openPhotoPicker({
    width: 13, height: 11, rect: { left: 0, top: 0, width: 132, height: 112 },
    border: 1, red: 5, green: 5,
  });
  pointer({ clientX: 29, clientY: 14 });
  assert.equal(form.value, '#323232');
  pointer({ clientX: 32, clientY: 14 });
  assert.equal(form.value, '#5A3232');
  pointer({ clientX: 14, clientY: 29 });
  assert.equal(form.value, '#323232');
  pointer({ clientX: 14, clientY: 32 });
  assert.equal(form.value, '#325A32');
  keydown({ key: 'ArrowDown', preventDefault() {} });
  keydown({ key: 'Enter', preventDefault() {} });
  assert.equal(form.value, '#325A32');
  keydown({ key: 'ArrowDown', preventDefault() {} });
  keydown({ key: ' ', preventDefault() {} });
  assert.equal(form.value, '#325A32');
  keydown({ key: 'ArrowDown', preventDefault() {} });
  keydown({ key: 'Enter', preventDefault() {} });
  assert.equal(form.value, '#323232');
});

test('photo pick preserves the sampled color at fractional browser zoom borders', async () => {
  for (const { name, border, scale, rect, x, red, expected } of [
    { name: '80% browser zoom', border: 1.25, scale: 1,
      rect: { left: 707.34375, top: 384.921875, width: 480, height: 313.65234375 },
      x: 333.08, red: 335, expected: '#5A3232' },
    { name: '125% browser zoom', border: 0.8, scale: 1,
      rect: { left: 446.175, top: 199.5875, width: 444.225, height: 290.0375 },
      x: 478.92, red: 481, expected: '#323232' },
    { name: '150% CSS zoom', border: 1, scale: 1.5,
      rect: { left: 0, top: 0, width: 480, height: 314 },
      x: 333.08, red: 335, expected: '#5A3232' },
  ]) {
    const width = 511;
    const height = 333;
    const { form, pointer } = await openPhotoPicker({ width, height, rect, border, scale, red, green: -1 });
    const visualBorder = border * scale;
    pointer({
      clientX: rect.left + visualBorder + x * (rect.width - 2 * visualBorder) / width,
      clientY: rect.top + visualBorder + 175.4 * (rect.height - 2 * visualBorder) / height,
    });
    assert.equal(form.value, expected, name);
  }
});

test('the outfit rerender request records the color actually applied to the garment', async () => {
  const result = await run(`
    (async () => {
      board = { color: '#C8102E', surfaces: {}, cards: {} };
      const rec = board.surfaces.outfit = newRecord('outfit');
      rec.hasResult = true;
      rec.measured = { score: 71, rgb: [155, 33, 46] };
      rec.uploadId = 'body';
      let applied, sent;
      recolorToBlob = async hex => { applied = hex; };
      uploadBlob = async () => 'garment';
      runColorway = async payload => { sent = payload.outfit; rec.status = 'success'; };
      updateControls = updateStepDone = renderProgress = say = () => {};
      await matchBetter();
      return { applied, sent };
    })()
  `, { querySelector: selector => selector === '#units-line' ? {} : null });
  assert.equal(result.applied, '#ED002E');
  assert.equal(result.sent.color, result.applied);
  assert.equal(result.sent.garmentUploadId, 'garment');
});

test('small swatch labels saved in the PNG are readable on white', async () => {
  const captions = [];
  const ctx = new Proxy({
    fillStyle: '',
    fillText(text) {
      if (text === 'target' || text === 'measured') captions.push(this.fillStyle);
    },
  }, { get: (obj, key) => obj[key] ?? (() => {}) });
  await run(`
    board = { color: '#C8102E', surfaces: {} };
    say = () => {};
    saveBoard();
  `, { createElement: () => ({ getContext: () => ctx, toBlob: fn => fn(null) }) });
  assert.equal(captions.length, 8);
  for (const ink of captions) assert.ok(ratio(ink, '#ffffff') >= 4.5, ink);
});
