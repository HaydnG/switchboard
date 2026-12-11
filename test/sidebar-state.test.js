const test = require('node:test');
const assert = require('node:assert/strict');

const {
  shouldRenderProjectGroup,
  filterSessionsForGroupVisibility,
  projectHasAssignedUserGroups,
  expandUserGroupsForRunningFilter,
  sessionHasTag,
  filterSessionsByTag,
  collectSessionTags,
  keepTagIfUsed,
} = require('../public/sidebar-state');

test('default sidebar hides project groups when all sessions are truncated away', () => {
  assert.equal(shouldRenderProjectGroup({
    filteredCount: 3,
    visibleCount: 0,
    olderCount: 3,
    projectMatchedOnly: false,
  }), false);
});

test('sidebar still renders explicit project matches and visible session groups', () => {
  assert.equal(shouldRenderProjectGroup({
    filteredCount: 0,
    visibleCount: 0,
    olderCount: 0,
    projectMatchedOnly: true,
  }), true);

  assert.equal(shouldRenderProjectGroup({
    filteredCount: 1,
    visibleCount: 1,
    olderCount: 0,
    projectMatchedOnly: false,
  }), true);
});

test('filterSessionsForGroupVisibility hides archived sessions by default', () => {
  const sessions = [
    { sessionId: 'a', archived: false },
    { sessionId: 'b', archived: true },
  ];
  assert.deepEqual(
    filterSessionsForGroupVisibility(sessions),
    [{ sessionId: 'a', archived: false }],
  );
});

test('projectHasAssignedUserGroups detects assigned members even when stopped', () => {
  const groupsState = {
    groups: [{ id: 'g1', name: 'Backend', color: '#8088ff', order: 0 }],
    assignments: { s1: 'g1' },
  };
  const projectSessions = [{ sessionId: 's1', archived: false, modified: '2026-01-01T00:00:00Z' }];
  assert.equal(projectHasAssignedUserGroups(groupsState, projectSessions), true);
});

test('expandUserGroupsForRunningFilter excludes groups with no visible sessions', () => {
  const groupsState = {
    groups: [{ id: 'g1', name: 'Backend', color: '#8088ff', order: 0 }],
    assignments: { s1: 'g1', s2: 'g1' },
  };
  const projectSessions = [
    { sessionId: 's1', archived: false, modified: '2026-01-02T00:00:00Z' },
    { sessionId: 's2', archived: false, modified: '2026-01-01T00:00:00Z' },
  ];
  const runningOnly = [{ sessionId: 's1', archived: false, modified: '2026-01-02T00:00:00Z' }];
  const filteredGrouped = [{ group: groupsState.groups[0], sessions: runningOnly }];

  const expanded = expandUserGroupsForRunningFilter(groupsState, projectSessions, []);

  assert.equal(expanded.grouped.length, 0);
  assert.deepEqual([...expanded.assignedSessionIds], []);
});

test('a tag matches regardless of case and a session with no tags matches none', () => {
  const session = { sessionId: 's1', tags: ['Review', 'checkout'] };
  assert.equal(sessionHasTag(session, 'review'), true);
  assert.equal(sessionHasTag(session, 'CHECKOUT'), true);
  assert.equal(sessionHasTag(session, 'urgent'), false);
  assert.equal(sessionHasTag({ sessionId: 's2' }, 'review'), false);
});

test('with no tag chosen every session is kept, and with one only matching sessions stay', () => {
  const sessions = [
    { sessionId: 'a', tags: ['review'] },
    { sessionId: 'b', tags: ['urgent'] },
    { sessionId: 'c' },
  ];
  assert.deepEqual(filterSessionsByTag(sessions, ''), sessions);
  assert.deepEqual(filterSessionsByTag(sessions, 'review').map(s => s.sessionId), ['a']);
});

test('tags are collected with a count of the sessions carrying each, most used first', () => {
  // "Review" and "review" are one tag, counted together and shown by the
  // spelling that appears first.
  const projects = [
    { sessions: [{ tags: ['review'] }, { tags: ['Review', 'urgent'] }] },
    { sessions: [{ tags: ['checkout'] }, { tags: ['urgent'] }] },
  ];
  assert.deepEqual(collectSessionTags(projects), [
    { name: 'review', count: 2 },
    { name: 'urgent', count: 2 },
    { name: 'checkout', count: 1 },
  ]);
});

test('no sessions and no tags give an empty tag list', () => {
  assert.deepEqual(collectSessionTags([]), []);
  assert.deepEqual(collectSessionTags([{ sessions: [{ tags: [] }, {}] }]), []);
});

test('a saved tag that sessions still carry is kept, whatever its case', () => {
  const projects = [{ sessions: [{ tags: ['Checkout'] }, { tags: ['review'] }] }];
  assert.equal(keepTagIfUsed('review', projects), 'review');
  assert.equal(keepTagIfUsed('checkout', projects), 'checkout');
});

test('a saved tag that no session carries any more is cleared', () => {
  const projects = [{ sessions: [{ tags: ['review'] }] }];
  assert.equal(keepTagIfUsed('urgent', projects), '');
  assert.equal(keepTagIfUsed('urgent', []), '');
  assert.equal(keepTagIfUsed('urgent', [{ sessions: [{}] }]), '');
  assert.equal(keepTagIfUsed('', projects), '');
});
