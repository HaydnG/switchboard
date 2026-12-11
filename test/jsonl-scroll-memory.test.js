const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createScrollMemory,
  rememberScroll,
  recallScroll,
  MAX_REMEMBERED,
} = require('../public/jsonl-scroll-memory');

test('a session with no saved position recalls null so it opens at its newest message', () => {
  assert.equal(recallScroll(createScrollMemory(), 's1'), null);
});

test('a session recalls the position it was left at', () => {
  const memory = createScrollMemory();
  rememberScroll(memory, 's1', 200);
  assert.equal(recallScroll(memory, 's1'), 200);
});

test('reopening and scrolling again replaces the earlier position', () => {
  const memory = createScrollMemory();
  rememberScroll(memory, 's1', 200);
  rememberScroll(memory, 's1', 640);
  assert.equal(recallScroll(memory, 's1'), 640);
});

test('positions of different sessions do not bleed into each other', () => {
  const memory = createScrollMemory();
  rememberScroll(memory, 's1', 200);
  rememberScroll(memory, 's2', 900);
  assert.equal(recallScroll(memory, 's1'), 200);
  assert.equal(recallScroll(memory, 's2'), 900);
});

test('the least recently used position is dropped past the limit', () => {
  const memory = createScrollMemory();
  for (let i = 0; i < MAX_REMEMBERED; i++) rememberScroll(memory, `s${i}`, i);
  rememberScroll(memory, 's0', 1111);
  rememberScroll(memory, 'new', 2222);
  assert.equal(memory.size, MAX_REMEMBERED);
  assert.equal(recallScroll(memory, 's0'), 1111);
  assert.equal(recallScroll(memory, 'new'), 2222);
  assert.equal(recallScroll(memory, 's1'), null);
});

test('missing sessions or memory are ignored', () => {
  const memory = createScrollMemory();
  rememberScroll(memory, '', 5);
  rememberScroll(memory, null, 5);
  rememberScroll(null, 's1', 5);
  assert.equal(memory.size, 0);
});
