// --- Sidebar rendering ---
// Depends on globals: sidebarContent, openSessions, activeSessionId, activePtyIds,
// pendingSessions, sessionMap, sortedOrder, searchMatchIds,
// searchMatchProjectPaths, showStarredOnly, showRunningOnly, showTodayOnly,
// visibleSessionCount, sessionMaxAgeDays, attentionSessions, responseReadySessions,
// sessionBusyState, cachedProjects, cachedAllProjects, gridCards, gridViewActive (app.js)
// Depends on: cleanDisplayName, formatDate, escapeHtml (utils.js), ICONS (icons.js),
// showSession (terminal-manager.js), confirmAndStopSession, pollActiveSessions,
// showNewSessionPopover, openSettingsViewer, showResumeSessionDialog,
// showJsonlViewer, forkSession, openSession, loadProjects, markUnread,
// clearUnread, refreshSidebar (app.js/dialogs.js)

// A session counts as running while its PTY is alive, or while it's pending —
// a just-launched session has no PTY in activePtyIds until the next poll. A
// pending session whose process died is marked exited and no longer counts.
function isSessionRunning(sessionId) {
  if (activePtyIds.has(sessionId)) return true;
  const pending = pendingSessions.get(sessionId);
  return !!pending && !pending.exited;
}

function slugId(slug) {
  return 'slug-' + slug.replace(/[^a-zA-Z0-9_-]/g, '_');
}

function folderId(projectPath) {
  return 'project-' + projectPath.replace(/[^a-zA-Z0-9_-]/g, '_');
}

function buildSlugGroup(slug, sessions) {
  const group = document.createElement('div');
  const id = slugId(slug);
  const expanded = getExpandedSlugs().has(id);
  group.className = expanded ? 'slug-group' : 'slug-group collapsed';
  group.id = id;

  const mostRecent = sessions.reduce((a, b) =>
    new Date(b.modified) > new Date(a.modified) ? b : a);
  const displayName = cleanDisplayName(mostRecent.name || mostRecent.aiTitle || mostRecent.summary || slug);
  const mostRecentTime = new Date(mostRecent.modified);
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

  const meta = document.createElement('div');
  meta.className = 'slug-group-meta';
  meta.innerHTML = `<span class="slug-group-dot${hasRunning ? ' running' : ''}"></span><span class="slug-group-count">${sessions.length} sessions</span> ${escapeHtml(timeStr)}`;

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

// Process a list of sessions: filter, sort, slug-group, order, and truncate.
// `project` needs `.sessions`, a `.projectPath` used as the order key, and an
// optional `._projectMatchedOnly`. The Projects tab passes a synthetic key
// ("project:<id>") and its own previous order list.
// Returns { filtered, visible, older, sortOrderEntry } or null if the group
// should be skipped.
function processProjectSessions(project, resort, previousOrder = sortedOrder) {
  let filtered = project.sessions;
  if (showStarredOnly) filtered = filtered.filter(s => s.starred);
  if (showRunningOnly) filtered = filtered.filter(s => activePtyIds.has(s.sessionId));
  if (showTodayOnly) {
    const now = new Date();
    const todayStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    filtered = filtered.filter(s => {
      if (!s.modified) return false;
      const d = new Date(s.modified);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` === todayStr;
    });
  }
  const anyFilterActive = showStarredOnly || showRunningOnly || showTodayOnly || searchMatchIds !== null;
  if (filtered.length === 0 && !project._projectMatchedOnly && (project.sessions.length > 0 || anyFilterActive)) return null;

  // Sort
  filtered = [...filtered].sort((a, b) => {
    const aRunning = isSessionRunning(a.sessionId);
    const bRunning = isSessionRunning(b.sessionId);
    const aPri = (a.starred && aRunning ? 3 : aRunning ? 2 : a.starred ? 1 : 0);
    const bPri = (b.starred && bRunning ? 3 : bRunning ? 2 : b.starred ? 1 : 0);
    if (aPri !== bPri) return bPri - aPri;
    return new Date(b.modified) - new Date(a.modified);
  });

  // Slug grouping
  const slugMap = new Map();
  const ungrouped = [];
  for (const session of filtered) {
    if (session.slug) {
      if (!slugMap.has(session.slug)) slugMap.set(session.slug, []);
      slugMap.get(session.slug).push(session);
    } else {
      ungrouped.push(session);
    }
  }
  const allItems = [];
  for (const session of ungrouped) {
    const isRunning = isSessionRunning(session.sessionId);
    allItems.push({ sortTime: new Date(session.modified).getTime(), pinned: !!session.starred, running: isRunning, element: buildSessionItem(session) });
  }
  for (const [slug, sessions] of slugMap) {
    const mostRecentTime = Math.max(...sessions.map(s => new Date(s.modified).getTime()));
    const hasRunning = sessions.some(s => isSessionRunning(s.sessionId));
    const hasPinned = sessions.some(s => s.starred);
    const element = sessions.length === 1 ? buildSessionItem(sessions[0]) : buildSlugGroup(slug, sessions);
    allItems.push({ sortTime: mostRecentTime, pinned: hasPinned, running: hasRunning, element });
  }

  // Sort render items
  const prevEntry = previousOrder.find(e => e.projectPath === project.projectPath);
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
  if (searchMatchIds !== null || showStarredOnly || showRunningOnly || showTodayOnly) {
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
    if (visible.length === 0 && older.length > 0) { visible = older; older = []; }
  }

  return {
    filtered, visible, older,
    sortOrderEntry: { projectPath: project.projectPath, itemIds: allItems.map(item => item.element.id) },
  };
}

// Build the sessions list DOM (shared between folders, worktrees and projects)
function buildSessionsList(fId, visible, older) {
  const sessionsList = document.createElement('div');
  sessionsList.className = 'project-sessions';
  sessionsList.id = 'sessions-' + fId;
  for (const item of visible) sessionsList.appendChild(item.element);
  if (older.length > 0) {
    const moreBtn = document.createElement('div');
    moreBtn.className = 'sessions-more-toggle';
    moreBtn.id = 'older-' + fId;

    const moreLabel = document.createElement('span');
    moreLabel.className = 'sessions-more-label';

    const archiveOlderBtn = document.createElement('button');
    archiveOlderBtn.className = 'sessions-older-archive-btn';
    archiveOlderBtn.title = 'Archive all older sessions';
    archiveOlderBtn.setAttribute('aria-label', 'Archive all older sessions');
    archiveOlderBtn.innerHTML = ICONS.archive(14);

    moreBtn.appendChild(moreLabel);
    moreBtn.appendChild(archiveOlderBtn);
    const olderList = document.createElement('div');
    olderList.className = 'sessions-older';
    olderList.id = 'older-list-' + fId;
    olderList.style.display = 'none';
    for (const item of older) olderList.appendChild(item.element);
    // An older render item can be a slug group containing several sessions.
    // Count the actual unarchived session rows so this label matches the
    // archive confirmation and the work the archive button will perform.
    const olderSessionCount = olderList.querySelectorAll('.session-item:not(.archived-item)').length;
    moreLabel.textContent = `+ ${olderSessionCount} older`;
    sessionsList.appendChild(moreBtn);
    sessionsList.appendChild(olderList);
  }
  return sessionsList;
}

// morphdom callback: carry DOM-only state (collapse, expansion, an open rename)
// from the element on screen to its replacement. Shared with the Projects tab.
function preserveSidebarDomState(fromEl, toEl) {
  // Skip updating session items that have an active rename input
  if (fromEl.classList.contains('session-item') && fromEl.querySelector('.session-rename-input')) {
    return false;
  }
  if (fromEl.classList.contains('project-header')) {
    if (fromEl.classList.contains('collapsed')) {
      toEl.classList.add('collapsed');
    } else {
      toEl.classList.remove('collapsed');
    }
  }
  if (fromEl.classList.contains('slug-group') || fromEl.classList.contains('worktree-header')) {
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
    const label = toEl.querySelector('.sessions-more-label');
    if (label) label.textContent = '- hide older';
  }
  if (fromEl.classList.contains('slug-group-older') && fromEl.style.display !== 'none') {
    toEl.style.display = '';
  }
  if (fromEl.classList.contains('slug-group-more') && fromEl.classList.contains('expanded')) {
    toEl.classList.add('expanded');
  }
  return true;
}

function labelSidebarButtons(root) {
  for (const button of root.querySelectorAll('button[title]:not([title=""])')) {
    button.dataset.tooltip = button.title;
    if (!button.hasAttribute('aria-label')) button.setAttribute('aria-label', button.title);
    // An empty title also suppresses tooltips inherited from ancestor headers.
    button.title = '';
  }
}

function installSidebarTooltips(root) {
  labelSidebarButtons(root);
  const tooltip = document.createElement('div');
  tooltip.className = 'sidebar-tooltip';
  tooltip.setAttribute('aria-hidden', 'true');
  tooltip.hidden = true;
  document.body.appendChild(tooltip);

  let pointer = null;
  let anchor = null;
  let dismissed = null;
  const buttonFor = (element) => {
    const button = element?.closest('button[data-tooltip], button[title]:not([title=""])');
    if (!button || !root.contains(button)) return null;
    if (button.title) {
      button.dataset.tooltip = button.title;
      button.setAttribute('aria-label', button.title);
      button.title = '';
    }
    return button.dataset.tooltip ? button : null;
  };

  const refresh = () => {
    const hovered = pointer ? buttonFor(document.elementFromPoint(pointer.x, pointer.y)) : null;
    const focused = document.hasFocus() && document.activeElement?.matches(':focus-visible')
      ? buttonFor(document.activeElement) : null;
    anchor = hovered || focused;
    if (dismissed !== anchor) dismissed = null;
    tooltip.hidden = !anchor || anchor === dismissed || anchor.getClientRects().length === 0;
    if (tooltip.hidden) return;

    if (tooltip.textContent !== anchor.dataset.tooltip) tooltip.textContent = anchor.dataset.tooltip;
    const rect = anchor.getBoundingClientRect();
    const { offsetWidth, offsetHeight } = tooltip;
    const left = rect.left + (rect.width - offsetWidth) / 2;
    const top = rect.top - offsetHeight - 6;
    tooltip.style.left = `${Math.max(8, Math.min(left, window.innerWidth - offsetWidth - 8))}px`;
    tooltip.style.top = `${top < 8 ? rect.bottom + 6 : top}px`;
  };

  const movePointer = (event) => {
    if (event.pointerType === 'touch') return;
    pointer = { x: event.clientX, y: event.clientY };
    refresh();
  };

  const dismiss = () => {
    dismissed = anchor;
    refresh();
  };

  root.addEventListener('pointerover', movePointer);
  root.addEventListener('pointermove', movePointer);
  root.addEventListener('pointerleave', () => {
    pointer = null;
    refresh();
  });
  root.addEventListener('focusin', (event) => {
    if (event.target.matches(':focus-visible')) pointer = null;
    refresh();
  });
  root.addEventListener('focusout', () => queueMicrotask(refresh));
  root.addEventListener('click', dismiss);
  root.addEventListener('scroll', refresh, true);
  window.addEventListener('resize', refresh);
  window.addEventListener('blur', () => {
    pointer = null;
    tooltip.hidden = true;
  });
  window.addEventListener('focus', refresh);
  window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') dismiss();
  });

  return refresh;
}

function renderProjects(projects, resort) {
  const newSidebar = document.createElement('div');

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
  // projects are now in the correct order (data order for resort, preserved order otherwise)

  // Detect worktree projects and group them under their parent
  const worktreePattern = /^(.+?)\/\.claude\/worktrees\/([^/]+)\/?$/;
  const worktreeMap = new Map(); // parentPath → [worktreeProject, ...]
  const worktreeSet = new Set();
  for (const project of projects) {
    const match = project.projectPath.match(worktreePattern);
    if (match) {
      const parentPath = match[1];
      if (!worktreeMap.has(parentPath)) worktreeMap.set(parentPath, []);
      worktreeMap.get(parentPath).push(project);
      worktreeSet.add(project.projectPath);
    }
  }

  const newSortedOrder = [];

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
    group.className = 'project-group';
    group.id = fId;

    const header = document.createElement('div');
    header.className = 'project-header';
    header.id = 'ph-' + fId;
    // A folder that sits inside a project's folder is labelled by the project
    // ("<project> · repos/website") instead of by its last two path segments.
    const rootLabel = typeof projectRootLabel === 'function' ? projectRootLabel(project.projectPath) : null;
    const shortName = rootLabel || shortProjectPath(project.projectPath);
    header.title = project.projectPath;
    if (rootLabel) header.classList.add('project-header--in-project');
    // A project worktree (checked out under <project>/repos/) gets the same
    // branch mark a Claude worktree has.
    const folderMode = typeof projectFolderMode === 'function' ? projectFolderMode(project.projectPath) : null;
    const branchMark = folderMode === 'worktree'
      ? '<span class="worktree-branch-icon project-worktree-icon"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M13 8c0-2.76-2.46-5-5.5-5S2 5.24 2 8h2l1-1 1 1h4"/><path d="M13 7.14A5.82 5.82 0 0 1 16.5 6c3.04 0 5.5 2.24 5.5 5h-3l-1-1-1 1h-3"/><path d="M5.89 9.71c-2.15 2.15-2.3 5.47-.35 7.43l4.24-4.25.7-.7.71-.71 2.12-2.12c-1.95-1.96-5.27-1.8-7.42.35"/><path d="M11 15.5c.5 2.5-.17 4.5-1 6.5h4c2-5.5-.5-12-1-14"/></svg></span> '
      : '';
    header.innerHTML = `<span class="arrow">&#9660;</span> ${branchMark}<span class="project-name">${escapeHtml(shortName)}</span>`;

    const taskBtn = createProjectTaskButton(project);
    if (taskBtn) header.appendChild(taskBtn);

    // The folder's scheduled tasks: a plain clock opens the dialog for a new
    // one; with schedules it is tinted, counts them, and lists them.
    const scheduleBtn = document.createElement('button');
    scheduleBtn.className = 'project-schedule-btn';
    scheduleBtn.innerHTML = ICONS.schedule(16);
    decorateScheduleButton(scheduleBtn, schedulesForFolder(project.projectPath));
    header.appendChild(scheduleBtn);

    const settingsBtn = document.createElement('button');
    settingsBtn.className = 'project-settings-btn';
    settingsBtn.title = 'Project settings';
    settingsBtn.innerHTML = ICONS.gear(16);
    header.appendChild(settingsBtn);

    const archiveGroupBtn = document.createElement('button');
    archiveGroupBtn.className = 'project-archive-btn';
    archiveGroupBtn.title = 'Archive all sessions';
    archiveGroupBtn.innerHTML = ICONS.archive(18);
    header.appendChild(archiveGroupBtn);

    const newBtn = document.createElement('button');
    newBtn.className = 'project-new-btn';
    newBtn.innerHTML = '<svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.5"><line x1="6" y1="2" x2="6" y2="10"/><line x1="2" y1="6" x2="10" y2="6"/></svg>';
    newBtn.title = 'New session';
    header.appendChild(newBtn);

    const sessionsList = buildSessionsList(fId, visible, older);

    // Auto-collapse if most recent session is older than threshold, or project matched with no sessions
    if (project._projectMatchedOnly) {
      header.classList.add('collapsed');
    } else if (searchMatchIds === null && !showStarredOnly && !showRunningOnly) {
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

      const wtTaskBtn = createProjectTaskButton(wt, true);
      if (wtTaskBtn) wtHeader.appendChild(wtTaskBtn);

      const wtNewBtn = document.createElement('button');
      wtNewBtn.className = 'project-new-btn worktree-new-btn';
      wtNewBtn.innerHTML = '<svg width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.5"><line x1="6" y1="2" x2="6" y2="10"/><line x1="2" y1="6" x2="10" y2="6"/></svg>';
      wtNewBtn.title = 'New session in worktree';
      wtHeader.appendChild(wtNewBtn);

      const wtSessionsList = buildSessionsList(wtFId, wtResult.visible, wtResult.older);
      wtSessionsList.className = 'worktree-sessions';

      // Auto-collapse worktree if stale
      if (searchMatchIds === null && !showStarredOnly && !showRunningOnly) {
        const mostRecent = wtResult.filtered[0]?.modified;
        if (mostRecent && (Date.now() - new Date(mostRecent)) > sessionMaxAgeDays * 86400000) {
          wtHeader.classList.add('collapsed');
        }
      }

      wtGroup.appendChild(wtHeader);
      wtGroup.appendChild(wtSessionsList);
      sessionsList.appendChild(wtGroup);
    }

    newSidebar.appendChild(group);
  }

  // Re-apply active state
  if (activeSessionId) {
    const activeItem = newSidebar.querySelector(`[data-session-id="${activeSessionId}"]`);
    if (activeItem) activeItem.classList.add('active');
  }

  labelSidebarButtons(newSidebar);
  morphdom(sidebarContent, newSidebar, {
    childrenOnly: true,
    onBeforeElUpdated: preserveSidebarDomState,
    getNodeKey(node) {
      return node.id || undefined;
    }
  });
  refreshSidebarTooltip();

  // Save the full sorted order (project order + item order) as source of truth
  sortedOrder = newSortedOrder;

  rebindSidebarEvents(projects);

  // Restore terminal focus after morphdom DOM updates, but not if the user is
  // interacting with an input/textarea (search box, rename input, dialogs, etc.)
  const ae = document.activeElement;
  const isUserTyping = ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.isContentEditable || ae.closest('.modal-overlay'));
  if (activeSessionId && openSessions.has(activeSessionId) && !isUserTyping && !sidebarContent.contains(ae)) {
    openSessions.get(activeSessionId).terminal.focus();
  }
}

function rebindSidebarEvents(projects) {
  for (const project of projects) {
    const fId = folderId(project.projectPath);
    const header = document.getElementById('ph-' + fId);
    if (!header) continue;
    const newBtn = header.querySelector('.project-new-btn');
    if (newBtn) {
      newBtn.onclick = (e) => { e.stopPropagation(); showNewSessionPopover(project, newBtn); };
    }
    const taskBtn = header.querySelector('.project-task-btn');
    if (taskBtn) {
      taskBtn.onclick = (e) => { e.stopPropagation(); showTaskPopover(project, taskBtn); };
    }
    const scheduleBtn = header.querySelector('.project-schedule-btn');
    if (scheduleBtn) {
      scheduleBtn.onclick = (e) => { e.stopPropagation(); showFolderScheduleMenu(project.projectPath, scheduleBtn); };
    }
    const settingsBtn = header.querySelector('.project-settings-btn');
    if (settingsBtn) {
      settingsBtn.onclick = (e) => { e.stopPropagation(); openSettingsViewer('project', project.projectPath); };
    }
    const archiveGroupBtn = header.querySelector('.project-archive-btn');
    if (archiveGroupBtn) {
      archiveGroupBtn.onclick = async (e) => {
        e.stopPropagation();
        const sessions = project.sessions.filter(s => !s.archived);
        if (sessions.length === 0) return;
        const shortName = shortProjectPath(project.projectPath);
        if (!confirm(`Archive all ${sessions.length} session${sessions.length > 1 ? 's' : ''} in ${shortName}?`)) return;
        for (const s of sessions) {
          if (activePtyIds.has(s.sessionId)) {
            await window.api.stopSession(s.sessionId);
          }
          await window.api.archiveSession(s.sessionId, 1);
          forgetTerminalHistory(s.sessionId);
          s.archived = 1;
        }
        pollActiveSessions();
        loadProjects();
      };
    }
    header.onclick = (e) => {
      if (e.target.closest('.project-new-btn') || e.target.closest('.project-archive-btn') || e.target.closest('.project-settings-btn') || e.target.closest('.project-schedule-btn') || e.target.closest('.project-task-btn')) return;
      header.classList.toggle('collapsed');
    };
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
    const wtTaskBtn = wtHeader.querySelector('.worktree-task-btn');
    if (wtTaskBtn) {
      wtTaskBtn.onclick = (e) => { e.stopPropagation(); showTaskPopover(wtProject, wtTaskBtn); };
    }
    const wtHideBtn = wtHeader.querySelector('.worktree-hide-btn');
    if (wtHideBtn) {
      wtHideBtn.onclick = async (e) => {
        e.stopPropagation();
        const name = wtProject.projectPath.split('/').pop();
        if (!confirm(`Hide worktree "${name}"?\n\nSession files are not deleted.`)) return;
        await window.api.removeProject(wtProject.projectPath);
        loadProjects();
      };
    }
    wtHeader.onclick = (e) => {
      if (e.target.closest('.worktree-new-btn') || e.target.closest('.worktree-hide-btn') || e.target.closest('.project-task-btn')) return;
      wtHeader.classList.toggle('collapsed');
    };
  });

  bindSessionListEvents(sidebarContent);
}

// Per-row handlers for every session list: slug groups, "+N older" toggles and
// the session items themselves. Shared by the Sessions tab (sidebarContent)
// and the Projects tab (projectsContent).
function bindSessionListEvents(container) {
  container.querySelectorAll('.slug-group-header').forEach(header => {
    const archiveBtn = header.querySelector('.slug-group-archive-btn');
    if (archiveBtn) {
      archiveBtn.onclick = async (e) => {
        e.stopPropagation();
        const group = header.parentElement;
        const sessionItems = group.querySelectorAll('.session-item');
        for (const item of sessionItems) {
          const sid = item.dataset.sessionId;
          const session = sessionMap.get(sid);
          if (!session || session.archived) continue;
          if (activePtyIds.has(sid)) await window.api.stopSession(sid);
          await window.api.archiveSession(sid, 1);
          forgetTerminalHistory(sid);
          session.archived = 1;
        }
        pollActiveSessions();
        loadProjects();
      };
    }
    header.onclick = (e) => {
      if (e.target.closest('.slug-group-archive-btn')) return;
      header.parentElement.classList.toggle('collapsed');
      saveExpandedSlugs();
    };
  });

  container.querySelectorAll('.slug-group-more').forEach(moreBtn => {
    moreBtn.onclick = () => {
      const group = moreBtn.closest('.slug-group');
      if (group) {
        group.classList.remove('collapsed');
        saveExpandedSlugs();
      }
    };
  });

  container.querySelectorAll('.sessions-more-toggle').forEach(moreBtn => {
    const olderList = moreBtn.nextElementSibling;
    if (!olderList || !olderList.classList.contains('sessions-older')) return;
    const count = olderList.querySelectorAll('.session-item:not(.archived-item)').length;
    const moreLabel = moreBtn.querySelector('.sessions-more-label');
    moreBtn.onclick = (e) => {
      if (e.target.closest('.sessions-older-archive-btn')) return;
      const showing = olderList.style.display !== 'none';
      olderList.style.display = showing ? 'none' : '';
      moreBtn.classList.toggle('expanded', !showing);
      if (moreLabel) moreLabel.textContent = showing ? `+ ${count} older` : '- hide older';
    };

    const archiveOlderBtn = moreBtn.querySelector('.sessions-older-archive-btn');
    if (archiveOlderBtn) {
      archiveOlderBtn.onclick = async (e) => {
        e.stopPropagation();
        const sessions = [...olderList.querySelectorAll('.session-item')]
          .map(item => sessionMap.get(item.dataset.sessionId))
          .filter(session => session && !session.archived);
        if (sessions.length === 0) return;
        if (!confirm(`Archive all ${sessions.length} older session${sessions.length > 1 ? 's' : ''}?`)) return;
        for (const session of sessions) {
          if (activePtyIds.has(session.sessionId)) {
            await window.api.stopSession(session.sessionId);
          }
          await window.api.archiveSession(session.sessionId, 1);
          forgetTerminalHistory(session.sessionId);
          session.archived = 1;
        }
        pollActiveSessions();
        loadProjects();
      };
    }
  });

  container.querySelectorAll('.session-item').forEach(item => {
    const sessionId = item.dataset.sessionId;
    const session = sessionMap.get(sessionId);
    if (!session) return;

    item.onclick = () => openSession(session);

    const pin = item.querySelector('.session-pin');
    if (pin) {
      pin.onclick = async (e) => {
        e.stopPropagation();
        const { starred } = await window.api.toggleStar(session.sessionId);
        session.starred = starred;
        refreshSidebar({ resort: true });
      };
    }

    const summaryEl = item.querySelector('.session-summary');
    if (summaryEl) {
      summaryEl.ondblclick = (e) => { e.stopPropagation(); startRename(summaryEl, session); };
    }

    const stopBtn = item.querySelector('.session-stop-btn');
    if (stopBtn) {
      stopBtn.onclick = (e) => {
        e.stopPropagation();
        // Nothing to stop on a session that never started: the same control
        // clears the row instead, which is otherwise unremovable.
        if (isDismissibleSession(session.sessionId)) dismissSession(session.sessionId);
        else confirmAndStopSession(session.sessionId);
      };
    }

    const unreadBtn = item.querySelector('.session-unread-btn');
    if (unreadBtn) {
      unreadBtn.onclick = (e) => {
        e.stopPropagation();
        if (responseReadySessions.has(session.sessionId)) {
          clearUnread(session.sessionId);
        } else {
          markUnread(session.sessionId);
        }
        refreshSidebar();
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

    const moreBtn = item.querySelector('.session-more-btn');
    if (moreBtn) {
      moreBtn.onclick = (e) => {
        e.stopPropagation();
        const menuItems = [
          { label: 'Rename session', onClick: () => startRename(item.querySelector('.session-summary'), session) },
          { label: 'Copy session ID', onClick: () => window.api.writeClipboard(session.sessionId) },
        ];
        if (session.type !== 'terminal') {
          menuItems.push(
            { label: 'View messages', onClick: () => showJsonlViewer(session) },
            { label: 'Move to project…', onClick: () => showMovePopover(session, moreBtn) },
          );
          if (!isSessionRunning(session.sessionId)) {
            menuItems.unshift({ label: 'Resume with config…', onClick: () => showResumeSessionDialog(session) });
          }
        }
        if (isDismissibleSession(session.sessionId)) {
          menuItems.push({ label: 'Dismiss session', onClick: () => dismissSession(session.sessionId) });
        }
        showContextMenu(menuItems, { anchor: moreBtn });
      };
    }

    const archiveBtn = item.querySelector('.session-archive-btn');
    if (archiveBtn) {
      archiveBtn.onclick = async (e) => {
        e.stopPropagation();
        const newVal = session.archived ? 0 : 1;
        if (newVal && activePtyIds.has(session.sessionId)) {
          await window.api.stopSession(session.sessionId);
          pollActiveSessions();
        }
        await window.api.archiveSession(session.sessionId, newVal);
        if (newVal) forgetTerminalHistory(session.sessionId);
        session.archived = newVal;
        loadProjects();
      };
    }
  });

  // Auto-expand slug group if it contains the active session
  if (activeSessionId) {
    const activeItem = container.querySelector(`[data-session-id="${activeSessionId}"]`);
    const collapsedGroup = activeItem?.closest('.slug-group.collapsed');
    if (collapsedGroup) {
      collapsedGroup.classList.remove('collapsed');
      saveExpandedSlugs();
    }
  }
}

function buildSessionItem(session) {
  const item = document.createElement('div');
  item.className = 'session-item';
  item.id = 'si-' + session.sessionId;
  if (session.type === 'terminal') item.classList.add('is-terminal');
  if (session.runtime && session.runtime !== 'claude') item.classList.add('is-' + session.runtime);
  if (session.archived) item.classList.add('archived-item');
  if (activePtyIds.has(session.sessionId)) item.classList.add('has-running-pty');
  if (attentionSessions.has(session.sessionId)) item.classList.add('needs-attention');
  if (responseReadySessions.has(session.sessionId)) item.classList.add('response-ready');
  if (sessionBusyState.get(session.sessionId)) item.classList.add('cli-busy');
  item.dataset.sessionId = session.sessionId;

  const modified = new Date(session.modified);
  const timeStr = formatDate(modified);
  const displayName = cleanDisplayName(session.name || session.aiTitle || session.summary);

  const row = document.createElement('div');
  row.className = 'session-row';

  // Title and star share the top line; status and actions sit below.
  const pin = document.createElement('button');
  pin.className = 'session-pin' + (session.starred ? ' pinned' : '');
  pin.type = 'button';
  pin.title = session.starred ? 'Unstar session' : 'Star session';
  pin.setAttribute('aria-label', pin.title);
  pin.setAttribute('aria-pressed', String(!!session.starred));
  pin.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="${session.starred ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m12 3 2.78 5.63L21 9.54l-4.5 4.39 1.06 6.2L12 17.2l-5.56 2.93 1.06-6.2L3 9.54l6.22-.91L12 3z"/></svg>`;

  // Keep the status dot separate so running, busy and unread updates still apply.
  const mark = document.createElement('span');
  mark.className = 'session-mark';

  const markIcon = document.createElement('span');
  markIcon.className = 'session-mark-icon';
  if (session.type === 'terminal') {
    markIcon.innerHTML = ICONS.terminal(14);
    mark.title = 'Terminal session';
  } else if (session.runtime === 'codex') {
    markIcon.innerHTML = ICONS.codex(14);
    mark.title = 'Codex session';
  } else {
    markIcon.innerHTML = ICONS.claude(14);
    mark.title = 'Claude session';
  }

  const dot = document.createElement('span');
  dot.className = 'session-status-dot' + (activePtyIds.has(session.sessionId) ? ' running' : '');
  mark.append(markIcon, dot);

  const header = document.createElement('div');
  header.className = 'session-header';
  const summaryEl = document.createElement('div');
  summaryEl.className = 'session-summary';
  summaryEl.textContent = displayName;
  header.append(summaryEl, pin);

  const footer = document.createElement('div');
  footer.className = 'session-footer';
  const metaEl = document.createElement('div');
  metaEl.className = 'session-meta';
  // The 30-second ticker updates this span, including the message count.
  const timeEl = document.createElement('span');
  timeEl.className = 'session-time';
  timeEl.title = session.sessionId;
  timeEl.textContent = timeStr + (session.messageCount ? ' \u00b7 ' + session.messageCount + ' msgs' : '');
  metaEl.append(mark, timeEl);
  // Started by a scheduled task: a clock, with which one and when in its tooltip.
  if (session.scheduleId && typeof scheduleChipHtml === 'function') {
    const chip = document.createElement('span');
    chip.className = 'session-schedule-chip';
    chip.innerHTML = scheduleChipHtml(session, { compact: true });
    metaEl.appendChild(chip);
  }

  // Action buttons container
  const actions = document.createElement('div');
  actions.className = 'session-actions';

  const stopBtn = document.createElement('button');
  const dismissible = typeof isDismissibleSession === 'function' && isDismissibleSession(session.sessionId);
  stopBtn.className = 'session-stop-btn' + (dismissible ? ' session-dismiss-btn' : '');
  stopBtn.title = dismissible ? 'Dismiss session' : 'Stop session';
  stopBtn.innerHTML = dismissible
    ? '<svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M3 3l6 6M9 3l-6 6"/></svg>'
    : '<svg width="12" height="12" viewBox="0 0 12 12" fill="currentColor"><rect x="2" y="2" width="8" height="8" rx="1"/></svg>';

  const archiveBtn = document.createElement('button');
  archiveBtn.className = 'session-archive-btn';
  archiveBtn.title = session.archived ? 'Unarchive' : 'Archive';
  archiveBtn.innerHTML = ICONS.archive(16);

  const forkBtn = document.createElement('button');
  forkBtn.className = 'session-fork-btn';
  forkBtn.title = 'Fork session';
  forkBtn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 3h5v5"/><path d="M8 3h-5v5"/><path d="M21 3l-7.536 7.536a5 5 0 0 0-1.464 3.534v6.93"/><path d="M3 3l7.536 7.536a5 5 0 0 1 1.464 3.534v.93"/></svg>';

  const isUnread = responseReadySessions.has(session.sessionId);
  const unreadBtn = document.createElement('button');
  unreadBtn.className = 'session-unread-btn';
  unreadBtn.title = isUnread ? 'Mark as read' : 'Mark as unread';
  unreadBtn.innerHTML = isUnread ? ICONS.markRead(14) : ICONS.markUnread(14);

  const moreBtn = document.createElement('button');
  moreBtn.className = 'session-more-btn';
  moreBtn.title = 'More session actions';
  moreBtn.setAttribute('aria-haspopup', 'menu');
  moreBtn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><circle cx="5" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="19" cy="12" r="2"/></svg>';

  if (session.type !== 'terminal') {
    actions.append(archiveBtn, forkBtn);
  }
  actions.append(unreadBtn, stopBtn, moreBtn);
  for (const button of actions.children) {
    button.type = 'button';
    button.setAttribute('aria-label', button.title);
  }

  footer.append(metaEl, actions);
  row.append(header, footer);
  item.appendChild(row);

  return item;
}

function startRename(summaryEl, session) {
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'session-rename-input';
  input.value = session.name || session.aiTitle || session.summary;

  summaryEl.replaceWith(input);
  input.focus();
  input.select();

  const save = async () => {
    const newName = input.value.trim();
    const fallback = session.aiTitle || session.summary;
    const nameToSave = (newName && newName !== fallback) ? newName : null;
    await window.api.renameSession(session.sessionId, nameToSave);
    session.name = nameToSave;

    const newSummary = document.createElement('div');
    newSummary.className = 'session-summary';
    newSummary.textContent = nameToSave || fallback;
    newSummary.addEventListener('dblclick', (e) => {
      e.stopPropagation();
      startRename(newSummary, session);
    });
    input.replaceWith(newSummary);
  };

  input.addEventListener('blur', save);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') input.blur();
    if (e.key === 'Escape') {
      input.removeEventListener('blur', save);
      const restored = document.createElement('div');
      restored.className = 'session-summary';
      restored.textContent = session.name || session.aiTitle || session.summary;
      restored.addEventListener('dblclick', (ev) => {
        ev.stopPropagation();
        startRename(restored, session);
      });
      input.replaceWith(restored);
    }
  });
}
