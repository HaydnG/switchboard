(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    Object.assign(root, factory());
  }
})(typeof window !== 'undefined' ? window : globalThis, function () {
  // A finished child is one Claude marked finished. omp records no finish state,
  // so for omp a child counts as running only while its last entry is recent.
  const RECENT_MS = 10 * 60 * 1000;

  function isChildRunning(child, now = Date.now()) {
    if (child.finished !== null && child.finished !== undefined) return !child.finished;
    const last = Date.parse(child.lastEntryAt);
    return Number.isFinite(last) && now - last < RECENT_MS;
  }

  function labelFor(child) {
    return child.agentType || child.model || 'agent';
  }

  // Token totals are counted from a child's transcript separately from the
  // scan. One entry per child holds the totals and the time its transcript was
  // at when they were counted. A running child is counted again once it has
  // written more, and the earlier totals are still shown until the new count
  // arrives. An entry also holds the count in progress, so refreshes during a
  // long count do not start another for the same file.
  const tokenTotals = new Map();

  function tokenKey(parentSessionId, child) {
    return `${parentSessionId}:${child.agentId}`;
  }

  // The count for a child whose transcript is at the time it was counted, or
  // null once the transcript has changed or was never counted.
  function childTokenTotals(parentSessionId, child) {
    const entry = tokenTotals.get(tokenKey(parentSessionId, child));
    if (!entry || entry.modified !== String(child.modified || '')) return null;
    return entry.totals;
  }

  // Resolves to the current totals, counting them first when needed. While
  // that count runs, the same promise is returned to every caller. The
  // earlier totals are returned if the count fails, and left out of date so
  // the count is tried again later.
  function childTokenTotalsCounted(parentSessionId, child, count) {
    const key = tokenKey(parentSessionId, child);
    const modified = String(child.modified || '');
    const entry = tokenTotals.get(key);
    if (entry?.counting) return entry.counting;
    if (entry && entry.modified === modified) return Promise.resolve(entry.totals);
    const previous = entry?.totals || null;
    const counting = Promise.resolve()
      .then(count)
      .then(totals => {
        if (!totals || totals.error) return previous;
        tokenTotals.set(key, { modified, totals, counting: null });
        return totals;
      });
    tokenTotals.set(key, { modified: null, totals: previous, counting });
    return counting;
  }

  function formatTokens(n) {
    const value = Number(n) || 0;
    if (value >= 1_000_000) return (value / 1_000_000).toFixed(1).replace(/\.0$/, '') + 'M';
    if (value >= 1_000) return (value / 1_000).toFixed(1).replace(/\.0$/, '') + 'k';
    return String(value);
  }

  // "3 agents · 1 running", or "1 agent" when nothing is running.
  function summarizeChildren(children, now = Date.now()) {
    if (!children || children.length === 0) return '';
    const running = children.filter(child => isChildRunning(child, now)).length;
    const noun = children.length === 1 ? 'agent' : 'agents';
    return running > 0 ? `${children.length} ${noun} · ${running} running` : `${children.length} ${noun}`;
  }

  function buildChildRow(child, totals) {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'session-child-item';
    row.dataset.agentId = child.agentId;
    row.title = 'Read this agent\u2019s transcript';
    const running = isChildRunning(child);
    row.classList.add(running ? 'child-running' : 'child-finished');

    const dot = document.createElement('span');
    dot.className = 'session-child-dot';
    dot.setAttribute('aria-hidden', 'true');

    const text = document.createElement('span');
    text.className = 'session-child-text';
    const name = document.createElement('span');
    name.className = 'session-child-summary';
    name.textContent = child.summary || child.agentId;
    name.title = child.summary || child.agentId;
    const meta = document.createElement('span');
    meta.className = 'session-child-meta';
    meta.textContent = childMetaText(child, totals);
    text.appendChild(name);
    text.appendChild(meta);

    row.appendChild(dot);
    row.appendChild(text);
    return row;
  }

  // The second line of a child row: its agent type or model, then its token
  // total once that has been counted.
  function childMetaText(child, totals) {
    const parts = [labelFor(child)];
    const tokens = formatTokens(Number(totals?.outputTokens) + Number(totals?.inputTokens));
    if (tokens !== '0') parts.push(tokens + ' tok');
    return parts.join(' \u00b7 ');
  }

  function buildChildrenList(children, { open } = {}, sessionId) {
    const list = document.createElement('div');
    list.className = 'session-children';
    list.hidden = !open;
    for (const child of children) {
      const row = buildChildRow(child, childTokenTotals(sessionId, child));
      row.dataset.parentSessionId = sessionId;
      list.appendChild(row);
    }
    return list;
  }

  function buildChildrenToggle(children, { open }, sessionId) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'session-children-toggle' + (open ? ' expanded' : '');
    button.dataset.sessionId = sessionId;
    button.setAttribute('aria-expanded', open ? 'true' : 'false');
    button.title = open ? 'Hide agents' : 'Show agents';
    const label = summarizeChildren(children);
    button.innerHTML = `<span class="session-children-arrow" aria-hidden="true"></span>${escapeChildText(label)}`;
    return button;
  }

  function escapeChildText(text) {
    const span = document.createElement('span');
    span.textContent = text;
    return span.innerHTML;
  }

  return {
    isChildRunning,
    summarizeChildren,
    formatTokens,
    buildChildrenToggle,
    buildChildrenList,
    childTokenTotals,
    childTokenTotalsCounted,
    childMetaText,
  };
});
