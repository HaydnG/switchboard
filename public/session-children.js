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

  function buildChildRow(child) {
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
    const parts = [labelFor(child)];
    const tokens = formatTokens(Number(child.outputTokens) + Number(child.inputTokens));
    if (tokens !== '0') parts.push(tokens + ' tok');
    meta.textContent = parts.join(' · ');
    text.appendChild(name);
    text.appendChild(meta);

    row.appendChild(dot);
    row.appendChild(text);
    return row;
  }

  function buildChildrenList(children, { open } = {}, sessionId) {
    const list = document.createElement('div');
    list.className = 'session-children';
    list.hidden = !open;
    for (const child of children) {
      const row = buildChildRow(child);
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
  };
});
