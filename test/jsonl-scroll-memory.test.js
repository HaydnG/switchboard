const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createScrollMemory,
  rememberScroll,
  recallScroll,
} = require('../public/jsonl-scroll-memory');

// A viewer 1000 px tall showing 3000 px of messages.
function viewer(scrollTop) {
  return { scrollTop, clientHeight: 1000, scrollHeight: 3000 };
}

test('a session with no saved position recalls null so it opens at its newest message', () => {
  assert.equal(recallScroll(createScrollMemory(), 's1'), null);
});

test('a session left partway through recalls the position it was left at', () => {
  const memory = createScrollMemory();
  rememberScroll(memory, 's1', viewer(200));
  assert.equal(recallScroll(memory, 's1'), 200);
});

test('a session left at its newest messages has no saved position', () => {
  const memory = createScrollMemory();
  rememberScroll(memory, 's1', viewer(2000));
  assert.equal(recallScroll(memory, 's1'), null);
});

test('leaving the viewer within 4 px of the bottom also drops the position', () => {
  const memory = createScrollMemory();
  rememberScroll(memory, 's1', viewer(1996));
  assert.equal(recallScroll(memory, 's1'), null);
});

test('a position more than 4 px above the bottom is kept', () => {
  const memory = createScrollMemory();
  rememberScroll(memory, 's1', viewer(1995));
  assert.equal(recallScroll(memory, 's1'), 1995);
});

test('scrolling to the bottom after reading higher up drops the earlier position', () => {
  const memory = createScrollMemory();
  rememberScroll(memory, 's1', viewer(200));
  rememberScroll(memory, 's1', viewer(2000));
  assert.equal(recallScroll(memory, 's1'), null);
});

test('an empty or failed load, with nothing to scroll, saves no position', () => {
  const memory = createScrollMemory();
  rememberScroll(memory, 's1', viewer(200));
  rememberScroll(memory, 's1', { scrollTop: 0, clientHeight: 1000, scrollHeight: 1000 });
  assert.equal(recallScroll(memory, 's1'), null);
});

test('reopening and scrolling again replaces the earlier position', () => {
  const memory = createScrollMemory();
  rememberScroll(memory, 's1', viewer(200));
  rememberScroll(memory, 's1', viewer(640));
  assert.equal(recallScroll(memory, 's1'), 640);
});

test('positions of different sessions do not bleed into each other', () => {
  const memory = createScrollMemory();
  rememberScroll(memory, 's1', viewer(200));
  rememberScroll(memory, 's2', viewer(900));
  assert.equal(recallScroll(memory, 's1'), 200);
  assert.equal(recallScroll(memory, 's2'), 900);
});

test('the least recently used position is dropped past 50 sessions', () => {
  const memory = createScrollMemory();
  for (let i = 0; i < 50; i++) rememberScroll(memory, `s${i}`, viewer(i + 100));
  rememberScroll(memory, 's0', viewer(111));
  rememberScroll(memory, 'new', viewer(222));
  assert.equal(memory.size, 50);
  assert.equal(recallScroll(memory, 's0'), 111);
  assert.equal(recallScroll(memory, 'new'), 222);
  assert.equal(recallScroll(memory, 's1'), null);
});

test('missing sessions or memory are ignored', () => {
  const memory = createScrollMemory();
  rememberScroll(memory, '', viewer(5));
  rememberScroll(memory, null, viewer(5));
  rememberScroll(null, 's1', viewer(5));
  assert.equal(memory.size, 0);
});
