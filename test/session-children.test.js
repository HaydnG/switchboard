const test = require('node:test');
const assert = require('node:assert/strict');

const {
  isChildRunning,
  summarizeChildren,
  formatTokens,
  childMetaText,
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
