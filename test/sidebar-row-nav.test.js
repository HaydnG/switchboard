const test = require('node:test');
const assert = require('node:assert/strict');

const { navigationRows, rowAtOffset } = require('../public/sidebar-row-nav');

function row(height) {
  return { getBoundingClientRect: () => ({ height }) };
}

test('every shown row is kept, in the order it appears', () => {
  const a = row(20);
  const b = row(30);
  assert.deepEqual(navigationRows([a, b]), [a, b]);
});

test('a hidden row, which has no height, is left out', () => {
  const a = row(20);
  const hidden = row(0);
  const b = row(20);
  assert.deepEqual(navigationRows([a, hidden, b]), [a, b]);
});

test('rows that are merely scrolled out of view are kept, so the keys can scroll to them', () => {
  // A row scrolled above the visible area still has a height.
  const scrolledOut = row(20);
  assert.deepEqual(navigationRows([scrolledOut]), [scrolledOut]);
});

test('moving up or down steps one row in that direction', () => {
  const rows = ['a', 'b', 'c'];
  assert.equal(rowAtOffset(rows, 'b', 1), 'c');
  assert.equal(rowAtOffset(rows, 'b', -1), 'a');
});

test('moving past either end stops there instead of wrapping', () => {
  const rows = ['a', 'b', 'c'];
  assert.equal(rowAtOffset(rows, 'a', -1), null);
  assert.equal(rowAtOffset(rows, 'c', 1), null);
});

test('with nothing focused the first row down, or the last row up, is chosen', () => {
  const rows = ['a', 'b'];
  assert.equal(rowAtOffset(rows, null, 1), 'a');
  assert.equal(rowAtOffset(rows, null, -1), 'b');
  assert.equal(rowAtOffset([], null, 1), null);
});
