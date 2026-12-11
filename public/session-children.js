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
  // scan. One entry per child holds the totals, the transcript time they were
  // counted at, and a count in progress when one is running.
  const tokenTotals = new Map();

  function tokenKey(parentSessionId, child) {
    return `${parentSessionId}:${child.agentId}`;
  }

  // The totals counted for a child so far. A running child's earlier totals
  // stay on its row while a new count runs, and come back if that count fails.
  function childTokenTotals(parentSessionId, child) {
    return tokenTotals.get(tokenKey(parentSessionId, child))?.totals || null;
  }

  // Resolves to totals current for the child's transcript time, counting them
  // first when none are. Every caller during a count shares that one count.
  function childTokenTotalsCounted(parentSessionId, child, count) {
    const key = tokenKey(parentSessionId, child);
    const modified = String(child.modified || '');
    const entry = tokenTotals.get(key);
    if (entry?.counting) return entry.counting;
    if (entry && entry.modified === modified && entry.totals) return Promise.resolve(entry.totals);
    const settled = { modified: entry?.modified ?? null, totals: entry?.totals ?? null, counting: null };
    const counting = Promise.resolve()
      .then(count)
      .then(
        totals => {
          if (!totals || totals.error) {
            // Leave the entry as it was, so a later call counts again.
            tokenTotals.set(key, settled);
            return settled.totals;
          }
          const current = { modified, totals, counting: null };
          tokenTotals.set(key, current);
          return totals;
        },
        () => {
          tokenTotals.set(key, settled);
          return settled.totals;
        },
      );
    tokenTotals.set(key, { modified: null, totals: settled.totals, counting });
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
      // A stable id lets the sidebar's diff keep each row with its own agent
      // when a refresh re-sorts the children, so a focused row stays put.
      row.id = 'child-' + sessionId + '-' + child.agentId.replace(/[^\w-]/g, '_');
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
