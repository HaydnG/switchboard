const test = require('node:test');
const assert = require('node:assert/strict');

const {
  togglePinnedProject,
  isProjectPinned,
  orderProjectsByPin,
} = require('../public/pinned-projects');

const project = name => ({ projectPath: `/dev/${name}` });
const names = projects => projects.map(p => p.projectPath);

test('pinning a project adds it and pinning it again removes it', () => {
  const once = togglePinnedProject([], '/dev/a');
  assert.deepEqual(once, ['/dev/a']);
  assert.deepEqual(togglePinnedProject(once, '/dev/a'), []);
});

test('a project is pinned at most once', () => {
  assert.deepEqual(togglePinnedProject(['/dev/a'], '/dev/a'), []);
  assert.deepEqual(togglePinnedProject(['/dev/b'], '/dev/a'), ['/dev/b', '/dev/a']);
});

test('an empty or missing pin list pins nothing', () => {
  assert.equal(isProjectPinned([], '/dev/a'), false);
  assert.equal(isProjectPinned(null, '/dev/a'), false);
  assert.equal(isProjectPinned(['/dev/a'], '/dev/a'), true);
});

test('pinned projects move to the top in the order they were pinned', () => {
  const given = [project('a'), project('b'), project('c'), project('d')];
  assert.deepEqual(names(orderProjectsByPin(given, ['/dev/c', '/dev/a'])), ['/dev/c', '/dev/a', '/dev/b', '/dev/d']);
});

test('unpinned projects keep their original order', () => {
  const given = [project('a'), project('b'), project('c')];
  assert.deepEqual(names(orderProjectsByPin(given, ['/dev/b'])), ['/dev/b', '/dev/a', '/dev/c']);
  assert.deepEqual(names(orderProjectsByPin(given, [])), ['/dev/a', '/dev/b', '/dev/c']);
});

test('a pin for a project that is not listed is ignored', () => {
  const given = [project('a'), project('b')];
  assert.deepEqual(names(orderProjectsByPin(given, ['/dev/gone', '/dev/b'])), ['/dev/b', '/dev/a']);
});
