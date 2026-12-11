// --- Sidebar rendering ---
// Depends on globals: sidebarContent, openSessions, activeSessionId, activePtyIds,
// pendingSessions, sessionMap, lastActivityTime, sortedOrder, searchMatchIds,
// searchMatchProjectPaths, showStarredOnly, showRunningOnly, showTodayOnly,
// visibleSessionCount, sessionMaxAgeDays, attentionSessions, responseReadySessions,
// sessionBusyState, cachedProjects, cachedAllProjects, gridCards, gridViewActive (app.js)
// Depends on: cleanDisplayName, formatDate, escapeHtml (utils.js), ICONS (icons.js),
// showSession (terminal-manager.js), confirmAndStopSession, pollActiveSessions,
// showNewSessionPopover, openSettingsViewer, showResumeSessionDialog,
// showJsonlViewer, showTimelineViewer, forkSession, openSession, loadProjects (app.js/dialogs.js)
// Depends on: buildChildrenToggle, buildChildrenList (session-children.js)

function slugId(slug) {
  return 'slug-' + slug.replace(/[^a-zA-Z0-9_-]/g, '_');
}

// Sessions whose child agents are listed under them in the sidebar.
const expandedChildSessions = new Set();

function groupDomId(groupId) {
  return 'group-' + String(groupId).replace(/[^a-zA-Z0-9_-]/g, '_');
}

function folderId(projectPath) {
  return 'project-' + projectPath.replace(/[^a-zA-Z0-9_-]/g, '_');
}

function getSessionRuntimeState() {
  return {
    activePtyIds,
    attentionSessions,
    responseReadySessions,
    sessionBusyState,
    openSessions,
    lastActivityTime,
    inboxArrivalTime,
    activeSessionId,
  };
}

function getSessionProjectLabel(session) {
  return session.projectPath ? session.projectPath.split('/').filter(Boolean).slice(-2).join('/') : 'Other';
}

function getAllRenderableSessions(projects) {
  const sessionsById = new Map();
  for (const project of projects) {
    for (const session of project.sessions || []) {
      sessionsById.set(session.sessionId, session);
    }
  }
  return [...sessionsById.values()];
}

const sidebarSelectedSessionIds = new Set();

function clearSidebarSelection() {
  sidebarSelectedSessionIds.clear();
  sidebarContent.querySelectorAll('.session-item.bulk-selected').forEach(item => {
    item.classList.remove('bulk-selected');
    item.setAttribute('aria-selected', 'false');
  });
  document.querySelector('.sidebar-selection-bar')?.remove();
}

function renderSidebarSelectionBar() {
  document.querySelector('.sidebar-selection-bar')?.remove();
  if (sidebarSelectedSessionIds.size === 0) return;

  const bar = document.createElement('div');
  bar.className = 'sidebar-selection-bar';
  bar.setAttribute('role', 'toolbar');
  bar.setAttribute('aria-label', 'Selected session actions');

  const count = document.createElement('strong');
  count.textContent = `${sidebarSelectedSessionIds.size} selected`;

  const groupSelect = document.createElement('select');
  groupSelect.className = 'sidebar-selection-group';
  groupSelect.setAttribute('aria-label', 'Move selected sessions to group');
  groupSelect.innerHTML = '<option value="">Move to group…</option><option value="__none__">Ungroup</option>';
  for (const group of [...(groupsState?.groups || [])].sort(
    (left, right) => (left.order ?? 0) - (right.order ?? 0),
  )) {
    const option = document.createElement('option');
    option.value = group.id;
    option.textContent = group.name;
    groupSelect.appendChild(option);
  }
  groupSelect.onchange = () => {
    const groupId = groupSelect.value === '__none__' ? null : groupSelect.value;
    if (groupSelect.value) {
      for (const sessionId of sidebarSelectedSessionIds) {
        assignSessionToGroup(sessionId, groupId);
      }
      clearSidebarSelection();
    }
  };

  const archive = document.createElement('button');
  archive.type = 'button';
  archive.className = 'sidebar-selection-archive';
  archive.textContent = 'Archive';
  archive.onclick = async () => {
    const sessions = [...sidebarSelectedSessionIds]
      .map(sessionId => sessionMap.get(sessionId))
      .filter(Boolean);
    const confirmed = await showControlDialog({
      title: 'Archive Selected Sessions',
      message: 'Running selections will be stopped first. Session files are not deleted.',
      confirmLabel: `Archive ${sessions.length}`,
      tone: 'warning',
      details: {
        Sessions: sessions.length,
        Running: sessions.filter(session => activePtyIds.has(session.sessionId)).length,
      },
    });
    if (!confirmed) return;
    for (const session of sessions) {
      if (activePtyIds.has(session.sessionId)) await window.api.stopSession(session.sessionId);
      await window.api.archiveSession(session.sessionId, 1);
      session.archived = 1;
    }
    clearSidebarSelection();
    await loadProjects();
    showControlToast({ message: `${sessions.length} sessions archived.` });
  };

  const clear = document.createElement('button');
  clear.type = 'button';
  clear.className = 'sidebar-selection-clear';
  clear.textContent = 'Clear';
  clear.onclick = clearSidebarSelection;

  bar.append(count, groupSelect, archive, clear);
  document.getElementById('sidebar')?.appendChild(bar);
}

function toggleSidebarSelection(sessionId) {
  if (sidebarSelectedSessionIds.has(sessionId)) sidebarSelectedSessionIds.delete(sessionId);
  else sidebarSelectedSessionIds.add(sessionId);
  const item = document.getElementById(`si-${sessionId}`);
  item?.classList.toggle('bulk-selected', sidebarSelectedSessionIds.has(sessionId));
  item?.setAttribute(
    'aria-selected',
    sidebarSelectedSessionIds.has(sessionId) ? 'true' : 'false',
  );
  renderSidebarSelectionBar();
}

function shortSessionLabel(session) {
  return cleanDisplayName(session.name || session.aiTitle || session.summary) || session.sessionId;
}

function showSpringCleaningDialog() {
  const overlay = document.createElement('div');
  overlay.className = 'spring-cleaning-overlay';

  const dialog = document.createElement('div');
  dialog.className = 'spring-cleaning-dialog';
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-labelledby', 'spring-cleaning-title');

  let ageDays = DEFAULT_CLEANUP_AGE_DAYS;
  let candidates = [];
  let abandonedCandidates = [];
  let selectedIds = new Set();

  dialog.innerHTML = `
    <div class="spring-cleaning-header">
      <div>
        <div class="spring-cleaning-kicker">Spring Cleaning</div>
        <h3 id="spring-cleaning-title">Hide Old Sessions</h3>
        <p>Archive clutter from the sidebar: old stopped sessions, plus barely-used sessions that were abandoned early. Session files are not deleted, and you can undo immediately after cleanup.</p>
      </div>
      <button type="button" class="spring-cleaning-close-btn" aria-label="Close spring cleaning">&times;</button>
    </div>
    <div class="spring-cleaning-controls">
      <span>Older than</span>
      <div class="spring-cleaning-age-options" role="group" aria-label="Session age threshold"></div>
    </div>
    <div class="spring-cleaning-summary"></div>
    <div class="spring-cleaning-list"></div>
    <div class="spring-cleaning-actions">
      <button type="button" class="spring-cleaning-cancel-btn">Cancel</button>
      <button type="button" class="spring-cleaning-archive-btn">Archive Selected</button>
    </div>
  `;

  const ageOptionsEl = dialog.querySelector('.spring-cleaning-age-options');
  const summaryEl = dialog.querySelector('.spring-cleaning-summary');
  const listEl = dialog.querySelector('.spring-cleaning-list');
  const archiveBtn = dialog.querySelector('.spring-cleaning-archive-btn');

  function close() {
    overlay.remove();
    document.removeEventListener('keydown', onKey);
  }

  function refreshCandidates() {
    // Abandoned-short is the more specific classification, so compute it first and
    // give it priority. A trivially-small stale session would otherwise also match
    // the generic age filter (its inactivity window overlaps), so we pull those out
    // of the age-based list rather than the other way around — otherwise the
    // abandoned category would be deduped to empty at the default age threshold.
    abandonedCandidates = getAbandonedShortSessions(getAllRenderableSessions(cachedAllProjects), {
      activePtyIds,
      lastActivityTime,
    });
    const abandonedIds = new Set(abandonedCandidates.map(item => item.session.sessionId));
    candidates = getSpringCleaningCandidates(cachedAllProjects, {
      ageDays,
      activePtyIds,
      lastActivityTime,
    }).filter(item => !abandonedIds.has(item.session.sessionId));
    selectedIds = new Set([
      ...candidates.map(item => item.session.sessionId),
      ...abandonedCandidates.map(item => item.session.sessionId),
    ]);
    renderBody();
  }

  function renderAgeOptions() {
    ageOptionsEl.innerHTML = '';
    for (const days of CLEANUP_AGE_PRESETS) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'spring-cleaning-age-btn' + (days === ageDays ? ' active' : '');
      button.textContent = `${days} days`;
      button.addEventListener('click', () => {
        ageDays = days;
        renderAgeOptions();
        refreshCandidates();
      });
      ageOptionsEl.appendChild(button);
    }
  }

  function renderCategoryRow(item, metaText) {
    const session = item.session;
    const row = document.createElement('label');
    row.className = 'spring-cleaning-row';

    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = selectedIds.has(session.sessionId);
    checkbox.addEventListener('change', () => {
      if (checkbox.checked) selectedIds.add(session.sessionId);
      else selectedIds.delete(session.sessionId);
      renderBody();
    });
    row.appendChild(checkbox);

    const info = document.createElement('span');
    info.className = 'spring-cleaning-row-info';
    const title = document.createElement('span');
    title.className = 'spring-cleaning-row-title';
    title.textContent = shortSessionLabel(session);
    const meta = document.createElement('span');
    meta.className = 'spring-cleaning-row-meta';
    meta.textContent = metaText(item);
    info.appendChild(title);
    info.appendChild(meta);
    row.appendChild(info);

    return row;
  }

  function renderCategory(category) {
    if (category.items.length === 0) return;

    const section = document.createElement('section');
    section.className = 'spring-cleaning-category';

    const heading = document.createElement('div');
    heading.className = 'spring-cleaning-category-title';
    heading.innerHTML = `<span>${escapeHtml(category.label)} · ${category.items.length}</span>`;
    if (category.description) {
      heading.title = category.description;
      const desc = document.createElement('span');
      desc.className = 'spring-cleaning-category-desc';
      desc.textContent = category.description;
      heading.appendChild(desc);
    }
    section.appendChild(heading);

    const byProject = new Map();
    for (const item of category.items) {
      const key = item.projectPath || 'Other';
      if (!byProject.has(key)) byProject.set(key, []);
      byProject.get(key).push(item);
    }

    for (const [, items] of byProject) {
      const group = document.createElement('div');
      group.className = 'spring-cleaning-group';

      const header = document.createElement('div');
      header.className = 'spring-cleaning-group-title';
      header.textContent = `${items[0].projectLabel} · ${items.length}`;
      group.appendChild(header);

      for (const item of items) {
        group.appendChild(renderCategoryRow(item, category.metaText));
      }

      section.appendChild(group);
    }

    listEl.appendChild(section);
  }

  function renderBody() {
    const allCandidates = [...candidates, ...abandonedCandidates];
    const summary = summarizeSpringCleaningSelection(allCandidates, selectedIds);
    summaryEl.textContent = allCandidates.length
      ? `${summary.selectedCount} of ${allCandidates.length} sessions selected across ${summary.projectCount} project${summary.projectCount === 1 ? '' : 's'}.`
      : `No stopped, unpinned sessions older than ${ageDays} days, and nothing abandoned early.`;
    archiveBtn.disabled = summary.selectedCount === 0;
    archiveBtn.textContent = summary.selectedCount === 0
      ? 'Archive Selected'
      : `Archive ${summary.selectedCount} Selected`;

    listEl.innerHTML = '';
    if (allCandidates.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'spring-cleaning-empty';
      empty.textContent = 'Nothing to clean up right now.';
      listEl.appendChild(empty);
      return;
    }

    renderCategory({
      label: `Older than ${ageDays} days`,
      items: candidates,
      metaText: item => `${item.ageDays} days old · ${item.session.messageCount || 0} msgs`,
    });

    renderCategory({
      label: 'Abandoned short sessions',
      description: 'Barely-used sessions: few messages, few turns, and inactive for a couple of days.',
      items: abandonedCandidates,
      metaText: item => `${item.ageDays} days old · ${item.session.messageCount || 0} msgs · ${item.session.userMessageCount || 0} turns`,
    });
  }

  archiveBtn.addEventListener('click', async () => {
    const ids = [...selectedIds];
    if (ids.length === 0) return;
    for (const id of ids) {
      await window.api.archiveSession(id, 1);
      const session = sessionMap.get(id);
      if (session) session.archived = 1;
    }
    close();
    loadProjects();
    if (typeof playSpringCleaningParticles === 'function') {
      playSpringCleaningParticles('confetti', document.body);
    }
    showControlToast({
      message: `Archived ${ids.length} old session${ids.length === 1 ? '' : 's'}.`,
      actionLabel: 'Undo',
      onAction: async () => {
        for (const id of ids) {
          await window.api.archiveSession(id, 0);
          const session = sessionMap.get(id);
          if (session) session.archived = 0;
        }
        loadProjects();
      },
    });
  });

  dialog.querySelector('.spring-cleaning-close-btn').addEventListener('click', close);
  dialog.querySelector('.spring-cleaning-cancel-btn').addEventListener('click', close);
  overlay.addEventListener('click', event => { if (event.target === overlay) close(); });
  function onKey(event) { if (event.key === 'Escape') close(); }
  document.addEventListener('keydown', onKey);

  overlay.appendChild(dialog);
  document.body.appendChild(overlay);
  if (typeof playSpringCleaningParticles === 'function') {
    playSpringCleaningParticles('leaves', overlay);
  }
  renderAgeOptions();
  refreshCandidates();
  dialog.querySelector('.spring-cleaning-close-btn').focus();
}

function buildAttentionInbox(projects) {
  // Hidden until the toolbar toggle opts in. Missing flag stays off.
  if (typeof showAttentionPanel === 'undefined' || !showAttentionPanel) return null;
  const items = getAttentionInboxItems(getAllRenderableSessions(projects), getSessionRuntimeState());
  if (items.length === 0) return null;

  const section = document.createElement('section');
  section.className = 'attention-inbox';
  section.setAttribute('aria-label', 'Sessions needing attention');

  const header = document.createElement('div');
  header.className = 'attention-inbox-header';
  header.innerHTML = `
    <span>Attention</span>
    <div class="attention-inbox-header-actions">
      <span>${items.length}</span>
      <button type="button" class="attention-inbox-next-btn" title="Focus next session needing attention">Focus next</button>
    </div>
  `;
  section.appendChild(header);

  const list = document.createElement('div');
  list.className = 'attention-inbox-list';

  for (const { session, status } of items) {
    // A div (not <button>) so the row can host nested quick-action buttons;
    // rebindSidebarEvents makes it keyboard-operable via makeButtonLike.
    const row = document.createElement('div');
    row.className = `attention-inbox-item ${status.className}`;
    row.dataset.sessionId = session.sessionId;

    const displayName = cleanDisplayName(session.name || session.aiTitle || session.summary) || session.sessionId;
    const modified = lastActivityTime.get(session.sessionId) || new Date(session.modified);
    const timeStr = formatDate(modified);
    const group = (typeof getGroupForSession === 'function' && typeof groupsState !== 'undefined')
      ? getGroupForSession(groupsState, session.sessionId)
      : null;
    const groupChip = group
      ? `<span class="attention-inbox-group-dot" style="background:${escapeHtml(group.color)}"></span>${escapeHtml(group.name)} · `
      : '';
    const agentTask = agentTaskBySession.get(session.sessionId)
      || openSessions.get(session.sessionId)?.agentTask
      || '';
    const reservesTaskLine = status.key === 'busy' || status.key === 'running';
    const taskLine = reservesTaskLine
      ? `<span class="attention-inbox-task${agentTask ? '' : ' is-empty'}" title="${escapeHtml(agentTask)}">${agentTask ? escapeHtml(agentTask) : '&nbsp;'}</span>`
      : '';
    row.innerHTML = `
      <span class="status-pill attention-inbox-status">${escapeHtml(status.label)}</span>
      <span class="attention-inbox-title">${escapeHtml(displayName)}</span>
      ${taskLine}
      <span class="attention-inbox-meta">${groupChip}${escapeHtml(getSessionProjectLabel(session))} · ${escapeHtml(timeStr)}</span>
    `;
    const actionsBar = typeof buildQuickActionsBar === 'function' ? buildQuickActionsBar(session.sessionId) : null;
    if (actionsBar) row.appendChild(actionsBar);
    list.appendChild(row);
  }

  section.appendChild(list);
  return section;
}

// User-defined group section (spec 07). Mirrors buildSlugGroup but is keyed by
// a stable, persisted group id, carries the group's color, and rolls up status
// counts so a collapsed group still signals attention.
function buildUserGroup(group, sessions, bodyNode) {
  const container = document.createElement('div');
  const id = groupDomId(group.id);
  const collapsed = getCollapsedGroups().has(id);
  container.className = collapsed ? 'user-group collapsed' : 'user-group';
  container.id = id;
  container.dataset.groupId = group.id;
  container.style.setProperty('--user-group-color', group.color);

  const counts = getStatusCounts(sessions, getSessionRuntimeState());
  const hasRunning = sessions.some(s => activePtyIds.has(s.sessionId));
  const hasBusy = sessions.some(s => sessionBusyState.get(s.sessionId));

  const header = document.createElement('div');
  header.className = 'user-group-header';

  const row = document.createElement('div');
  row.className = 'user-group-row';

  const expand = document.createElement('span');
  expand.className = 'user-group-expand';
  expand.innerHTML = '<span class="arrow">&#9654;</span>';

  // Folder glyph carries the group's accent colour and doubles as the
  // collapsed/expanded affordance (closed vs open folder is swapped in CSS).
  const folder = document.createElement('span');
  folder.className = 'user-group-folder';
  folder.innerHTML = `<span class="folder-closed">${ICONS.folder(15)}</span><span class="folder-open">${ICONS.folderOpen(15)}</span>`;

  const info = document.createElement('div');
  info.className = 'user-group-info';

  const nameEl = document.createElement('div');
  nameEl.className = 'user-group-name';
  nameEl.textContent = group.name;

  const meta = document.createElement('div');
  meta.className = 'user-group-meta';
  meta.innerHTML = `<span class="user-group-status-dot${hasRunning ? ' running' : ''}${hasBusy ? ' busy' : ''}"></span><span class="user-group-count">${sessions.length} session${sessions.length === 1 ? '' : 's'}</span>`;

  const chips = document.createElement('span');
  chips.className = 'user-group-chips';
  if (counts.attention > 0) {
    const chip = document.createElement('span');
    chip.className = 'user-group-chip status-needs-attention';
    chip.textContent = String(counts.attention);
    chip.title = `${counts.attention} need${counts.attention === 1 ? 's' : ''} attention`;
    chips.appendChild(chip);
  }
  if (counts.ready > 0) {
    const chip = document.createElement('span');
    chip.className = 'user-group-chip status-response-ready';
    chip.textContent = String(counts.ready);
    chip.title = `${counts.ready} ready`;
    chips.appendChild(chip);
  }

  // One-click launcher for every session in the group (attach running ones,
  // resume the rest). Hidden until header hover, mirroring the menu button.
  const launchBtn = document.createElement('button');
  if (sessions.length > 0) {
    const launchLabel = `Launch all ${sessions.length} session${sessions.length === 1 ? '' : 's'} in ${group.name}`;
    launchBtn.className = 'user-group-launch-btn';
    launchBtn.title = launchLabel;
    launchBtn.setAttribute('aria-label', launchLabel);
    launchBtn.innerHTML = '<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>';
  }

  const newBtn = document.createElement('button');
  newBtn.className = 'user-group-new-btn';
  newBtn.title = 'New session in group';
  newBtn.setAttribute('aria-label', `New session in ${group.name}`);
  newBtn.innerHTML = '<svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.5"><line x1="6" y1="2" x2="6" y2="10"/><line x1="2" y1="6" x2="10" y2="6"/></svg>';

  const menuBtn = document.createElement('button');
  menuBtn.className = 'user-group-menu-btn';
  menuBtn.title = 'Group options';
  menuBtn.setAttribute('aria-label', `Options for ${group.name}`);
  menuBtn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><circle cx="5" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="19" cy="12" r="2"/></svg>';

  info.appendChild(nameEl);
  info.appendChild(meta);
  row.appendChild(expand);
  row.appendChild(folder);
  row.appendChild(info);
  // Roll-up attention/ready chips sit on the right of the header so a collapsed
  // group still signals supervision needs; only mount them when non-empty so an
  // empty span doesn't introduce a stray flex gap.
  if (chips.childElementCount > 0) row.appendChild(chips);
  if (sessions.length > 0) row.appendChild(launchBtn);
  row.appendChild(newBtn);
  row.appendChild(menuBtn);
  header.appendChild(row);

  // Folder-first view supplies a pre-built body (project sub-sections); the
  // default directory-first body is a flat list of session rows. Either way the
  // header counts/chips above use the full `sessions` member list.
  let sessionsContainer;
  if (bodyNode) {
    sessionsContainer = bodyNode;
    sessionsContainer.classList.add('user-group-sessions');
  } else {
    sessionsContainer = document.createElement('div');
    sessionsContainer.className = 'user-group-sessions';
    for (const session of sessions) {
      sessionsContainer.appendChild(buildSessionItem(session));
    }
  }

  container.appendChild(header);
  container.appendChild(sessionsContainer);
  return container;
}

function buildSlugGroup(slug, sessions) {
  const group = document.createElement('div');
  const id = slugId(slug);
  const expanded = getExpandedSlugs().has(id);
  group.className = expanded ? 'slug-group' : 'slug-group collapsed';
  group.id = id;

  const mostRecent = sessions.reduce((a, b) => {
    const aTime = lastActivityTime.get(a.sessionId) || new Date(a.modified);
    const bTime = lastActivityTime.get(b.sessionId) || new Date(b.modified);
    return bTime > aTime ? b : a;
  });
  const displayName = cleanDisplayName(mostRecent.name || mostRecent.aiTitle || mostRecent.summary || slug);
  const mostRecentTime = lastActivityTime.get(mostRecent.sessionId) || new Date(mostRecent.modified);
  const timeStr = formatDate(mostRecentTime);

  const header = document.createElement('div');
  header.className = 'slug-group-header';

  const row = document.createElement('div');
  row.className = 'slug-group-row';

  const expand = document.createElement('span');
  expand.className = 'slug-group-expand';
  expand.innerHTML = '<span class="arrow">&#9654;</span>';

  const info = document.createElement('div');
  info.className = 'slug-group-info';

  const nameEl = document.createElement('div');
  nameEl.className = 'slug-group-name';
  nameEl.textContent = displayName;

  const hasRunning = sessions.some(s => activePtyIds.has(s.sessionId));
  const hasBusy = sessions.some(s => sessionBusyState.get(s.sessionId));

  const meta = document.createElement('div');
  meta.className = 'slug-group-meta';
  meta.innerHTML = `<span class="slug-group-dot${hasRunning ? ' running' : ''}${hasBusy ? ' busy' : ''}"></span><span class="slug-group-count">${sessions.length} sessions</span> ${escapeHtml(timeStr)}`;

  const archiveSlugBtn = document.createElement('button');
  archiveSlugBtn.className = 'slug-group-archive-btn';
  archiveSlugBtn.title = 'Archive all sessions in group';
  archiveSlugBtn.innerHTML = ICONS.archive(14);

  info.appendChild(nameEl);
  info.appendChild(meta);
  row.appendChild(expand);
  row.appendChild(info);
  row.appendChild(archiveSlugBtn);
  header.appendChild(row);

  const sessionsContainer = document.createElement('div');
  sessionsContainer.className = 'slug-group-sessions';

  const promoted = [];
  const rest = [];
  for (const session of sessions) {
    if (activePtyIds.has(session.sessionId)) {
      promoted.push(session);
    } else {
      rest.push(session);
    }
  }

  if (promoted.length > 0) {
    group.classList.add('has-promoted');
    for (const session of promoted) {
      sessionsContainer.appendChild(buildSessionItem(session));
    }
    if (rest.length > 0) {
      const moreBtn = document.createElement('div');
      moreBtn.className = 'slug-group-more';
      moreBtn.id = 'sgm-' + id;
      moreBtn.textContent = `+ ${rest.length} more`;

      const olderDiv = document.createElement('div');
      olderDiv.className = 'slug-group-older';
      olderDiv.id = 'sgo-' + id;
      for (const session of rest) {
        olderDiv.appendChild(buildSessionItem(session));
      }

      sessionsContainer.appendChild(moreBtn);
      sessionsContainer.appendChild(olderDiv);
    }
  } else {
    for (const session of sessions) {
      sessionsContainer.appendChild(buildSessionItem(session));
    }
  }

  group.appendChild(header);
  group.appendChild(sessionsContainer);
  return group;
}

// Apply the active sidebar filters (pinned / running / today) to a session list.
// Shared by both the directory-first and folder-first render paths.
function filterSidebarSessions(sessions) {
  let filtered = sessions;
  // Hide archived sessions unless the archive toggle is on (search deliberately
  // ignores the archive filter). The backend already drops archived sessions from
  // the default project list, but open/pending sessions can be re-injected into the
  // cache client-side (e.g. a just-created "New session" that was then archived),
  // which would otherwise leave them lingering greyed-out in the sidebar/folders.
  if (!showArchived && (typeof searchMatchIds === 'undefined' || searchMatchIds === null)) {
    filtered = filtered.filter(s => !s.archived);
  }
  if (showStarredOnly) filtered = filtered.filter(s => s.starred);
  // Keep newly spawned sessions visible until their PTY is polled, and retain a
  // just-exited session briefly so its exit state can be seen before the active
  // filter hides it.
  if (showRunningOnly) {
    filtered = filtered.filter(session => (
      activePtyIds.has(session.sessionId)
      || pendingSessions.has(session.sessionId)
      || recentlyExitedSessions.has(session.sessionId)
    ));
  }
  if (showTodayOnly) {
    const now = new Date();
    const todayStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    filtered = filtered.filter(s => {
      if (!s.modified) return false;
      const d = new Date(s.modified);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` === todayStr;
    });
  }
  if (tagFilter) filtered = filterSessionsByTag(filtered, tagFilter);
  return filtered;
}

// Running/pinned priority then recency — the canonical sidebar session order.
function sortSidebarSessions(sessions) {
  return [...sessions].sort((a, b) => {
    const aRunning = activePtyIds.has(a.sessionId) || pendingSessions.has(a.sessionId);
    const bRunning = activePtyIds.has(b.sessionId) || pendingSessions.has(b.sessionId);
    const aPri = (a.starred && aRunning ? 3 : aRunning ? 2 : a.starred ? 1 : 0);
    const bPri = (b.starred && bRunning ? 3 : bRunning ? 2 : b.starred ? 1 : 0);
    if (aPri !== bPri) return bPri - aPri;
    return new Date(b.modified) - new Date(a.modified);
  });
}

// Process a project's sessions: filter, sort, slug-group, order, and truncate.
// Returns { filtered, visible, older, sortOrderEntry } or null if project should be skipped.
function sidebarGroupVisibilityOptions() {
  return {
    showArchived: !!showArchived,
    searchActive: searchMatchIds !== null,
  };
}

// True while any session filter is on. Filters then show every matching
// session instead of only the recent ones.
function isSessionFilterActive() {
  return showStarredOnly || showRunningOnly || showTodayOnly || !!tagFilter || searchMatchIds !== null;
}

function processProjectSessions(project, resort) {
    let filtered = filterSidebarSessions(project.sessions);
    const anyFilterActive = isSessionFilterActive();
    if (filtered.length === 0 && !project._projectMatchedOnly && (project.sessions.length > 0 || anyFilterActive)) return null;

    filtered = sortSidebarSessions(filtered);

    // User-defined groups (spec 07): pull assigned sessions into collapsible
    // group sections first; the remainder fall through to slug grouping. Groups
    // that span projects render in each project section filtered to that
    // project's members (cards stay under the project header for context).
    let userGroups;
    let groupUngrouped;
    if (typeof groupSessions === 'function' && typeof groupsState !== 'undefined') {
      const partitioned = groupSessions(groupsState, filtered);
      userGroups = partitioned.grouped;
      groupUngrouped = partitioned.ungrouped;
    } else {
      userGroups = [];
      groupUngrouped = filtered;
    }

    // Slug grouping (over sessions not claimed by a user group)
    const slugMap = new Map();
    const ungrouped = [];
    for (const session of groupUngrouped) {
      if (session.slug) {
        if (!slugMap.has(session.slug)) slugMap.set(session.slug, []);
        slugMap.get(session.slug).push(session);
      } else {
        ungrouped.push(session);
      }
    }
    const allItems = [];
    for (const session of ungrouped) {
      const isRunning = activePtyIds.has(session.sessionId) || pendingSessions.has(session.sessionId);
      allItems.push({ sortTime: new Date(session.modified).getTime(), pinned: !!session.starred, running: isRunning, element: buildSessionItem(session) });
    }
    for (const [slug, sessions] of slugMap) {
      const mostRecentTime = Math.max(...sessions.map(s => new Date(s.modified).getTime()));
      const hasRunning = sessions.some(s => activePtyIds.has(s.sessionId) || pendingSessions.has(s.sessionId));
      const hasPinned = sessions.some(s => s.starred);
      const element = sessions.length === 1 ? buildSessionItem(sessions[0]) : buildSlugGroup(slug, sessions);
      allItems.push({ sortTime: mostRecentTime, pinned: hasPinned, running: hasRunning, element });
    }
    for (const { group, sessions } of userGroups) {
      if (!sessions || sessions.length === 0) continue;
      const mostRecentTime = Math.max(...sessions.map(s => new Date(s.modified).getTime()));
      const hasRunning = sessions.some(s => activePtyIds.has(s.sessionId) || pendingSessions.has(s.sessionId));
      const hasPinned = sessions.some(s => s.starred);
      allItems.push({ sortTime: mostRecentTime, pinned: hasPinned, running: hasRunning, element: buildUserGroup(group, sessions) });
    }

    // Sort render items
    const prevEntry = sortedOrder.find(e => e.projectPath === project.projectPath);
    if (resort || !prevEntry) {
      allItems.sort((a, b) => {
        const aPri = (a.pinned && a.running ? 3 : a.running ? 2 : a.pinned ? 1 : 0);
        const bPri = (b.pinned && b.running ? 3 : b.running ? 2 : b.pinned ? 1 : 0);
        if (aPri !== bPri) return bPri - aPri;
        return b.sortTime - a.sortTime;
      });
    } else {
      const orderIndex = new Map(prevEntry.itemIds.map((id, i) => [id, i]));
      allItems.sort((a, b) => {
        const aPos = orderIndex.get(a.element.id);
        const bPos = orderIndex.get(b.element.id);
        if (aPos !== undefined && bPos !== undefined) return aPos - bPos;
        if (aPos === undefined && bPos !== undefined) return -1;
        if (aPos !== undefined && bPos === undefined) return 1;
        return b.sortTime - a.sortTime;
      });
    }

    // Truncate
    let visible = [];
    let older = [];
    if (isSessionFilterActive()) {
      visible = allItems;
    } else {
      let count = 0;
      const ageCutoff = Date.now() - sessionMaxAgeDays * 86400000;
      for (const item of allItems) {
        if (item.running || item.pinned || (count < visibleSessionCount && item.sortTime >= ageCutoff)) {
          visible.push(item);
          count++;
        } else {
          older.push(item);
        }
      }
    }

    if (typeof shouldRenderProjectGroup === 'function' && !shouldRenderProjectGroup({
      filteredCount: filtered.length,
      visibleCount: visible.length,
      olderCount: older.length,
      projectMatchedOnly: !!project._projectMatchedOnly,
    })) {
      return null;
    }

    return {
      filtered, visible, older,
      sortOrderEntry: { projectPath: project.projectPath, itemIds: allItems.map(item => item.element.id) },
    };
}

// Build the sessions list DOM (shared between projects and worktrees)
function buildSessionsList(fId, visible, older) {
  const sessionsList = document.createElement('div');
  sessionsList.className = 'project-sessions';
  sessionsList.id = 'sessions-' + fId;
  for (const item of visible) sessionsList.appendChild(item.element);
  if (older.length > 0) {
    const moreBtn = document.createElement('div');
    moreBtn.className = 'sessions-more-toggle';
    moreBtn.id = 'older-' + fId;
    moreBtn.textContent = `+ ${older.length} older`;
    const olderList = document.createElement('div');
    olderList.className = 'sessions-older';
    olderList.id = 'older-list-' + fId;
    olderList.style.display = 'none';
    for (const item of older) olderList.appendChild(item.element);
    sessionsList.appendChild(moreBtn);
    sessionsList.appendChild(olderList);
  }
  return sessionsList;
}

// Build the directory-first project groups (with optional nested worktrees) into
// `container`, recording each project's item order into `newSortedOrder`. Shared
// by the directory-first view and the folder-first "Ungrouped" area (the latter
// passes nestWorktrees:false so every project — worktrees included — renders flat
// and no worktree is orphaned when its parent has no ungrouped sessions).
function appendProjectGroups(container, projects, resort, newSortedOrder, { nestWorktrees = true } = {}) {
  const worktreePattern = /^(.+?)\/\.claude\/worktrees\/([^/]+)\/?$/;
  const worktreeMap = new Map(); // parentPath → [worktreeProject, ...]
  const worktreeSet = new Set();
  if (nestWorktrees) {
    for (const project of projects) {
      const match = project.projectPath.match(worktreePattern);
      if (match) {
        const parentPath = match[1];
        if (!worktreeMap.has(parentPath)) worktreeMap.set(parentPath, []);
        worktreeMap.get(parentPath).push(project);
        worktreeSet.add(project.projectPath);
      }
    }
  }

  for (const project of projects) {
    // Skip worktree projects — they'll be rendered nested under their parent
    if (worktreeSet.has(project.projectPath)) continue;

    const result = processProjectSessions(project, resort);
    if (!result) continue;
    const { filtered, visible, older, sortOrderEntry } = result;
    newSortedOrder.push(sortOrderEntry);
    const fId = folderId(project.projectPath);

    // Build DOM
    const group = document.createElement('div');
    group.className = 'project-group' + (project.missing ? ' missing' : '');
    group.id = fId;

    const header = document.createElement('div');
    header.className = 'project-header';
    header.id = 'ph-' + fId;
    const shortName = project.projectPath.split('/').filter(Boolean).slice(-2).join('/');
    const missingIcon = project.missing ? '<svg class="project-missing-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg> ' : '';
    header.innerHTML = `<span class="arrow">&#9660;</span> ${missingIcon}<span class="project-name">${escapeHtml(shortName)}</span>`;

    const scheduleBtn = document.createElement('button');
    scheduleBtn.className = 'project-schedule-btn';
    scheduleBtn.title = 'Create scheduled task';
    scheduleBtn.innerHTML = ICONS.schedule(16);
    header.appendChild(scheduleBtn);

    const settingsBtn = document.createElement('button');
    settingsBtn.className = 'project-settings-btn';
    settingsBtn.title = 'Project settings';
    settingsBtn.innerHTML = ICONS.gear(16);
    header.appendChild(settingsBtn);

    const pinBtn = document.createElement('button');
    pinBtn.type = 'button';
    const pinned = isProjectPinned(pinnedProjects, project.projectPath);
    pinBtn.className = 'project-pin-btn' + (pinned ? ' pinned' : '');
    pinBtn.title = pinned ? 'Unpin project' : 'Pin project';
    pinBtn.setAttribute('aria-pressed', pinned ? 'true' : 'false');
    pinBtn.innerHTML = ICONS.pin(14);
    header.appendChild(pinBtn);

    const archiveGroupBtn = document.createElement('button');
    archiveGroupBtn.className = 'project-archive-btn';
    archiveGroupBtn.title = 'Archive all sessions';
    archiveGroupBtn.innerHTML = ICONS.archive(18);
    header.appendChild(archiveGroupBtn);

    if (project.missing) {
      const remapBtn = document.createElement('button');
      remapBtn.className = 'project-remap-btn';
      remapBtn.title = 'Change project path';
      remapBtn.innerHTML = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>';
      header.appendChild(remapBtn);
    }

    const newBtn = document.createElement('button');
    newBtn.className = 'project-new-btn';
    newBtn.innerHTML = '<svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.5"><line x1="6" y1="2" x2="6" y2="10"/><line x1="2" y1="6" x2="10" y2="6"/></svg>';
    newBtn.title = 'New session';
    header.appendChild(newBtn);

    const sessionsList = buildSessionsList(fId, visible, older);

    // Auto-collapse if project path is missing, most recent session is older than threshold, or project matched with no sessions
    if (project.missing) {
      header.classList.add('collapsed');
    } else if (project._projectMatchedOnly) {
      header.classList.add('collapsed');
    } else if (!tagFilter && searchMatchIds === null && !showStarredOnly && !showRunningOnly) {
      const mostRecent = filtered[0]?.modified;
      if (mostRecent && (Date.now() - new Date(mostRecent)) > sessionMaxAgeDays * 86400000) {
        header.classList.add('collapsed');
      }
    }

    group.appendChild(header);
    group.appendChild(sessionsList);

    // Render nested worktree sub-groups
    const childWorktrees = worktreeMap.get(project.projectPath) || [];
    for (const wt of childWorktrees) {
      const wtResult = processProjectSessions(wt, resort);
      if (!wtResult) continue;
      newSortedOrder.push(wtResult.sortOrderEntry);

      const wtName = wt.projectPath.match(worktreePattern)?.[2] || wt.projectPath.split('/').pop();
      const wtFId = folderId(wt.projectPath);

      const wtGroup = document.createElement('div');
      wtGroup.className = 'worktree-group';
      wtGroup.id = wtFId;

      const wtHeader = document.createElement('div');
      wtHeader.className = 'worktree-header';
      wtHeader.id = 'ph-' + wtFId;
      wtHeader.innerHTML = `<span class="worktree-branch-icon"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M13 8c0-2.76-2.46-5-5.5-5S2 5.24 2 8h2l1-1 1 1h4"/><path d="M13 7.14A5.82 5.82 0 0 1 16.5 6c3.04 0 5.5 2.24 5.5 5h-3l-1-1-1 1h-3"/><path d="M5.89 9.71c-2.15 2.15-2.3 5.47-.35 7.43l4.24-4.25.7-.7.71-.71 2.12-2.12c-1.95-1.96-5.27-1.8-7.42.35"/><path d="M11 15.5c.5 2.5-.17 4.5-1 6.5h4c2-5.5-.5-12-1-14"/></svg></span> <span class="worktree-name">${escapeHtml(wtName)}</span>`;

      const wtHideBtn = document.createElement('button');
      wtHideBtn.className = 'worktree-hide-btn';
      wtHideBtn.title = 'Hide worktree';
      wtHideBtn.innerHTML = '<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>';
      wtHeader.appendChild(wtHideBtn);

      const wtNewBtn = document.createElement('button');
      wtNewBtn.className = 'project-new-btn worktree-new-btn';
      wtNewBtn.innerHTML = '<svg width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.5"><line x1="6" y1="2" x2="6" y2="10"/><line x1="2" y1="6" x2="10" y2="6"/></svg>';
      wtNewBtn.title = 'New session in worktree';
      wtHeader.appendChild(wtNewBtn);

      const wtSessionsList = buildSessionsList(wtFId, wtResult.visible, wtResult.older);
      wtSessionsList.className = 'worktree-sessions';

      // Auto-collapse worktree if stale
      if (!tagFilter && searchMatchIds === null && !showStarredOnly && !showRunningOnly) {
        const mostRecent = wtResult.filtered[0]?.modified;
        if (mostRecent && (Date.now() - new Date(mostRecent)) > sessionMaxAgeDays * 86400000) {
          wtHeader.classList.add('collapsed');
        }
      }

      wtGroup.appendChild(wtHeader);
      wtGroup.appendChild(wtSessionsList);
      sessionsList.appendChild(wtGroup);
    }

    container.appendChild(group);
  }
}

// Shared morphdom commit: re-apply active state, diff into the live sidebar
// (preserving collapse/expand state), persist sort order, rebind, restore focus.
function finalizeSidebar(newSidebar, projects, newSortedOrder, folderMode) {
  // The diff strips tabindex from the freshly built rows, which blurs a
  // keyboard-focused sidebar control to <body>; record it so focus can return
  // after rebindSidebarEvents() restores the tab stop. Focus left by a mouse
  // click is not kept, so typing goes back to the terminal.
  const focusedBefore = document.activeElement;
  const focusedSessionId = focusedBefore?.closest('[data-session-id]')?.dataset.sessionId ?? null;
  const restoreKeyboardFocus = !!focusedBefore?.closest('#sidebar') && focusedBefore.matches(':focus-visible');

  // Re-apply active state
  if (activeSessionId) {
    const activeItem = newSidebar.querySelector(`[data-session-id="${activeSessionId}"]`);
    if (activeItem) activeItem.classList.add('active');
  }

  morphdom(sidebarContent, newSidebar, {
    childrenOnly: true,
    onBeforeElUpdated(fromEl, toEl) {
      // Skip updating session items that have an active rename input
      if (fromEl.classList.contains('session-rename-input') || fromEl.classList.contains('group-rename-input')) {
        return false;
      }
      if (fromEl.classList.contains('session-item') && fromEl.querySelector('.session-rename-input')) {
        return false;
      }
      // Likewise, don't clobber a group whose name is being renamed inline
      if (fromEl.classList.contains('user-group') && fromEl.querySelector('.group-rename-input')) {
        return false;
      }
      if (fromEl.classList.contains('project-header') || fromEl.classList.contains('ff-project-header')) {
        if (fromEl.classList.contains('collapsed')) {
          toEl.classList.add('collapsed');
        } else {
          toEl.classList.remove('collapsed');
        }
      }
      if (fromEl.classList.contains('slug-group') || fromEl.classList.contains('worktree-header') || fromEl.classList.contains('user-group')) {
        if (fromEl.classList.contains('collapsed')) {
          toEl.classList.add('collapsed');
        } else {
          toEl.classList.remove('collapsed');
        }
      }
      if (fromEl.classList.contains('sessions-older') && fromEl.style.display !== 'none') {
        toEl.style.display = '';
      }
      if (fromEl.classList.contains('sessions-more-toggle') && fromEl.classList.contains('expanded')) {
        toEl.classList.add('expanded');
        toEl.textContent = '- hide older';
      }
      if (fromEl.classList.contains('slug-group-older') && fromEl.style.display !== 'none') {
        toEl.style.display = '';
      }
      if (fromEl.classList.contains('slug-group-more') && fromEl.classList.contains('expanded')) {
        toEl.classList.add('expanded');
      }
      return true;
    },
    getNodeKey(node) {
      return node.id || undefined;
    }
  });

  // Save the full sorted order (project order + item order) as source of truth
  sortedOrder = newSortedOrder;

  if (folderMode) rebindFolderFirstEvents(projects);
  else rebindSidebarEvents(projects);

  if (restoreKeyboardFocus && document.activeElement !== focusedBefore) {
    const stillSameSession = focusedBefore.isConnected
      && (focusedBefore.closest('[data-session-id]')?.dataset.sessionId ?? null) === focusedSessionId;
    if (stillSameSession) {
      focusedBefore.focus({ preventScroll: true });
    } else {
      const row = focusedSessionId ? sidebarContent.querySelector(`[data-session-id="${focusedSessionId}"]`) : null;
      const replacement = row
        ? [row, ...row.querySelectorAll('button, [role="button"], [tabindex="0"]')].find(el => el.className === focusedBefore.className)
        : null;
      replacement?.focus({ preventScroll: true });
    }
    if (document.activeElement !== document.body) return;
  }

  // Restore terminal focus after morphdom DOM updates, but not while the user
  // is working in the sidebar or in a typing control (search box, rename
  // input, dialogs, etc.)
  const ae = document.activeElement;
  const isUserTyping = ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.isContentEditable || ae.closest('.modal-overlay'));
  const renaming = typeof isRenameInputActive === 'function' && isRenameInputActive();
  const focusInSidebar = !!ae?.closest('#sidebar');
  if (activeSessionId && openSessions.has(activeSessionId) && !isUserTyping && !renaming && !focusInSidebar) {
    openSessions.get(activeSessionId).terminal.focus();
  }
}

function renderProjects(projects, resort) {
  // Folder-first is an alternate top-level layout; the directory-first path below
  // is the default.
  if (typeof sidebarViewMode !== 'undefined' && sidebarViewMode === 'folder') {
    renderProjectsFolderFirst(projects, resort);
    return;
  }

  const newSidebar = document.createElement('div');
  const attentionInbox = buildAttentionInbox(projects);
  if (attentionInbox) newSidebar.appendChild(attentionInbox);

  // Sort project groups using sortedOrder as source of truth
  if (!resort && sortedOrder.length > 0) {
    const orderIndex = new Map(sortedOrder.map((e, i) => [e.projectPath, i]));
    projects = [...projects].sort((a, b) => {
      const aPos = orderIndex.get(a.projectPath);
      const bPos = orderIndex.get(b.projectPath);
      if (aPos !== undefined && bPos !== undefined) return aPos - bPos;
      if (aPos === undefined && bPos !== undefined) return -1;
      if (aPos !== undefined && bPos === undefined) return 1;
      return 0;
    });
  }
  // Pinned projects sit above the rest whatever the saved order says.
  projects = orderProjectsByPin(projects, pinnedProjects);
  // projects are now in the correct order (data order for resort, preserved order otherwise)

  const newSortedOrder = [];
  appendProjectGroups(newSidebar, projects, resort, newSortedOrder);
  finalizeSidebar(newSidebar, projects, newSortedOrder, false);
}

// Folder-first layout: user-defined groups ("folders") are top-level, each split
// into project-dir sub-sections; everything not assigned to a folder is listed
// below under an "Ungrouped" heading, reusing the directory-first project groups.
function renderProjectsFolderFirst(projects, resort) {
  const newSidebar = document.createElement('div');
  const attentionInbox = buildAttentionInbox(projects);
  if (attentionInbox) newSidebar.appendChild(attentionInbox);

  const haveGroups = (typeof groupsState !== 'undefined') && Array.isArray(groupsState.groups);
  const orderedGroups = haveGroups ? [...groupsState.groups].sort((a, b) => (a.order ?? 0) - (b.order ?? 0)) : [];
  const groupIds = new Set(orderedGroups.map(g => g.id));
  const assignments = (haveGroups && groupsState.assignments) ? groupsState.assignments : {};

  // groupId → Map(projectPath → sessions[]); ungrouped sessions bucketed by project.
  const folderBuckets = new Map(orderedGroups.map(g => [g.id, new Map()]));
  const ungroupedByProject = new Map();
  const projectMissing = new Map();
  const projectRecency = new Map();

  for (const project of projects) {
    projectMissing.set(project.projectPath, !!project.missing);
    let filtered = filterSidebarSessions(project.sessions);
    if (filtered.length === 0) continue;
    filtered = sortSidebarSessions(filtered);
    for (const session of filtered) {
      const t = new Date(session.modified).getTime();
      if (t > (projectRecency.get(project.projectPath) || 0)) projectRecency.set(project.projectPath, t);
      const gid = assignments[session.sessionId];
      if (gid && groupIds.has(gid)) {
        const bucket = folderBuckets.get(gid);
        if (!bucket.has(project.projectPath)) bucket.set(project.projectPath, []);
        bucket.get(project.projectPath).push(session);
      } else {
        if (!ungroupedByProject.has(project.projectPath)) ungroupedByProject.set(project.projectPath, []);
        ungroupedByProject.get(project.projectPath).push(session);
      }
    }
  }

  // Folders (ordered by the user's group order). Each folder's body is a set of
  // project sub-sections ordered by recency; the header counts use all members.
  let renderedFolderCount = 0;
  for (const group of orderedGroups) {
    const bucket = folderBuckets.get(group.id);
    if (!bucket || bucket.size === 0) continue;
    const projEntries = [...bucket.entries()].sort((a, b) => {
      const ar = Math.max(...a[1].map(s => new Date(s.modified).getTime()));
      const br = Math.max(...b[1].map(s => new Date(s.modified).getTime()));
      return br - ar;
    });
    const allSessions = [];
    const body = document.createElement('div');
    for (const [projectPath, sessions] of projEntries) {
      allSessions.push(...sessions);
      body.appendChild(buildFolderProjectSubsection('ff-' + group.id, projectPath, sessions, projectMissing.get(projectPath), group.id));
    }
    newSidebar.appendChild(buildUserGroup(group, allSessions, body));
    renderedFolderCount++;
  }

  // Ungrouped: rebuild project objects limited to their ungrouped sessions and
  // render them with the shared project-group machinery (slug grouping +
  // truncation), flat (no worktree nesting in this view).
  const ungroupedProjects = [];
  for (const project of projects) {
    const sessions = ungroupedByProject.get(project.projectPath);
    if (!sessions || sessions.length === 0) continue;
    ungroupedProjects.push({ ...project, sessions });
  }
  ungroupedProjects.sort((a, b) => (projectRecency.get(b.projectPath) || 0) - (projectRecency.get(a.projectPath) || 0));
  // Pinned projects sit above the other ungrouped ones, as in the default view.
  const orderedUnGrouped = orderProjectsByPin(ungroupedProjects, pinnedProjects);

  const newSortedOrder = [];
  if (orderedUnGrouped.length > 0) {
    if (renderedFolderCount > 0) {
      const heading = document.createElement('div');
      heading.className = 'ff-ungrouped-heading';
      heading.id = 'ff-ungrouped-heading';
      heading.textContent = 'Ungrouped';
      newSidebar.appendChild(heading);
    }
    appendProjectGroups(newSidebar, orderedUnGrouped, resort, newSortedOrder, { nestWorktrees: false });
  }

  finalizeSidebar(newSidebar, projects, newSortedOrder, true);
}

// One project sub-section inside a folder: a collapsible header (scoped id so the
// same project can appear in multiple folders without DOM-id collisions) over a
// flat list of session rows.
function buildFolderProjectSubsection(scopePrefix, projectPath, sessions, missing, groupId) {
  const sub = document.createElement('div');
  sub.className = 'ff-project' + (missing ? ' missing' : '');
  const sid = scopePrefix + '-' + projectPath.replace(/[^a-zA-Z0-9_-]/g, '_');
  sub.id = sid;

  const header = document.createElement('div');
  header.className = 'ff-project-header';
  header.id = 'ph-' + sid;
  const shortName = projectPath.split('/').filter(Boolean).slice(-2).join('/');
  header.innerHTML = `<span class="arrow">&#9660;</span><span class="ff-project-name">${escapeHtml(shortName)}</span><span class="ff-project-count">${sessions.length}</span>`;

  const newBtn = document.createElement('button');
  newBtn.className = 'project-new-btn ff-project-new-btn';
  newBtn.title = 'New session';
  newBtn.dataset.projectPath = projectPath;
  if (groupId) newBtn.dataset.groupId = groupId;
  newBtn.innerHTML = '<svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.5"><line x1="6" y1="2" x2="6" y2="10"/><line x1="2" y1="6" x2="10" y2="6"/></svg>';
  header.appendChild(newBtn);

  const list = document.createElement('div');
  list.className = 'project-sessions ff-project-sessions';
  list.id = 'sessions-' + sid;
  for (const session of sessions) list.appendChild(buildSessionItem(session));

  sub.appendChild(header);
  sub.appendChild(list);
  return sub;
}

function rebindSidebarEvents(projects) {
  const nextAttentionBtn = sidebarContent.querySelector('.attention-inbox-next-btn');
  if (nextAttentionBtn) {
    nextAttentionBtn.onclick = (e) => {
      e.stopPropagation();
      const next = getNextAttentionInboxItem(getAllRenderableSessions(projects), getSessionRuntimeState(), activeSessionId);
      focusAttentionItem(next);
    };
  }

  sidebarContent.querySelectorAll('.attention-inbox-item').forEach(item => {
    const sessionId = item.dataset.sessionId;
    const session = sessionMap.get(sessionId);
    if (!session) return;
    const open = (e) => {
      if (e?.target?.closest?.('button')) return;
      openSession(session);
    };
    item.onclick = open;
    makeButtonLike(item, open, `Open ${cleanDisplayName(session.name || session.aiTitle || session.summary) || sessionId}`);
  });

  for (const project of projects) {
    const fId = folderId(project.projectPath);
    const header = document.getElementById('ph-' + fId);
    if (!header) continue;
    const newBtn = header.querySelector('.project-new-btn');
    if (newBtn) {
      newBtn.onclick = (e) => { e.stopPropagation(); showNewSessionPopover(project, newBtn); };
    }
    const scheduleBtn = header.querySelector('.project-schedule-btn');
    if (scheduleBtn) {
      scheduleBtn.onclick = (e) => { e.stopPropagation(); launchScheduleCreator(project); };
    }
    const settingsBtn = header.querySelector('.project-settings-btn');
    if (settingsBtn) {
      settingsBtn.onclick = (e) => { e.stopPropagation(); openSettingsViewer('project', project.projectPath); };
    }
    const remapBtn = header.querySelector('.project-remap-btn');
    if (remapBtn) {
      remapBtn.onclick = async (e) => {
        e.stopPropagation();
        const newPath = await window.api.browseFolder();
        if (!newPath) return;
        const shortName = project.projectPath.split('/').filter(Boolean).slice(-2).join('/');
        const confirmed = await showControlDialog({
          title: 'Change Project Path',
          message: 'Switchboard will associate this project group with the selected folder.',
          confirmLabel: 'Change Path',
          tone: 'warning',
          details: {
            Project: shortName,
            From: project.projectPath,
            To: newPath,
          },
        });
        if (!confirmed) return;
        const result = await window.api.remapProject(project.projectPath, newPath);
        if (result.error) {
          await showControlMessage({
            title: 'Remap Failed',
            message: result.error,
            confirmLabel: 'OK',
            tone: 'danger',
          });
        } else {
          loadProjects();
        }
      };
    }
    const archiveGroupBtn = header.querySelector('.project-archive-btn');
    const pinBtn = header.querySelector('.project-pin-btn');
    if (pinBtn) {
      pinBtn.onclick = async (e) => {
        e.stopPropagation();
        pinnedProjects = togglePinnedProject(pinnedProjects, project.projectPath);
        const global = (await window.api.getSetting('global')) || {};
        global.pinnedProjects = pinnedProjects;
        await window.api.setSetting('global', global);
        refreshSidebar({ resort: true });
      };
    }

    if (archiveGroupBtn) {
      archiveGroupBtn.onclick = async (e) => {
        e.stopPropagation();
        const sessions = project.sessions.filter(s => !s.archived);
        if (sessions.length === 0) return;
        const shortName = project.projectPath.split('/').filter(Boolean).slice(-2).join('/');
        const confirmed = await showControlDialog({
          title: 'Archive Project Sessions',
          message: 'Archived sessions are hidden from the default sidebar view. Running sessions will be stopped first.',
          confirmLabel: `Archive ${sessions.length} Session${sessions.length === 1 ? '' : 's'}`,
          tone: 'warning',
          details: {
            Project: shortName,
            Sessions: sessions.length,
            Running: sessions.filter(s => activePtyIds.has(s.sessionId)).length,
          },
        });
        if (!confirmed) return;
        const archivedIds = sessions.map(s => s.sessionId);
        for (const s of sessions) {
          if (activePtyIds.has(s.sessionId)) {
            await window.api.stopSession(s.sessionId);
          }
          await window.api.archiveSession(s.sessionId, 1);
          s.archived = 1;
        }
        pollActiveSessions();
        loadProjects();
        showControlToast({
          message: `Archived ${archivedIds.length} session${archivedIds.length === 1 ? '' : 's'} from ${shortName}.`,
          actionLabel: 'Undo',
          onAction: async () => {
            for (const id of archivedIds) {
              await window.api.archiveSession(id, 0);
              const session = sessionMap.get(id);
              if (session) session.archived = 0;
            }
            loadProjects();
          },
        });
      };
    }
    const toggleProject = (e) => {
      if (e.target.closest('.project-new-btn') || e.target.closest('.project-archive-btn') || e.target.closest('.project-settings-btn') || e.target.closest('.project-schedule-btn') || e.target.closest('.project-remap-btn') || e.target.closest('.project-pin-btn')) return;
      header.classList.toggle('collapsed');
    };
    header.onclick = toggleProject;
    makeButtonLike(header, toggleProject, `Toggle ${project.projectPath.split('/').filter(Boolean).slice(-2).join('/')} sessions`);
  }

  // Bind worktree header events
  sidebarContent.querySelectorAll('.worktree-header').forEach(wtHeader => {
    const wtFId = wtHeader.id.replace('ph-', '');
    const wtProject = projects.find(p => folderId(p.projectPath) === wtFId);
    if (!wtProject) return;

    const wtNewBtn = wtHeader.querySelector('.worktree-new-btn');
    if (wtNewBtn) {
      wtNewBtn.onclick = (e) => { e.stopPropagation(); showNewSessionPopover(wtProject, wtNewBtn); };
    }
    const wtHideBtn = wtHeader.querySelector('.worktree-hide-btn');
    if (wtHideBtn) {
      wtHideBtn.onclick = async (e) => {
        e.stopPropagation();
        const name = wtProject.projectPath.split('/').pop();
        const confirmed = await showControlDialog({
          title: 'Hide Worktree',
          message: 'This removes the worktree from Switchboard. Session files are not deleted.',
          confirmLabel: 'Hide Worktree',
          tone: 'warning',
          details: {
            Worktree: name,
            Path: wtProject.projectPath,
          },
        });
        if (!confirmed) return;
        await window.api.removeProject(wtProject.projectPath);
        loadProjects();
      };
    }
    const toggleWorktree = (e) => {
      if (e.target.closest('.worktree-new-btn') || e.target.closest('.worktree-hide-btn')) return;
      wtHeader.classList.toggle('collapsed');
    };
    wtHeader.onclick = toggleWorktree;
    makeButtonLike(wtHeader, toggleWorktree, `Toggle ${wtProject.projectPath.split('/').pop()} worktree sessions`);
  });

  sidebarContent.querySelectorAll('.slug-group-header').forEach(header => {
    const archiveBtn = header.querySelector('.slug-group-archive-btn');
    if (archiveBtn) {
      archiveBtn.onclick = async (e) => {
        e.stopPropagation();
        const group = header.parentElement;
        const sessionItems = group.querySelectorAll('.session-item');
        const archiveTargets = [];
        for (const item of sessionItems) {
          const sid = item.dataset.sessionId;
          const session = sessionMap.get(sid);
          if (!session || session.archived) continue;
          archiveTargets.push(session);
        }
        if (archiveTargets.length === 0) return;
        const name = header.querySelector('.slug-group-name')?.textContent || 'session group';
        const confirmed = await showControlDialog({
          title: 'Archive Session Group',
          message: 'Archived sessions are hidden from the default sidebar view. Running sessions will be stopped first.',
          confirmLabel: `Archive ${archiveTargets.length} Session${archiveTargets.length === 1 ? '' : 's'}`,
          tone: 'warning',
          details: {
            Group: name,
            Sessions: archiveTargets.length,
            Running: archiveTargets.filter(s => activePtyIds.has(s.sessionId)).length,
          },
        });
        if (!confirmed) return;
        const archivedIds = archiveTargets.map(s => s.sessionId);
        for (const session of archiveTargets) {
          const sid = session.sessionId;
          if (activePtyIds.has(sid)) await window.api.stopSession(sid);
          await window.api.archiveSession(sid, 1);
          session.archived = 1;
        }
        pollActiveSessions();
        loadProjects();
        showControlToast({
          message: `Archived ${archivedIds.length} session${archivedIds.length === 1 ? '' : 's'} from ${name}.`,
          actionLabel: 'Undo',
          onAction: async () => {
            for (const id of archivedIds) {
              await window.api.archiveSession(id, 0);
              const session = sessionMap.get(id);
              if (session) session.archived = 0;
            }
            loadProjects();
          },
        });
      };
    }
    const toggleSlugGroup = (e) => {
      if (e.target.closest('.slug-group-archive-btn')) return;
      header.parentElement.classList.toggle('collapsed');
      saveExpandedSlugs();
    };
    header.onclick = toggleSlugGroup;
    const name = header.querySelector('.slug-group-name')?.textContent || 'session group';
    makeButtonLike(header, toggleSlugGroup, `Toggle ${name}`);
  });

  sidebarContent.querySelectorAll('.user-group-header').forEach(header => {
    const container = header.parentElement;
    const groupId = container?.dataset.groupId;
    const menuBtn = header.querySelector('.user-group-menu-btn');
    if (menuBtn && groupId) {
      menuBtn.onclick = (e) => {
        e.stopPropagation();
        showGroupMenu(groupId, menuBtn);
      };
    }
    const launchBtn = header.querySelector('.user-group-launch-btn');
    if (launchBtn && groupId) {
      launchBtn.onclick = (e) => {
        e.stopPropagation();
        if (typeof launchAllInGroup === 'function') launchAllInGroup(groupId);
      };
    }
    const newBtn = header.querySelector('.user-group-new-btn');
    if (newBtn && groupId) {
      newBtn.onclick = (e) => {
        e.stopPropagation();
        const project = (typeof getProjectForGroup === 'function') ? getProjectForGroup(groupId) : null;
        if (!project) {
          if (typeof showControlToast === 'function') {
            showControlToast({ message: 'Could not determine a project for this group.', timeoutMs: 3000 });
          }
          return;
        }
        showNewSessionPopover(project, newBtn, { groupId });
      };
    }
    const group = (typeof groupsState !== 'undefined') ? groupsState.groups.find(g => g.id === groupId) : null;
    const nameEl = header.querySelector('.user-group-name');
    if (nameEl && group) {
      nameEl.ondblclick = (e) => { e.stopPropagation(); startGroupRename(nameEl, group); };
    }
    const toggleUserGroup = (e) => {
      if (e.target.closest('.user-group-menu-btn, .user-group-launch-btn, .user-group-new-btn, .group-rename-input')) return;
      container.classList.toggle('collapsed');
      saveCollapsedGroups();
    };
    header.onclick = toggleUserGroup;
    const name = header.querySelector('.user-group-name')?.textContent || 'group';
    makeButtonLike(header, toggleUserGroup, `Toggle ${name}`);
  });

  sidebarContent.querySelectorAll('.slug-group-more').forEach(moreBtn => {
    const expandSlugGroup = () => {
      const group = moreBtn.closest('.slug-group');
      if (group) {
        group.classList.remove('collapsed');
        saveExpandedSlugs();
      }
    };
    moreBtn.onclick = expandSlugGroup;
    makeButtonLike(moreBtn, expandSlugGroup, moreBtn.textContent);
  });

  sidebarContent.querySelectorAll('.sessions-more-toggle').forEach(moreBtn => {
    const olderList = moreBtn.nextElementSibling;
    if (!olderList || !olderList.classList.contains('sessions-older')) return;
    const count = olderList.children.length;
    const toggleOlderSessions = () => {
      const showing = olderList.style.display !== 'none';
      olderList.style.display = showing ? 'none' : '';
      moreBtn.classList.toggle('expanded', !showing);
      moreBtn.textContent = showing ? `+ ${count} older` : '- hide older';
    };
    moreBtn.onclick = toggleOlderSessions;
    makeButtonLike(moreBtn, toggleOlderSessions, moreBtn.textContent);
  });

  sidebarContent.querySelectorAll('.session-item').forEach(item => {
    const sessionId = item.dataset.sessionId;
    const session = sessionMap.get(sessionId);
    if (!session) return;

    // Sessions under missing projects can't be opened — the path no longer exists
    if (item.closest('.project-group.missing')) {
      item.classList.add('disabled');
      item.title = 'Project path no longer exists — use "Change path" to fix';
      item.onclick = () => {};
      return;
    }

    const openSessionFromRow = (e) => {
      if (e?.target?.closest?.('.session-actions, .session-pin, .session-health-chip, .session-summary, .session-rename-input, .session-children-toggle, .session-children')) return;
      if (typeof isRenameUiEvent === 'function' && isRenameUiEvent(e?.target)) return;
      if (e?.detail === 2) return;
      if (e?.shiftKey || e?.metaKey || e?.ctrlKey) {
        e.preventDefault();
        toggleSidebarSelection(session.sessionId);
        return;
      }
      openSession(session);
    };
    item.onclick = openSessionFromRow;
    makeButtonLike(item, openSessionFromRow, `Open ${cleanDisplayName(session.name || session.aiTitle || session.summary) || session.sessionId}`);

    const childrenToggle = item.querySelector('.session-children-toggle');
    if (childrenToggle) {
      childrenToggle.onclick = (e) => {
        e.stopPropagation();
        const expanded = expandedChildSessions.has(sessionId);
        if (expanded) expandedChildSessions.delete(sessionId);
        else expandedChildSessions.add(sessionId);
        const list = item.querySelector('.session-children');
        childrenToggle.classList.toggle('expanded', !expanded);
        childrenToggle.setAttribute('aria-expanded', expanded ? 'false' : 'true');
        childrenToggle.title = expanded ? 'Show agents' : 'Hide agents';
        if (list) list.hidden = expanded;
        if (!expanded) loadChildTokenTotals(session, item);
      };
    }

    // A list that is already open loads any missing totals on each refresh,
    // so its rows keep showing them after the sidebar is redrawn.
    if (expandedChildSessions.has(sessionId) && (session.children || []).length > 0) {
      loadChildTokenTotals(session, item);
    }

    for (const childRow of item.querySelectorAll('.session-child-item')) {
      const child = (session.children || []).find(one => one.agentId === childRow.dataset.agentId);
      if (!child) continue;
      childRow.onclick = (e) => {
        e.stopPropagation();
        showChildJsonlViewer(session.sessionId, child);
      };
    }

    // Drag a session row onto a group folder to assign it (property assignment
    // rather than addEventListener so morphdom-reused rows don't stack handlers).
    item.onpointerdown = (e) => {
      if (e.shiftKey || e.metaKey || e.ctrlKey) return;
      if (e.target.closest('.session-children-toggle, .session-children')) return;
      startSidebarSessionDrag(session, item, e);
    };

    const pin = item.querySelector('.session-pin');
    if (pin) {
      const togglePin = async (e) => {
        e.stopPropagation();
        const { starred } = await window.api.toggleStar(session.sessionId);
        session.starred = starred;
        refreshSidebar({ resort: true });
      };
      pin.onclick = togglePin;
      makeButtonLike(pin, togglePin, pin.title);
    }

    bindSessionSummaryRename(item.querySelector('.session-summary'), session);

    const stopBtn = item.querySelector('.session-stop-btn');
    if (stopBtn) {
      stopBtn.onclick = (e) => {
        e.stopPropagation();
        confirmAndStopSession(session.sessionId);
      };
    }

    const launchConfigBtn = item.querySelector('.session-launch-config-btn');
    if (launchConfigBtn) {
      launchConfigBtn.onclick = (e) => {
        e.stopPropagation();
        showResumeSessionDialog(session);
      };
    }

    item.querySelectorAll('.session-handoff-btn, .session-health-chip').forEach(handoffBtn => {
      handoffBtn.onclick = (e) => {
        e.stopPropagation();
        showHandoffPrompt(session);
      };
    });

    const annotationsBtn = item.querySelector('.session-annotations-btn');
    if (annotationsBtn) {
      annotationsBtn.onclick = (e) => {
        e.stopPropagation();
        showSessionAnnotationsDialog(session);
      };
    }

    const transferBtn = item.querySelector('.session-transfer-btn');
    if (transferBtn) {
      transferBtn.onclick = (e) => {
        e.stopPropagation();
        showContextTransferDialog(session);
      };
    }

    const forkBtn = item.querySelector('.session-fork-btn');
    if (forkBtn) {
      forkBtn.onclick = async (e) => {
        e.stopPropagation();
        // Find the project for this session
        const project = [...cachedAllProjects, ...cachedProjects].find(p =>
          p.sessions.some(s => s.sessionId === session.sessionId)
        );
        if (project) {
          forkSession(session, project);
        }
      };
    }

    const jsonlBtn = item.querySelector('.session-jsonl-btn');
    if (jsonlBtn) {
      jsonlBtn.onclick = (e) => {
        e.stopPropagation();
        showJsonlViewer(session);
      };
    }

    const copyIdBtn = item.querySelector('.session-copy-id-btn');
    if (copyIdBtn) {
      copyIdBtn.onclick = async (e) => {
        e.stopPropagation();
        await window.api.writeClipboard(session.sessionId);
        showControlToast({ message: 'Session ID copied.' });
      };
    }

    const groupBtn = item.querySelector('.session-group-btn');
    if (groupBtn) {
      groupBtn.onclick = (e) => {
        e.stopPropagation();
        showGroupAssignPopover(session, groupBtn);
      };
    }

    const timelineBtn = item.querySelector('.session-timeline-btn');
    if (timelineBtn) {
      timelineBtn.onclick = (e) => {
        e.stopPropagation();
        showTimelineViewer(session);
      };
    }

    const archiveBtn = item.querySelector('.session-archive-btn');
    if (archiveBtn) {
      archiveBtn.onclick = async (e) => {
        e.stopPropagation();
        const newVal = session.archived ? 0 : 1;
        if (newVal && activePtyIds.has(session.sessionId)) {
          const confirmed = await showControlDialog({
            title: 'Archive Running Session',
            message: 'Archiving this running session will stop its process first.',
            confirmLabel: 'Stop And Archive',
            tone: 'danger',
            details: {
              Session: cleanDisplayName(session.name || session.aiTitle || session.summary) || session.sessionId,
              Project: session.projectPath ? session.projectPath.split('/').filter(Boolean).slice(-2).join('/') : '',
            },
          });
          if (!confirmed) return;
          await window.api.stopSession(session.sessionId);
          pollActiveSessions();
        }
        await window.api.archiveSession(session.sessionId, newVal);
        session.archived = newVal;
        loadProjects();
        if (newVal) {
          showControlToast({
            message: 'Session archived.',
            actionLabel: 'Undo',
            onAction: async () => {
              await window.api.archiveSession(session.sessionId, 0);
              session.archived = 0;
              loadProjects();
            },
          });
        }
      };
    }
  });
  syncTitleToAriaLabel(sidebarContent);
  syncTitleToTooltip(sidebarContent);

  // Auto-expand slug group if it contains the active session
  if (activeSessionId) {
    const activeItem = sidebarContent.querySelector(`[data-session-id="${activeSessionId}"]`);
    const collapsedGroup = activeItem?.closest('.slug-group.collapsed');
    if (collapsedGroup) {
      collapsedGroup.classList.remove('collapsed');
      saveExpandedSlugs();
    }
    const collapsedUserGroup = activeItem?.closest('.user-group.collapsed');
    if (collapsedUserGroup) {
      collapsedUserGroup.classList.remove('collapsed');
      saveCollapsedGroups();
    }
  }
}

// Bring a session's child rows up to date with their token totals, changing
// only each row's token line so the rows keep their click handlers. A count
// already running for a child is shared, so refreshes during a long count do
// not start another.
async function loadChildTokenTotals(session, item) {
  await Promise.all((session.children || []).map(async child => {
    const totals = await childTokenTotalsCounted(session.sessionId, child, () =>
      window.api.countChildJsonlTokens(session.sessionId, child.agentId));
    if (!totals) return;
    const meta = item.querySelector(`.session-child-item[data-agent-id="${CSS.escape(child.agentId)}"] .session-child-meta`);
    if (meta) {
      meta.textContent = childMetaText(child, totals);
      meta.title = `${totals.messageCount} messages`;
    }
  }));
}

// --- Arrow-key navigation ---
// Up and Down move between the shown rows: project headers, session rows and
// the child agents listed under an expanded session. Rows scrolled out of view
// are included, so the keys scroll through a long list. Right opens a collapsed
// project or a session's children; Left closes them.
const SIDEBAR_SECTION_HEADERS = '.project-header, .ff-project-header, .user-group-header, .slug-group-header, .worktree-header';
const SIDEBAR_NAV_ROWS = `${SIDEBAR_SECTION_HEADERS}, .session-item, .session-child-item`;

function moveSidebarFocus(step) {
  // A session under a project whose folder is missing cannot be opened, so it
  // is not a navigation target.
  const rows = navigationRows(sidebarContent.querySelectorAll(SIDEBAR_NAV_ROWS))
    .filter(el => !el.classList.contains('disabled'));
  const current = document.activeElement?.closest(SIDEBAR_NAV_ROWS);
  const next = rowAtOffset(rows, current, step);
  if (!next) return;
  next.focus({ preventScroll: true });
  next.scrollIntoView({ block: 'nearest' });
}

function toggleSidebarSection(el, open) {
  if (el.matches(SIDEBAR_SECTION_HEADERS)) {
    if (el.classList.contains('collapsed') === open) el.click();
    return true;
  }
  if (el.classList.contains('session-item')) {
    const toggle = el.querySelector('.session-children-toggle');
    if (toggle && (toggle.getAttribute('aria-expanded') === 'true') !== open) {
      // Closing from a child row hides the row that has focus, so focus moves
      // to the session first.
      if (!open && el.querySelector('.session-children')?.contains(document.activeElement)) el.focus();
      toggle.click();
    }
    return true;
  }
  return false;
}

// The listener is attached when this script runs, before app.js creates its
// globals, so the element is looked up here rather than through a global.
document.getElementById('sidebar-content').addEventListener('keydown', (e) => {
  if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
  const target = e.target;
  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target?.isContentEditable) return;
  if (e.key === 'ArrowDown') { e.preventDefault(); moveSidebarFocus(1); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); moveSidebarFocus(-1); }
  else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
    const row = target.closest(`${SIDEBAR_SECTION_HEADERS}, .session-item`);
    if (row && toggleSidebarSection(row, e.key === 'ArrowRight')) e.preventDefault();
  }
});

// Folder-first rebind: reuse all the directory-first bindings (the global
// selectors cover folders, slug groups, more-toggles and session rows; the
// per-project loop tolerates absent headers), then wire up the folder-first
// project sub-section headers (collapse toggle + per-project new session).
function rebindFolderFirstEvents(projects) {
  rebindSidebarEvents(projects);

  sidebarContent.querySelectorAll('.ff-project-header').forEach(header => {
    const newBtn = header.querySelector('.ff-project-new-btn');
    if (newBtn) {
      newBtn.onclick = (e) => {
        e.stopPropagation();
        const path = newBtn.dataset.projectPath;
        const project = [...cachedProjects, ...cachedAllProjects].find(p => p.projectPath === path)
          || { folder: encodeProjectPath(path), projectPath: path, sessions: [] };
        // Inside a folder, this button is scoped to a specific project dir AND its
        // parent group, so the new session both lands in the right directory and is
        // assigned to the folder (matching the folder's own "+" button behaviour).
        const groupId = newBtn.dataset.groupId || null;
        showNewSessionPopover(project, newBtn, { groupId });
      };
    }
    const toggle = (e) => {
      if (e.target.closest('.ff-project-new-btn')) return;
      header.classList.toggle('collapsed');
    };
    header.onclick = toggle;
    const name = header.querySelector('.ff-project-name')?.textContent || 'project';
    makeButtonLike(header, toggle, `Toggle ${name} sessions`);
  });
}

function buildSessionItem(session) {
  const item = document.createElement('div');
  item.className = 'session-item';
  item.id = 'si-' + session.sessionId;
  if (session.type === 'terminal') item.classList.add('is-terminal');
  const runtimeUi = getAgentRuntimeUi(session.runtime || 'claude');
  if (runtimeUi.sidebarClass) item.classList.add(runtimeUi.sidebarClass);
  if (session.archived) item.classList.add('archived-item');
  if (activePtyIds.has(session.sessionId)) item.classList.add('has-running-pty');
  if (attentionSessions.has(session.sessionId)) item.classList.add('needs-attention');
  if (responseReadySessions.has(session.sessionId)) item.classList.add('response-ready');
  if (sessionBusyState.get(session.sessionId)) item.classList.add('cli-busy');
  if (sidebarSelectedSessionIds.has(session.sessionId)) {
    item.classList.add('bulk-selected');
    item.setAttribute('aria-selected', 'true');
  } else {
    item.setAttribute('aria-selected', 'false');
  }
  item.dataset.sessionId = session.sessionId;

  const modified = lastActivityTime.get(session.sessionId) || new Date(session.modified);
  const timeStr = formatDate(modified);
  const displayName = cleanDisplayName(session.name || session.aiTitle || session.summary);
  const runtimeState = getSessionRuntimeState();
  const status = getSessionStatus(session, runtimeState);
  const staleOpen = isStaleOpenSession(session, runtimeState);
  const statusLabel = staleOpen ? `${status.label} · 2d+ idle` : status.label;
  const health = getSessionHealth(session);
  item.classList.add(status.className);
  if (staleOpen) item.classList.add('stale-open');
  item.classList.add(health.className);

  const row = document.createElement('div');
  row.className = 'session-row';

  // Pin
  const pin = document.createElement('span');
  pin.className = 'session-pin' + (session.starred ? ' pinned' : '');
  pin.title = session.starred ? 'Unpin session' : 'Pin session';
  pin.setAttribute('aria-label', pin.title);
  pin.innerHTML = session.starred
    ? '<svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor"><path d="M9.828.722a.5.5 0 0 1 .354.146l4.95 4.95a.5.5 0 0 1-.707.707c-.28-.28-.576-.49-.888-.656L10.073 9.333l-.07 3.181a.5.5 0 0 1-.853.354l-3.535-3.536-4.243 4.243a.5.5 0 1 1-.707-.707l4.243-4.243L1.372 5.11a.5.5 0 0 1 .354-.854l3.18-.07L8.37 .722A3.37 3.37 0 0 1 9.12.074a.5.5 0 0 1 .708.002l-.707.707z"/></svg>'
    : '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><path d="M9.828.722a.5.5 0 0 1 .354.146l4.95 4.95a.5.5 0 0 1-.707.707c-.28-.28-.576-.49-.888-.656L10.073 9.333l-.07 3.181a.5.5 0 0 1-.853.354l-3.535-3.536-4.243 4.243a.5.5 0 1 1-.707-.707l4.243-4.243L1.372 5.11a.5.5 0 0 1 .354-.854l3.18-.07L8.37 .722A3.37 3.37 0 0 1 9.12.074a.5.5 0 0 1 .708.002l-.707.707z"/></svg>';

  // Running status dot
  const dot = document.createElement('span');
  dot.className = 'session-status-dot' + (activePtyIds.has(session.sessionId) ? ' running' : '');

  const indicators = document.createElement('div');
  indicators.className = 'session-indicators';
  indicators.appendChild(pin);
  indicators.appendChild(dot);

  // Info block
  const info = document.createElement('div');
  info.className = 'session-info';

  const summaryEl = document.createElement('div');
  summaryEl.className = 'session-summary';
  fillSessionSummaryWithRuntime(summaryEl, session, displayName);

  const detailEl = document.createElement('div');
  detailEl.className = 'session-card-details';

  const statusChip = document.createElement('span');
  statusChip.className = `session-detail-pill session-status-chip ${status.className}`;
  statusChip.textContent = statusLabel;
  if (staleOpen) statusChip.title = 'Open with no activity for over 2 days';
  detailEl.appendChild(statusChip);
  if (health.state !== 'healthy') {
    const healthChip = document.createElement('button');
    healthChip.type = 'button';
    healthChip.className = `session-detail-pill session-health-chip ${health.className}`;
    healthChip.textContent = health.label;
    healthChip.title = 'Create handoff';
    healthChip.setAttribute('aria-label', `Create handoff for ${displayName}`);
    detailEl.appendChild(healthChip);
  }

  const quietParts = getQuietDetailParts({
    timeLabel: timeStr,
    session,
    includeMetrics: health.state !== 'healthy',
  });
  const worktreeLabel = getWorktreeLabel(session);
  if (worktreeLabel) quietParts.push(worktreeLabel);
  if (typeof getSessionFilePanelSummary === 'function') {
    const fileSummary = getSessionFilePanelSummary(session.sessionId);
    if (fileSummary?.label) {
      quietParts.push(`${fileSummary.type === 'diff' ? 'Diff' : 'File'} ${fileSummary.label}`);
    }
  }
  if (quietParts.length > 0) {
    const quietLine = document.createElement('div');
    quietLine.className = 'session-quiet-details';
    quietLine.textContent = quietParts.join(' · ');
    detailEl.appendChild(quietLine);
    // Compact density hides the metrics line; keep them reachable on hover.
    item.title = quietParts.join(' · ');
  }

  if (session.type === 'terminal') {
    const badge = document.createElement('span');
    badge.className = 'terminal-badge';
    badge.innerHTML = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 9l3 3-3 3m5 0h3M5 20h14a2 2 0 002-2V6a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z"/></svg>';
    summaryEl.prepend(badge);
  }
  // Shown only in compact density (CSS): time stays visible when the
  // quiet-details line is hidden.
  const compactTime = document.createElement('span');
  compactTime.className = 'session-time-compact';
  compactTime.textContent = timeStr;
  info.appendChild(summaryEl);
  if (detailEl.children.length > 0) info.appendChild(detailEl);

  // Action buttons container
  const actions = document.createElement('div');
  actions.className = 'session-actions';

  const stopBtn = document.createElement('button');
  stopBtn.className = 'session-stop-btn';
  stopBtn.title = 'Stop session';
  stopBtn.innerHTML = '<svg width="12" height="12" viewBox="0 0 12 12" fill="currentColor"><rect x="2" y="2" width="8" height="8" rx="1"/></svg>';

  const archiveBtn = document.createElement('button');
  archiveBtn.className = 'session-archive-btn';
  archiveBtn.title = session.archived ? 'Unarchive' : 'Archive';
  archiveBtn.innerHTML = ICONS.archive(16);

  const forkBtn = document.createElement('button');
  forkBtn.className = 'session-fork-btn';
  forkBtn.title = 'Fork session';
  forkBtn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 3h5v5"/><path d="M8 3h-5v5"/><path d="M21 3l-7.536 7.536a5 5 0 0 0-1.464 3.534v6.93"/><path d="M3 3l7.536 7.536a5 5 0 0 1 1.464 3.534v.93"/></svg>';

  const jsonlBtn = document.createElement('button');
  jsonlBtn.className = 'session-jsonl-btn';
  jsonlBtn.title = 'View messages';
  jsonlBtn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 9a2 2 0 0 1-2 2H6l-4 4V4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2z"/><path d="M18 9h2a2 2 0 0 1 2 2v11l-4-4h-6a2 2 0 0 1-2-2v-1"/></svg>';

  const copyIdBtn = document.createElement('button');
  copyIdBtn.className = 'session-copy-id-btn';
  copyIdBtn.title = 'Copy session ID';
  copyIdBtn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';

  const assignedGroup = (typeof getGroupForSession === 'function' && typeof groupsState !== 'undefined')
    ? getGroupForSession(groupsState, session.sessionId)
    : null;
  const groupBtn = document.createElement('button');
  groupBtn.className = 'session-group-btn' + (assignedGroup ? ' assigned' : '');
  groupBtn.title = assignedGroup ? `Group: ${assignedGroup.name}` : 'Add to group';
  if (assignedGroup) groupBtn.style.setProperty('--user-group-color', assignedGroup.color);
  groupBtn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>';

  const timelineBtn = document.createElement('button');
  timelineBtn.className = 'session-timeline-btn';
  timelineBtn.title = 'View timeline';
  timelineBtn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 6v6l4 2"/><circle cx="12" cy="12" r="9"/></svg>';

  const launchConfigBtn = document.createElement('button');
  launchConfigBtn.className = 'session-launch-config-btn';
  launchConfigBtn.title = 'Resume with config';
  launchConfigBtn.innerHTML = ICONS.launchConfig(14);

  const handoffBtn = document.createElement('button');
  handoffBtn.className = 'session-handoff-btn';
  handoffBtn.title = 'Create handoff';
  handoffBtn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 7h8"/><path d="M8 11h8"/><path d="M8 15h5"/><path d="M5 3h14a2 2 0 0 1 2 2v14l-4-3H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z"/></svg>';

  const annotationsBtn = document.createElement('button');
  annotationsBtn.className = 'session-annotations-btn';
  annotationsBtn.title = 'Notes and tags';
  annotationsBtn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 4h16v16H4z"/><path d="M8 9h8M8 13h6M8 17h4"/></svg>';

  const transferBtn = document.createElement('button');
  transferBtn.className = 'session-transfer-btn';
  transferBtn.title = 'Send context';
  transferBtn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h13"/><path d="m14 8 4 4-4 4"/><path d="M5 5v14"/></svg>';

  actions.appendChild(stopBtn);
  actions.appendChild(copyIdBtn);
  actions.appendChild(groupBtn);
  if (session.type !== 'terminal') {
    if (health.state !== 'healthy') actions.appendChild(handoffBtn);
    actions.appendChild(annotationsBtn);
    actions.appendChild(transferBtn);
    actions.appendChild(forkBtn);
    actions.appendChild(timelineBtn);
    actions.appendChild(jsonlBtn);
    actions.appendChild(archiveBtn);
    actions.appendChild(launchConfigBtn);
  }

  row.appendChild(indicators);
  row.appendChild(info);
  row.appendChild(compactTime);
  row.appendChild(actions);
  item.appendChild(row);

  if (session.children && session.children.length > 0) {
    const open = typeof expandedChildSessions !== 'undefined' && expandedChildSessions.has(session.sessionId);
    const toggle = buildChildrenToggle(session.children, { open }, session.sessionId);
    item.appendChild(toggle);
    item.appendChild(buildChildrenList(session.children, { open }, session.sessionId));
  }

  return item;
}

// Small dialog for creating/editing a group (name + color). Resolves to
// { name, color } or null if cancelled.
function showGroupEditorDialog({ title = 'New Group', name = '', color = '' } = {}) {
  const palette = (typeof GROUP_COLORS !== 'undefined' && GROUP_COLORS) || ['#8088ff'];
  return new Promise(resolve => {
    let selectedColor = color || palette[0];
    let settled = false;

    const overlay = document.createElement('div');
    overlay.className = 'control-dialog-overlay';

    const dialog = document.createElement('div');
    dialog.className = 'control-dialog group-editor-dialog';
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    dialog.setAttribute('aria-labelledby', 'group-editor-title');

    dialog.innerHTML = `
      <div class="control-dialog-kicker">Session Group</div>
      <h3 id="group-editor-title">${escapeHtml(title)}</h3>
      <input type="text" class="group-editor-name" placeholder="Group name" maxlength="40" />
      <div class="group-editor-swatches" role="group" aria-label="Group color"></div>
      <div class="control-dialog-actions">
        <button type="button" class="control-dialog-cancel">Cancel</button>
        <button type="button" class="control-dialog-confirm">Save</button>
      </div>
    `;

    const input = dialog.querySelector('.group-editor-name');
    input.value = name;
    const swatchesEl = dialog.querySelector('.group-editor-swatches');

    function renderSwatches() {
      swatchesEl.innerHTML = '';
      const selectedLc = (selectedColor || '').toLowerCase();
      const inPalette = palette.some(c => c.toLowerCase() === selectedLc);
      for (const swatchColor of palette) {
        const swatch = document.createElement('button');
        swatch.type = 'button';
        swatch.className = 'group-editor-swatch' + (swatchColor.toLowerCase() === selectedLc ? ' selected' : '');
        swatch.style.background = swatchColor;
        swatch.title = swatchColor;
        swatch.setAttribute('aria-label', `Color ${swatchColor}`);
        swatch.addEventListener('click', () => {
          selectedColor = swatchColor;
          renderSwatches();
        });
        swatchesEl.appendChild(swatch);
      }

      // Custom colour: a native OS colour input styled as a swatch. When the active
      // colour isn't one of the presets, this swatch is "selected" and filled with it.
      const custom = document.createElement('label');
      custom.className = 'group-editor-swatch group-editor-swatch-custom' + (!inPalette ? ' selected' : '');
      custom.title = 'Custom color';
      custom.setAttribute('aria-label', 'Choose a custom color');
      if (!inPalette) custom.style.background = selectedColor;

      const picker = document.createElement('input');
      picker.type = 'color';
      picker.className = 'group-editor-color-input';
      // The native input only accepts #rrggbb; seed it with the current colour or a default.
      picker.value = /^#[0-9a-f]{6}$/i.test(selectedColor) ? selectedColor : palette[0];
      // Update on `input` (fires live while dragging) but mutate the DOM directly
      // instead of re-rendering — a re-render would recreate the input and close the
      // OS picker mid-interaction.
      picker.addEventListener('input', () => {
        selectedColor = picker.value;
        swatchesEl.querySelectorAll('.group-editor-swatch').forEach(el => el.classList.remove('selected'));
        custom.classList.add('selected');
        custom.style.background = selectedColor;
      });
      custom.appendChild(picker);
      swatchesEl.appendChild(custom);
    }
    renderSwatches();

    function finish(result) {
      if (settled) return;
      settled = true;
      document.removeEventListener('keydown', onKey);
      overlay.remove();
      resolve(result);
    }

    function confirm() {
      const value = input.value.trim();
      if (!value) {
        input.focus();
        return;
      }
      finish({ name: value, color: selectedColor });
    }

    function onKey(event) {
      if (event.key === 'Escape') finish(null);
      if (event.key === 'Enter' && document.activeElement === input) confirm();
    }

    dialog.querySelector('.control-dialog-cancel').addEventListener('click', () => finish(null));
    dialog.querySelector('.control-dialog-confirm').addEventListener('click', confirm);
    overlay.addEventListener('click', event => { if (event.target === overlay) finish(null); });
    document.addEventListener('keydown', onKey);

    overlay.appendChild(dialog);
    document.body.appendChild(overlay);
    input.focus();
    input.select();
  });
}

// Per-session popover: assign to an existing group, create a new one, or remove.
function showGroupAssignPopover(session, anchorEl) {
  document.querySelectorAll('.group-assign-popover').forEach(el => el.remove());

  const popover = document.createElement('div');
  popover.className = 'new-session-popover group-assign-popover';

  const current = getGroupForSession(groupsState, session.sessionId);

  for (const group of [...groupsState.groups].sort((a, b) => (a.order ?? 0) - (b.order ?? 0))) {
    const btn = document.createElement('button');
    btn.className = 'popover-option' + (current && current.id === group.id ? ' active' : '');
    const dot = `<span class="group-assign-dot" style="background:${escapeHtml(group.color)}"></span>`;
    btn.innerHTML = `${dot}<span class="group-assign-name">${escapeHtml(group.name)}</span>${current && current.id === group.id ? '<span class="group-assign-check">&#10003;</span>' : ''}`;
    btn.onclick = () => {
      popover.remove();
      assignSessionToGroup(session.sessionId, group.id);
    };
    popover.appendChild(btn);
  }

  const newBtn = document.createElement('button');
  newBtn.className = 'popover-option group-assign-new';
  newBtn.innerHTML = '<span class="group-assign-dot group-assign-dot-new">+</span><span class="group-assign-name">New group…</span>';
  newBtn.onclick = async () => {
    popover.remove();
    const result = await showGroupEditorDialog({ title: 'New Group' });
    if (result) createGroupForSession(session.sessionId, result);
  };
  popover.appendChild(newBtn);

  if (current) {
    const removeBtn = document.createElement('button');
    removeBtn.className = 'popover-option group-assign-remove';
    removeBtn.innerHTML = '<span class="group-assign-name">Remove from group</span>';
    removeBtn.onclick = () => {
      popover.remove();
      assignSessionToGroup(session.sessionId, null);
    };
    popover.appendChild(removeBtn);
  }

  positionPopover(popover, anchorEl);
}

// Group header menu: rename, recolor, delete.
function showGroupMenu(groupId, anchorEl) {
  document.querySelectorAll('.group-assign-popover').forEach(el => el.remove());
  const group = groupsState.groups.find(g => g.id === groupId);
  if (!group) return;

  const popover = document.createElement('div');
  popover.className = 'new-session-popover group-assign-popover';

  const editBtn = document.createElement('button');
  editBtn.className = 'popover-option';
  editBtn.innerHTML = '<span class="group-assign-name">Rename / recolor…</span>';
  editBtn.onclick = async () => {
    popover.remove();
    const result = await showGroupEditorDialog({ title: 'Edit Group', name: group.name, color: group.color });
    if (!result) return;
    if (result.name !== group.name) renameUserGroup(groupId, result.name);
    if (result.color !== group.color) recolorUserGroup(groupId, result.color);
  };
  popover.appendChild(editBtn);

  const deleteBtn = document.createElement('button');
  deleteBtn.className = 'popover-option group-assign-remove';
  deleteBtn.innerHTML = '<span class="group-assign-name">Delete group</span>';
  deleteBtn.onclick = async () => {
    popover.remove();
    const confirmed = await showControlDialog({
      title: 'Delete Group',
      message: 'Sessions in this group return to their project. Session files are not affected.',
      confirmLabel: 'Delete Group',
      tone: 'warning',
      details: { Group: group.name },
    });
    if (confirmed) removeUserGroup(groupId);
  };
  popover.appendChild(deleteBtn);

  positionPopover(popover, anchorEl);
}

function positionPopover(popover, anchorEl) {
  document.body.appendChild(popover);
  const rect = anchorEl.getBoundingClientRect();
  const popoverHeight = popover.offsetHeight;
  if (rect.bottom + 4 + popoverHeight > window.innerHeight) {
    popover.style.top = (rect.top - popoverHeight - 4) + 'px';
  } else {
    popover.style.top = (rect.bottom + 4) + 'px';
  }
  popover.style.left = Math.max(8, Math.min(rect.left, window.innerWidth - popover.offsetWidth - 8)) + 'px';

  function onClickOutside(e) {
    if (!popover.contains(e.target) && e.target !== anchorEl) {
      popover.remove();
      document.removeEventListener('mousedown', onClickOutside);
    }
  }
  setTimeout(() => document.addEventListener('mousedown', onClickOutside), 0);
}

function bindSessionSummaryRename(summaryEl, session) {
  if (!summaryEl) return;
  // Clicks on the title must not open the session or start a drag — otherwise
  // the first click of a double-click focuses the terminal and the rename input
  // immediately blurs.
  summaryEl.onpointerdown = (e) => e.stopPropagation();
  summaryEl.onmousedown = (e) => e.stopPropagation();
  summaryEl.onclick = (e) => e.stopPropagation();
  summaryEl.ondblclick = (e) => {
    e.stopPropagation();
    e.preventDefault();
    startRename(summaryEl, session);
  };
}

function restoreSessionSummary(input, session, text) {
  const newSummary = document.createElement('div');
  newSummary.className = 'session-summary';
  if (typeof fillSessionSummaryWithRuntime === 'function') {
    fillSessionSummaryWithRuntime(newSummary, session, text);
  } else {
    newSummary.textContent = text;
  }
  bindSessionSummaryRename(newSummary, session);
  input.replaceWith(newSummary);
  return newSummary;
}

function startRename(summaryEl, session) {
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'session-rename-input';
  input.value = session.name || session.aiTitle || session.summary;
  input.addEventListener('pointerdown', (e) => e.stopPropagation());
  input.addEventListener('mousedown', (e) => e.stopPropagation());
  input.addEventListener('click', (e) => e.stopPropagation());

  summaryEl.replaceWith(input);
  requestAnimationFrame(() => {
    input.focus();
    input.select();
  });

  let done = false;
  const fallback = session.aiTitle || session.summary;
  const persistName = typeof sessionNameToPersist === 'function'
    ? sessionNameToPersist
    : (value) => String(value || '').trim() || null;

  const finish = async (persist) => {
    if (done) return;
    done = true;
    input.removeEventListener('blur', onBlur);
    if (persist) {
      const nameToSave = persistName(input.value, fallback);
      try {
        await window.api.renameSession(session.sessionId, nameToSave);
        session.name = nameToSave;
      } catch {
        // Keep the typed label even if persistence fails so the user can retry.
      }
    }
    const display = persist
      ? (session.name || persistName(input.value, fallback) || fallback)
      : (session.name || fallback);
    if (input.isConnected) restoreSessionSummary(input, session, display);
  };

  const onBlur = () => { finish(true); };

  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') {
      e.preventDefault();
      finish(true);
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      finish(false);
    }
  });
  // Attach blur after the double-click's leftover mouse events have settled,
  // otherwise the input focuses and immediately blurs.
  setTimeout(() => {
    if (!done) input.addEventListener('blur', onBlur);
  }, 0);
}

// Inline rename for a user group, mirroring session startRename: swap the name
// label for an input, persist via renameUserGroup on blur/Enter, restore on
// Escape. Clicks inside the input stop propagation so the group header's
// collapse toggle doesn't fire while editing.
function startGroupRename(nameEl, group) {
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'group-rename-input';
  input.value = group.name || '';
  input.maxLength = 40;
  input.addEventListener('mousedown', (e) => e.stopPropagation());
  input.addEventListener('click', (e) => e.stopPropagation());

  nameEl.replaceWith(input);
  input.focus();
  input.select();

  const rebuildName = (text) => {
    const newName = document.createElement('div');
    newName.className = 'user-group-name';
    newName.textContent = text;
    newName.addEventListener('dblclick', (ev) => {
      ev.stopPropagation();
      startGroupRename(newName, group);
    });
    input.replaceWith(newName);
  };

  const save = () => {
    const value = input.value.trim();
    if (value && value !== group.name && typeof renameUserGroup === 'function') {
      group.name = value;
      renameUserGroup(group.id, value); // persists + re-renders sidebar
      return; // re-render rebuilds the header from scratch
    }
    rebuildName(group.name);
  };

  input.addEventListener('blur', save);
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') input.blur();
    if (e.key === 'Escape') {
      input.removeEventListener('blur', save);
      rebuildName(group.name);
    }
  });
}

// Drag a sidebar session row onto a user group to assign it. A lightweight ghost
// follows the cursor and the `.user-group` under the pointer is highlighted;
// dropping on it calls assignSessionToGroup. Drag only begins after a small move
// threshold so ordinary clicks still open the session, and the trailing click is
// suppressed when a drag actually happened.
function startSidebarSessionDrag(session, item, e) {
  if (e.button !== 0) return;
  // Don't hijack interactions with the row's controls, pin, chips, or inputs.
  if (e.target.closest('button, input, .session-actions, .session-pin, .session-health-chip, .session-summary')) return;
  if (item.classList.contains('disabled')) return;

  const startX = e.clientX;
  const startY = e.clientY;
  let dragging = false;
  let ghost = null;
  let dropTarget = null;

  const clearDropTarget = () => {
    if (dropTarget) {
      dropTarget.classList.remove('drop-target');
      dropTarget = null;
    }
  };

  const beginDrag = () => {
    dragging = true;
    document.body.classList.add('sidebar-session-dragging');
    item.classList.add('dragging');
    const label = cleanDisplayName(session.name || session.aiTitle || session.summary) || session.sessionId;
    ghost = document.createElement('div');
    ghost.className = 'sidebar-drag-ghost';
    ghost.textContent = label;
    document.body.appendChild(ghost);
  };

  const moveGhost = (x, y) => {
    if (ghost) {
      ghost.style.left = (x + 12) + 'px';
      ghost.style.top = (y + 12) + 'px';
    }
  };

  const updateDropTarget = (x, y) => {
    const el = document.elementFromPoint(x, y);
    const group = el && el.closest ? el.closest('.user-group') : null;
    if (group === dropTarget) return;
    clearDropTarget();
    if (group) {
      dropTarget = group;
      dropTarget.classList.add('drop-target');
    }
  };

  const onMove = (ev) => {
    if (!dragging) {
      if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 6) return;
      beginDrag();
    }
    moveGhost(ev.clientX, ev.clientY);
    updateDropTarget(ev.clientX, ev.clientY);
  };

  const cleanup = () => {
    document.removeEventListener('pointermove', onMove);
    document.removeEventListener('pointerup', onUp);
    document.body.classList.remove('sidebar-session-dragging');
    item.classList.remove('dragging');
    if (ghost) { ghost.remove(); ghost = null; }
    clearDropTarget();
  };

  const onUp = (ev) => {
    if (dragging) {
      const target = dropTarget;
      const groupId = target ? target.dataset.groupId : null;
      cleanup();
      if (groupId && typeof assignSessionToGroup === 'function') {
        const current = (typeof getGroupForSession === 'function' && typeof groupsState !== 'undefined')
          ? getGroupForSession(groupsState, session.sessionId)
          : null;
        if (!current || current.id !== groupId) {
          assignSessionToGroup(session.sessionId, groupId);
        }
      }
      // Swallow the click that fires after pointerup so the row doesn't open.
      const swallow = (clickEv) => {
        clickEv.stopPropagation();
        clickEv.preventDefault();
      };
      document.addEventListener('click', swallow, { capture: true, once: true });
      setTimeout(() => document.removeEventListener('click', swallow, { capture: true }), 0);
    } else {
      cleanup();
    }
  };

  document.addEventListener('pointermove', onMove);
  document.addEventListener('pointerup', onUp);
}
