const test = require('node:test');
const assert = require('node:assert/strict');

const {
  isChildRunning,
  summarizeChildren,
  formatTokens,
  childMetaText,
  childTokenTotals,
  childTokenTotalsCounted,
} = require('../public/session-children');

const NOW = Date.parse('2026-12-11T12:00:00.000Z');
const child = (overrides = {}) => ({ agentId: 'a1', summary: 'Task', finished: true, outputTokens: 0, inputTokens: 0, ...overrides });

test('a Claude child is running until its metadata marks it finished', () => {
  assert.equal(isChildRunning(child({ finished: false })), true);
  assert.equal(isChildRunning(child({ finished: true })), false);
});

test('an omp child, which has no finish state, is running while its last entry is recent', () => {
  const recent = child({ finished: null, lastEntryAt: new Date(NOW - 60_000).toISOString() });
  const old = child({ finished: null, lastEntryAt: new Date(NOW - 60 * 60_000).toISOString() });
  const none = child({ finished: null });
  assert.equal(isChildRunning(recent, NOW), true);
  assert.equal(isChildRunning(old, NOW), false);
  assert.equal(isChildRunning(none, NOW), false);
});

test('a parent with no children has no summary', () => {
  assert.equal(summarizeChildren([], NOW), '');
  assert.equal(summarizeChildren(null, NOW), '');
});

test('the summary counts agents and names how many are running', () => {
  assert.equal(summarizeChildren([child()], NOW), '1 agent');
  assert.equal(summarizeChildren([child(), child()], NOW), '2 agents');
  const running = child({ finished: null, lastEntryAt: new Date(NOW - 1000).toISOString() });
  assert.equal(summarizeChildren([child(), running, child()], NOW), '3 agents · 1 running');
});

test('token counts are shortened for display', () => {
  assert.equal(formatTokens(0), '0');
  assert.equal(formatTokens(950), '950');
  assert.equal(formatTokens(1000), '1k');
  assert.equal(formatTokens(193690), '193.7k');
  assert.equal(formatTokens(72_184_968), '72.2M');
});

test('before a token count exists, a child row shows only its agent type', () => {
  assert.equal(childMetaText(child({ agentType: 'Explore' }), null), 'Explore');
  assert.equal(childMetaText(child({}), undefined), 'agent');
});

test('once counted, a child row shows its agent type and token total', () => {
  assert.equal(childMetaText(child({ agentType: 'Explore' }), { inputTokens: 100, outputTokens: 198700 }), 'Explore · 198.8k tok');
  assert.equal(childMetaText(child({ model: 'opus' }), { inputTokens: 0, outputTokens: 0 }), 'opus');
});

test('the wording comes from the counted totals, not from the child record', () => {
  // The scan leaves a child's own token fields at zero.
  assert.equal(childMetaText(child({ agentType: 'Explore', outputTokens: 999999 }), { inputTokens: 0, outputTokens: 0 }), 'Explore');
});

test('a child is counted once, and its totals are then kept', async () => {
  const a = { agentId: 'c1', modified: '10' };
  let counts = 0;
  const count = async () => { counts += 1; return { inputTokens: 1, outputTokens: 2 }; };
  assert.deepEqual(await childTokenTotalsCounted('counted-once', a, count), { inputTokens: 1, outputTokens: 2 });
  assert.deepEqual(childTokenTotals('counted-once', a), { inputTokens: 1, outputTokens: 2 });
  assert.deepEqual(await childTokenTotalsCounted('counted-once', a, count), { inputTokens: 1, outputTokens: 2 });
  assert.equal(counts, 1);
});

test('a running child is counted again once its transcript has changed', async () => {
  const before = { agentId: 'c1', modified: '10' };
  const after = { agentId: 'c1', modified: '20' };
  let counts = 0;
  const count = async () => { counts += 1; return { inputTokens: counts, outputTokens: counts }; };
  await childTokenTotalsCounted('recounted', before, count);
  // The earlier totals stay available while the new count runs.
  assert.deepEqual(childTokenTotals('recounted', after), { inputTokens: 1, outputTokens: 1 });
  assert.deepEqual(await childTokenTotalsCounted('recounted', after, count), { inputTokens: 2, outputTokens: 2 });
  assert.equal(counts, 2);
});

test('the same agent under a different parent is counted separately', async () => {
  const count = async () => ({ inputTokens: 0, outputTokens: 1 });
  await childTokenTotalsCounted('separate-parent', { agentId: 'c1', modified: '10' }, count);
  assert.equal(childTokenTotals('other-parent', { agentId: 'c1', modified: '10' }), null);
});

test('a count already running is shared instead of started again', async () => {
  const a = { agentId: 'c1', modified: '10' };
  let finish;
  let counts = 0;
  const count = () => { counts += 1; return new Promise(resolve => { finish = resolve; }); };
  const first = childTokenTotalsCounted('shared-count', a, count);
  const second = childTokenTotalsCounted('shared-count', a, count);
  // The count starts on the next tick; both callers must share that one count.
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(counts, 1);
  finish({ inputTokens: 5, outputTokens: 5 });
  assert.deepEqual(await first, { inputTokens: 5, outputTokens: 5 });
  assert.deepEqual(await second, { inputTokens: 5, outputTokens: 5 });
  assert.equal(counts, 1);
});

test('a failed count keeps the earlier totals and allows another attempt', async () => {
  const a = { agentId: 'c1', modified: '10' };
  await childTokenTotalsCounted('failed-count', a, async () => ({ inputTokens: 7, outputTokens: 8 }));
  const changed = { agentId: 'c1', modified: '20' };
  const result = await childTokenTotalsCounted('failed-count', changed, async () => ({ error: 'not found' }));
  assert.deepEqual(result, { inputTokens: 7, outputTokens: 8 });
  assert.deepEqual(childTokenTotals('failed-count', changed), { inputTokens: 7, outputTokens: 8 });
  // A later call counts again rather than repeating the failed result.
  const changedAgain = { agentId: 'c1', modified: '30' };
  let attempts = 0;
  assert.deepEqual(await childTokenTotalsCounted('failed-count', changedAgain, async () => { attempts += 1; return { inputTokens: 9, outputTokens: 9 }; }), { inputTokens: 9, outputTokens: 9 });
  assert.equal(attempts, 1);
  assert.deepEqual(childTokenTotals('failed-count', changedAgain), { inputTokens: 9, outputTokens: 9 });
});
