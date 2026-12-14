const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { refreshSessionChildren } = require('../child-session-refresh');

const DAY = 24 * 60 * 60 * 1000;
const runtime = {
  id: 'omp',
  childFolder: (sessionsDir, folder, session) => path.join(sessionsDir, folder, session.sessionFile.replace(/\.jsonl$/, '')),
  isChildFile: name => name !== '__advisor.jsonl' && name !== 'changes.jsonl',
};

function makeParent(t) {
  const sessionsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'switchboard-refresh-'));
  t.after(() => fs.rmSync(sessionsDir, { recursive: true, force: true }));
  const session = { sessionId: 'parent-1', sessionFile: '2026-12-01T10-00-00-000Z_parent-1.jsonl' };
  const childDir = path.join(sessionsDir, 'proj', session.sessionFile.replace(/\.jsonl$/, ''));
  fs.mkdirSync(childDir, { recursive: true });
  const writeChild = (name, text, timestamp = '2026-12-01T10:04:46.000Z') => {
    fs.writeFileSync(path.join(childDir, name),
      [
        { type: 'session', id: name, parentSession: '/sessions/parent.jsonl' },
        { type: 'message', timestamp, message: { role: 'user', content: [{ type: 'text', text }] } },
      ].map(e => JSON.stringify(e)).join('\n') + '\n');
  };
  return { sessionsDir, folder: 'proj', session, childDir, writeChild };
}

// The Windows clock ticks about every 15 ms, so a change made right after a read can
// share the folder's time and go unseen. Starting the folder in the past avoids that.
function backdate(dir) {
  const past = new Date(Date.now() - 60_000);
  fs.utimesSync(dir, past, past);
}

function storedWithModified(modifiedMs, folderModified) {
  const stored = [{ agentId: 'Child', modified: String(modifiedMs) }];
  stored.folderModified = folderModified === undefined ? null : String(folderModified);
  return stored;
}

test('a parent with no stored children is read and its children stored', (t) => {
  const p = makeParent(t);
  p.writeChild('Child.jsonl', 'Do the thing');
  const stores = [];
  const stored = refreshSessionChildren({ ...p, runtime, stored: [], store: (id, kids) => stores.push([id, kids]) });
  assert.equal(stored, true);
  assert.equal(stores.length, 1);
  assert.equal(stores[0][0], 'parent-1');
  assert.equal(stores[0][1][0].summary, 'Do the thing');
});

test('a parent whose children changed since they were stored is re-read', (t) => {
  const p = makeParent(t);
  p.writeChild('Child.jsonl', 'Do the thing');
  const stores = [];
  const stale = storedWithModified(fs.statSync(path.join(p.childDir, 'Child.jsonl')).mtimeMs - 5000);
  assert.equal(refreshSessionChildren({ ...p, runtime, stored: stale, store: (id, kids) => stores.push(kids) }), true);
  assert.equal(stores.length, 1);
});

test('a parent whose stored children match the files is left alone', (t) => {
  const p = makeParent(t);
  p.writeChild('Child.jsonl', 'Do the thing');
  const exact = storedWithModified(fs.statSync(path.join(p.childDir, 'Child.jsonl')).mtimeMs);
  assert.equal(refreshSessionChildren({ ...p, runtime, stored: exact, store: () => { throw new Error('must not re-read'); } }), false);
});

test('a parent whose children are over a day old is skipped while its folder is unchanged', (t) => {
  const p = makeParent(t);
  p.writeChild('Child.jsonl', 'Do the thing');
  const settled = storedWithModified(Date.now() - 2 * DAY, fs.statSync(p.childDir).mtimeMs);
  const mustNotRead = () => { throw new Error('must not re-read'); };
  assert.equal(refreshSessionChildren({ ...p, runtime, stored: settled, store: mustNotRead }), false);
  // Appending to an existing child does not change the folder, so it stays skipped.
  p.writeChild('Child.jsonl', 'Do the thing, and a bit more');
  assert.equal(refreshSessionChildren({ ...p, runtime, stored: settled, store: mustNotRead }), false);
});

test('a settled parent whose folder gained a new child is re-read', (t) => {
  const p = makeParent(t);
  p.writeChild('Child.jsonl', 'Do the thing');
  backdate(p.childDir);
  const settled = storedWithModified(Date.now() - 2 * DAY, fs.statSync(p.childDir).mtimeMs);
  p.writeChild('Newer.jsonl', 'A task spawned after the session was resumed', '2026-12-05T09:00:00.000Z');
  const stores = [];
  assert.equal(refreshSessionChildren({ ...p, runtime, stored: settled, store: (id, kids, folderMs) => stores.push({ kids, folderMs }) }), true);
  assert.deepEqual(stores[0].kids.map(kid => kid.agentId), ['Newer', 'Child']);
  // The stored folder time is the one taken after the read.
  assert.equal(stores[0].folderMs, fs.statSync(p.childDir).mtimeMs);
});

test('a parent with a child changed within the day is still re-read', (t) => {
  const p = makeParent(t);
  p.writeChild('Child.jsonl', 'Do the thing');
  const recent = storedWithModified(Date.now() - 2 * 60 * 60 * 1000);
  assert.equal(refreshSessionChildren({ ...p, runtime, stored: recent, store: () => {} }), true);
});

test('a parent without a child folder stores nothing', (t) => {
  const sessionsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'switchboard-refresh-'));
  t.after(() => fs.rmSync(sessionsDir, { recursive: true, force: true }));
  assert.equal(refreshSessionChildren({ sessionsDir, folder: 'proj', session: { sessionId: 'p', sessionFile: 'missing.jsonl' }, runtime, stored: [], store: () => { throw new Error('must not store'); } }), false);
});

test('a runtime without child support stores nothing', (t) => {
  const p = makeParent(t);
  p.writeChild('Child.jsonl', 'Do the thing');
  assert.equal(refreshSessionChildren({ ...p, runtime: { id: 'other' }, stored: [], store: () => { throw new Error('must not store'); } }), false);
});

test('a folder with no child files is stored once as empty and then left alone', (t) => {
  const p = makeParent(t);
  // Only a file that is not a child transcript, as omp folders often hold.
  fs.writeFileSync(path.join(p.childDir, '__advisor.jsonl'), JSON.stringify({ type: 'session', id: 'adv' }) + '\n');
  const stores = [];
  const store = (id, kids, folderMs) => stores.push({ id, kids, folderMs });
  assert.equal(refreshSessionChildren({ ...p, runtime, stored: [], store }), false);
  assert.equal(stores.length, 1);
  assert.deepEqual(stores[0].kids, []);
  const storedEmpty = Object.assign([], { folderModified: String(stores[0].folderMs) });
  assert.equal(refreshSessionChildren({ ...p, runtime, stored: storedEmpty, store: () => { throw new Error('must not list again'); } }), false);
});

test('a child appearing in a stored empty folder is picked up', (t) => {
  const p = makeParent(t);
  backdate(p.childDir);
  const first = [];
  refreshSessionChildren({ ...p, runtime, stored: [], store: (id, kids, folderMs) => first.push({ kids, folderMs }) });
  p.writeChild('Child.jsonl', 'A task started later', '2026-12-05T09:00:00.000Z');
  const second = [];
  assert.equal(refreshSessionChildren({ ...p, runtime, stored: Object.assign([], { folderModified: String(first[0].folderMs) }), store: (id, kids) => second.push(kids) }), true);
  assert.equal(second[0][0].summary, 'A task started later');
});

test('an empty folder that later gains a non-child file records its new time and settles again', (t) => {
  const p = makeParent(t);
  backdate(p.childDir);
  const first = [];
  refreshSessionChildren({ ...p, runtime, stored: [], store: (id, kids, folderMs) => first.push(folderMs) });
  // A file that is not a child transcript moves the folder's own time.
  fs.writeFileSync(path.join(p.childDir, 'changes.jsonl'), JSON.stringify({ type: 'change' }) + '\n');
  const second = [];
  const storedBefore = Object.assign([], { folderModified: String(first[0]) });
  assert.equal(refreshSessionChildren({ ...p, runtime, stored: storedBefore, store: (id, kids, folderMs) => second.push({ kids, folderMs }) }), false);
  assert.equal(second.length, 1);
  assert.deepEqual(second[0].kids, []);
  assert.equal(second[0].folderMs, fs.statSync(p.childDir).mtimeMs);
  const storedAfter = Object.assign([], { folderModified: String(second[0].folderMs) });
  assert.equal(refreshSessionChildren({ ...p, runtime, stored: storedAfter, store: () => { throw new Error('must not list again'); } }), false);
});
