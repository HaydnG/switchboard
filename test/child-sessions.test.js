const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { readChildTranscript, OMP_TASK_PREFIX } = require('../child-sessions');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'switchboard-child-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const writeLines = (file, entries) => fs.writeFileSync(file, entries.map(e => JSON.stringify(e)).join('\n') + '\n');

const usage = (input, output) => ({ input_tokens: input, output_tokens: output });

test('a Claude child reads its description, type, model and finished state from .meta.json', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'agent-a1b2c3.jsonl');
  writeLines(file, [
    { type: 'user', timestamp: '2026-12-04T21:12:30.498Z', message: { role: 'user', content: 'Do the thing' } },
    { type: 'assistant', timestamp: '2026-12-04T22:19:30.670Z', message: { role: 'assistant', content: [{ type: 'text', text: 'Done' }], usage: usage(10, 20) } },
  ]);
  fs.writeFileSync(path.join(dir, 'agent-a1b2c3.meta.json'), JSON.stringify({
    agentType: 'general-purpose', description: 'Fix the flaky test', model: 'opus', finished: true,
  }));
  const child = readChildTranscript(file, 'claude', 'parent-1');
  assert.equal(child.agentId, 'a1b2c3');
  assert.equal(child.parentSessionId, 'parent-1');
  assert.equal(child.agentType, 'general-purpose');
  assert.equal(child.model, 'opus');
  assert.equal(child.summary, 'Fix the flaky test');
  assert.equal(child.finished, true);
  // The scan reads only the ends of a transcript, so token totals stay at zero.
  assert.equal(child.inputTokens, 0);
  assert.equal(child.outputTokens, 0);
  assert.equal(child.messageCount, 0);
  assert.equal(child.startedAt, '2026-12-04T21:12:30.498Z');
  assert.equal(child.lastEntryAt, '2026-12-04T22:19:30.670Z');
});

test('a Claude child with no finish state recorded leaves running to be decided by its last entry', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'agent-d4.jsonl');
  writeLines(file, [{ type: 'user', timestamp: '2026-12-05T10:00:00.000Z', message: { role: 'user', content: 'Still working' } }]);
  fs.writeFileSync(path.join(dir, 'agent-d4.meta.json'), JSON.stringify({ agentType: 'Explore', description: 'Look around' }));
  const child = readChildTranscript(file, 'claude', 'p');
  // Recording "not finished" here would show the child as running forever.
  assert.equal(child.finished, null);
  assert.equal(child.lastEntryAt, '2026-12-05T10:00:00.000Z');
  assert.equal(child.summary, 'Look around');
});

test('a Claude child with no meta file falls back to its first user message', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'agent-e5.jsonl');
  writeLines(file, [{ type: 'user', timestamp: '2026-12-05T10:00:00.000Z', message: { role: 'user', content: 'Read only, report back' } }]);
  const child = readChildTranscript(file, 'claude', 'p');
  assert.equal(child.summary, 'Read only, report back');
  assert.equal(child.agentType, null);
});

test('an unreadable or empty child transcript yields nothing', (t) => {
  const dir = tempDir(t);
  assert.equal(readChildTranscript(path.join(dir, 'missing.jsonl'), 'claude', 'p'), null);
  const empty = path.join(dir, 'agent-x.jsonl');
  fs.writeFileSync(empty, '');
  assert.equal(readChildTranscript(empty, 'claude', 'p'), null);
  const noText = path.join(dir, 'agent-y.jsonl');
  writeLines(noText, [{ type: 'assistant', message: { role: 'assistant', content: 'only output' } }]);
  assert.equal(readChildTranscript(noText, 'claude', 'p'), null);
});

test('an omp child names its parent and has the task wrapper stripped from its summary', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'GatherEvidence.jsonl');
  writeLines(file, [
    { type: 'session', id: 'c-1', timestamp: '2026-12-01T10:04:45.322Z', parentSession: '/sessions/parent.jsonl' },
    { type: 'message', timestamp: '2026-12-01T10:04:46.000Z', message: { role: 'user', content: [{ type: 'text', text: OMP_TASK_PREFIX + '\n\nFind the evidence.' }] } },
    { type: 'message', timestamp: '2026-12-01T10:05:00.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'Found it' }], usage: usage(5, 7) } },
  ]);
  const child = readChildTranscript(file, 'omp', 'parent-uuid');
  assert.equal(child.agentId, 'GatherEvidence');
  assert.equal(child.parentSessionId, 'parent-uuid');
  assert.equal(child.summary, 'Find the evidence.');
  assert.equal(child.finished, null);
  assert.equal(child.inputTokens, 0);
  assert.equal(child.outputTokens, 0);
});

test('an omp file that names no parent session is not a child', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, '__advisor.jsonl');
  writeLines(file, [
    { type: 'session', id: 'adv', timestamp: '2026-12-01T10:04:45.322Z' },
    { type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'advisor text' }] } },
  ]);
  assert.equal(readChildTranscript(file, 'omp', 'p'), null);
});

test('an omp child with only the wrapper and no task yields nothing', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'Empty.jsonl');
  writeLines(file, [
    { type: 'session', id: 'c-2', parentSession: '/sessions/parent.jsonl' },
    { type: 'message', message: { role: 'user', content: OMP_TASK_PREFIX } },
  ]);
  assert.equal(readChildTranscript(file, 'omp', 'p'), null);
});
