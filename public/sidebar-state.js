(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    Object.assign(root, factory());
  }
})(typeof window !== 'undefined' ? window : globalThis, function () {
  function shouldRenderProjectGroup({
    visibleCount = 0,
    projectMatchedOnly = false,
  } = {}) {
    return projectMatchedOnly || visibleCount > 0;
  }

  // Archive-only filter for group visibility — used when "running only" is on so
  // user-defined groups stay visible after all members are stopped.
  function filterSessionsForGroupVisibility(sessions, { showArchived = false, searchActive = false } = {}) {
    if (showArchived || searchActive) return sessions;
    return sessions.filter(s => !s.archived);
  }

  function projectHasAssignedUserGroups(groupsState, projectSessions, options = {}) {
    if (!groupsState || !Array.isArray(groupsState.groups) || groupsState.groups.length === 0) return false;
    const groupIds = new Set(groupsState.groups.map(g => g.id));
    const visible = filterSessionsForGroupVisibility(projectSessions, options);
    return visible.some(session => {
      const gid = groupsState.assignments?.[session.sessionId];
      return gid && groupIds.has(gid);
    });
  }

  // Running-only views must not render empty groups. Preserve only assignments
  // represented by visible sessions so callers can hide empty group containers.
  function expandUserGroupsForRunningFilter(groupsState, projectSessions, filteredGrouped, options = {}) {
    if (!groupsState || !Array.isArray(groupsState.groups)) {
      return { grouped: filteredGrouped || [], assignedSessionIds: new Set() };
    }

    const assignedSessionIds = new Set();
    for (const entry of filteredGrouped || []) {
      for (const session of entry.sessions || []) {
        assignedSessionIds.add(session.sessionId);
      }
    }
    return { grouped: filteredGrouped || [], assignedSessionIds };
  }

  // Tag names match regardless of case, so "Review" and "review" are one tag.
  function sessionHasTag(session, tag) {
    const wanted = String(tag).toLowerCase();
    return (session.tags || []).some(name => String(name).toLowerCase() === wanted);
  }

  // With no tag chosen every session is kept.
  function filterSessionsByTag(sessions, tag) {
    if (!tag) return sessions;
    return sessions.filter(session => sessionHasTag(session, tag));
  }

  // The distinct tags across sessions, each with how many sessions carry it,
  // most used first and then alphabetically.
  function collectSessionTags(projects) {
    const counts = new Map();
    const canonical = new Map();
    for (const project of projects || []) {
      for (const session of project.sessions || []) {
        for (const name of session.tags || []) {
          const key = String(name).toLowerCase();
          if (!canonical.has(key)) canonical.set(key, String(name));
          counts.set(key, (counts.get(key) || 0) + 1);
        }
      }
    }
    return [...counts.entries()]
      .map(([key, count]) => ({ name: canonical.get(key), count }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  }

  // A saved tag that no session carries any more leaves the sidebar empty with
  // no visible reason, so it is dropped.
  function keepTagIfUsed(tag, projects) {
    if (!tag) return '';
    return collectSessionTags(projects).some(entry => entry.name.toLowerCase() === String(tag).toLowerCase())
      ? tag
      : '';
  }

  return {
    shouldRenderProjectGroup,
    filterSessionsForGroupVisibility,
    projectHasAssignedUserGroups,
    expandUserGroupsForRunningFilter,
    sessionHasTag,
    filterSessionsByTag,
    collectSessionTags,
    keepTagIfUsed,
  };
});
