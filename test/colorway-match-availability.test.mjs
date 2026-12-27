import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import * as colors from '../public/color.mjs';

const page = readFileSync(new URL('../public/colorway.js', import.meta.url), 'utf8');
const boot = page.indexOf('// ---------------------------------------------------------------- Boot');
assert.ok(boot > 0);
const script = page.slice(0, boot).replace(/^import .* from '\/color\.mjs';$/m, '');

function matchControls(target, pixel) {
  const elements = new Map();
  const querySelector = (selector) => {
    if (!elements.has(selector)) elements.set(selector, {});
    return elements.get(selector);
  };
  const measured = colors.measureColor({ width: 1, height: 1, data: [...pixel, 255] }, target);
  runInNewContext(`${script}
    board = { color: target, surfaces: {}, cards: {} };
    board.surfaces.nail = {
      ...newRecord('nail'), status: 'success', hasResult: true, measured,
      history: [{ input: target, score: measured.score }],
    };
    updateMatchControls();
  `, { ...colors, target, measured, window: { addEventListener() {} }, document: { querySelector } });
  return {
    measured,
    match: elements.get('#match-button'),
    save: elements.get('#save-button'),
    note: elements.get('#match-note').textContent,
  };
}

test('Match better names a surface whose correction is clipped to its existing input', () => {
  const { measured, match, save, note } = matchControls('#0000FF', [0, 0, 168]);
  assert.equal(measured.score, 63);
  assert.equal(match.disabled, true, 'a render with the same input cannot be requested');
  assert.equal(save.disabled, false);
  assert.match(note, /Nails.*no further color adjustment/i);
});

test('Match better is available for a below-target surface with a different corrected input', () => {
  const { measured, match, note } = matchControls('#C8102E', [155, 33, 46]);
  assert.equal(measured.score, 71);
  assert.equal(match.disabled, false);
  assert.match(note, /1 surface below 85: Nails/);
});
