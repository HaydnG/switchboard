const { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage, Notification, screen, session, shell, Tray } = require('electron');
const { Worker } = require('worker_threads');
const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');
const { pathToFileURL } = require('url');
const pty = require('node-pty');
const log = require('electron-log');
const attentionSource = require('./public/attention-source');
const { getCliBusySignalFromTitle } = require('./public/session-status');
// getFolderIndexMtimeMs moved to session-cache.js
const { startMcpServer, shutdownMcpServer, shutdownAll: shutdownAllMcp, resolvePendingDiff, rekeyMcpServer, cleanStaleLockFiles } = require('./mcp-bridge');
const { fetchAndTransformUsage } = require('./claude-auth');
const { withMainProcessUsageCache } = require('./usage-cache');
const { shouldUseSingleInstanceLock } = require('./main-lifecycle');
const { buildDiagnosticsReport } = require('./diagnostics-report');
const {
  authorizeMarkdownPath,
  authorizePlanPath,
  authorizeProjectPath,
  buildSafeCommandPrefix,
  isTrustedIpcSender,
  logRejectedOperation,
} = require('./security-hardening');
const {
  ATTENTION_HOOK_MARK,
  buildAttentionHookUrl,
  createAttentionHookToken,
  isAuthorizedAttentionHookRequest,
} = require('./attention-hook-auth');
log.transports.file.level = app.isPackaged ? 'info' : 'debug';
log.transports.console.level = app.isPackaged ? 'info' : 'debug';

// The reloader watches the whole repo. Screenshots, packaged builds, docs, scripts
// and tests aren't loaded by the app, and reloading on them resets every open
// terminal (e.g. while `npm run screenshots` writes into build/).
try {
  require('electron-reloader')(module, {
    watchRenderer: true,
    ignore: ['build', 'dist', 'docs', 'scripts', 'test'],
  });
} catch {};

// Clean env for child processes — strip Electron internals that cause nested
// Electron apps (or node-pty inside them) to malfunction.
const cleanPtyEnv = Object.fromEntries(
  Object.entries(process.env).filter(([k]) =>
    !k.startsWith('ELECTRON_') &&
    !k.startsWith('GOOGLE_API_KEY') &&
    k !== 'NODE_OPTIONS' &&
    k !== 'ORIGINAL_XDG_CURRENT_DESKTOP' &&
    k !== 'WT_SESSION'
  )
);

// Shell profiles → shell-profiles.js
const { discoverShellProfiles, getShellProfiles, resolveShell, isWindows, isWslShell, windowsToWslPath, shellArgs, quoteArgvForShell } = require('./shell-profiles');
const { startScheduler } = require('./schedule-runner');
const { encodeProjectPath } = require('./encode-project-path');
const {
  getRuntime,
  getAgentRuntimes,
  getRuntimeUiCatalog,
  resolveRuntimeId,
} = require('./agent-runtimes');
const { ensureProjectSessionFolder } = require('./seed-project-session');
const { readJsonlFile } = require('./jsonl-read');
const { childFileName } = require('./child-session-refresh');
const { countTranscriptFileTokens } = require('./transcript-tokens');



// --- Auto-updater (only in packaged builds) ---
let autoUpdater = null;
// Path to the downloaded update archive, captured from the `update-downloaded`
// event. On macOS we install it manually (see installUpdateMac) because the
// fork ships unsigned builds and Squirrel.Mac refuses to apply unsigned updates.
let pendingUpdateFilePath = null;
if (app.isPackaged || process.env.FORCE_UPDATER) {
  autoUpdater = require('electron-updater').autoUpdater;
  autoUpdater.logger = log;
  autoUpdater.autoDownload = true;
  // On macOS, never let electron-updater hand the download off to Squirrel.Mac:
  // it requires a Developer ID signature we don't have, which makes the install
  // fail. We do a manual bundle swap instead (see the updater-install handler).
  autoUpdater.autoInstallOnAppQuit = process.platform !== 'darwin';
  if (!app.isPackaged) autoUpdater.forceDevUpdateConfig = true;

  function sendUpdaterEvent(type, data) {
    log.info(`[updater] ${type}`, data || '');
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('updater-event', type, data);
    }
  }
  autoUpdater.on('checking-for-update', () => sendUpdaterEvent('checking'));
  autoUpdater.on('update-available', (info) => sendUpdaterEvent('update-available', info));
  autoUpdater.on('update-not-available', (info) => sendUpdaterEvent('update-not-available', info));
  autoUpdater.on('download-progress', (progress) => sendUpdaterEvent('download-progress', progress));
  autoUpdater.on('update-downloaded', (info) => {
    pendingUpdateFilePath = info?.downloadedFile || null;
    sendUpdaterEvent('update-downloaded', info);
  });
  autoUpdater.on('error', (err) => {
    log.error('[updater] Error:', err?.message || String(err));
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('updater-event', 'error', { message: err?.message || String(err) });
    }
  });
}
const {
  getMeta, getAllMeta, toggleStar, setName, copySessionMeta, setArchived,
  isCachePopulated, getAllCached, getCachedByFolder, getCachedFolder, getCachedSession, upsertCachedSessions,
  deleteCachedSession, deleteCachedFolder,
  getFolderMeta, getAllFolderMeta, setFolderMeta,
  upsertSearchEntries, updateSearchTitle, deleteSearchSession, deleteSearchFolder, deleteSearchType,
  searchByType, isSearchIndexPopulated, searchFtsRecreated,
  getSetting, setSetting, deleteSetting,
  listSavedViews, saveSavedView, deleteSavedView,
  getSessionNote, setSessionNote, deleteSessionNote,
  getSessionTags, setSessionTags, getAllSessionTags,
  listScheduleRuns,
  getAllChildren, replaceSessionChildren,
  closeDb,
} = require('./db');

const PROJECTS_DIR = getRuntime('claude').sessionsDir;
const PLANS_DIR = path.join(os.homedir(), '.claude', 'plans');
const CLAUDE_DIR = path.join(os.homedir(), '.claude');
const STATS_CACHE_PATH = path.join(CLAUDE_DIR, 'stats-cache.json');
const MAIN_DOCUMENT_URL = pathToFileURL(path.join(__dirname, 'public', 'index.html')).href;
const MAX_BUFFER_SIZE = 256 * 1024;

function getMemoryAuthorization(filePath) {
  return authorizeMarkdownPath(filePath, [CLAUDE_DIR, ...getAuthorizedProjectRoots()]);
}

// Active PTY sessions
const activeSessions = new Map();
let mainWindow = null;

function getAuthorizedProjectRoots() {
  const roots = new Set();
  for (const [, activeSession] of activeSessions) {
    if (activeSession.projectPath) roots.add(activeSession.projectPath);
  }
  try {
    for (const cached of getAllCached()) {
      if (cached.projectPath) roots.add(cached.projectPath);
    }
    for (const folderMeta of getAllFolderMeta().values()) {
      if (folderMeta.projectPath) roots.add(folderMeta.projectPath);
    }
  } catch (err) {
    log.warn('[security] failed to load authorized project roots', err?.message || String(err));
  }
  return roots;
}

function isTrustedMainFrame(event, operation) {
  if (isTrustedIpcSender(event, mainWindow, MAIN_DOCUMENT_URL)) return true;
  logRejectedOperation(log, {
    source: 'ipc',
    operation,
    target: event?.senderFrame?.url,
    reason: 'untrusted sender frame',
  });
  return false;
}

function authorizeFilePanelPath(event, operation, filePath) {
  if (!isTrustedMainFrame(event, operation)) {
    return { ok: false, error: 'operation rejected' };
  }
  const authorization = authorizeProjectPath(filePath, getAuthorizedProjectRoots());
  if (!authorization.ok) {
    logRejectedOperation(log, {
      source: 'ipc',
      operation,
      target: filePath,
      reason: authorization.reason,
    });
  }
  return authorization;
}

// Coalesce bursty PTY output before crossing Electron's main→renderer IPC
// boundary. Terminal ordering is preserved per session, while the renderer's
// existing RAF batching continues to handle xterm writes.
function flushTerminalData(session) {
  session._terminalDataFlushScheduled = false;
  const chunksBySessionId = session._terminalDataChunksBySessionId;
  session._terminalDataChunksBySessionId = new Map();
  if (!chunksBySessionId || chunksBySessionId.size === 0 || !mainWindow || mainWindow.isDestroyed()) return;
  for (const [sessionId, chunks] of chunksBySessionId) {
    mainWindow.webContents.send('terminal-data', sessionId, chunks.join(''));
  }
}

function queueTerminalData(session, sessionId, data) {
  if (!session._terminalDataChunksBySessionId) session._terminalDataChunksBySessionId = new Map();
  const chunks = session._terminalDataChunksBySessionId.get(sessionId) || [];
  chunks.push(data);
  session._terminalDataChunksBySessionId.set(sessionId, chunks);
  if (session._terminalDataFlushScheduled) return;
  session._terminalDataFlushScheduled = true;
  setImmediate(() => flushTerminalData(session));
}

function createWindow() {
  // Restore saved window bounds
  const savedBounds = getSetting('global')?.windowBounds;
  let bounds = { width: 1400, height: 900 };

  let restorePosition = null;
  if (savedBounds && savedBounds.width && savedBounds.height) {
    bounds.width = savedBounds.width;
    bounds.height = savedBounds.height;

    // Only restore position if it's on a visible display
    if (savedBounds.x != null && savedBounds.y != null) {
      const displays = screen.getAllDisplays();
      const onScreen = displays.some(d => {
        const b = d.bounds;
        return savedBounds.x >= b.x - 100 && savedBounds.x < b.x + b.width &&
               savedBounds.y >= b.y - 100 && savedBounds.y < b.y + b.height;
      });
      if (onScreen) {
        restorePosition = { x: savedBounds.x, y: savedBounds.y };
      }
    }
  }

  mainWindow = new BrowserWindow({
    ...bounds,
    minWidth: 800,
    minHeight: 500,
    title: 'Switchboard',
    icon: path.join(__dirname, 'build', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
      // Keep the sandbox explicit until a packaged Electron smoke test covers
      // preload's native webUtils.getPathForFile drag/drop bridge. node:test
      // cannot prove that native File conversion across supported platforms.
      sandbox: false,
    },
  });
  const smokeErrors = [];
  if (process.env.SWITCHBOARD_SMOKE_TEST === '1') {
    mainWindow.webContents.on('console-message', (_event, details) => {
      if (details.level === 'error' || details.level === 3) {
        smokeErrors.push(String(details.message || '').slice(0, 500));
      }
    });
  }

  // Set position after creation to prevent macOS from clamping size
  if (restorePosition) {
    mainWindow.setBounds({ ...restorePosition, width: bounds.width, height: bounds.height });
  }

  mainWindow.loadFile(path.join(__dirname, 'public', 'index.html'));

  // Open external links in the system browser instead of a child BrowserWindow
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url).catch(() => {});
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (url !== mainWindow.webContents.getURL()) {
      event.preventDefault();
      if (/^https?:\/\//i.test(url)) shell.openExternal(url).catch(() => {});
    }
  });
  // Override window.open so xterm WebLinksAddon's default handler (which does
  // window.open() then sets location.href) routes through our IPC instead of
  // creating a child BrowserWindow.
  mainWindow.webContents.on('did-finish-load', () => {
    mainWindow.webContents.executeJavaScript(`
      window.open = function(url) {
        if (url && /^https?:\\/\\//i.test(url)) { window.api.openExternal(url); return null; }
        const proxy = {};
        Object.defineProperty(proxy, 'location', { get() {
          const loc = {};
          Object.defineProperty(loc, 'href', {
            set(u) { if (/^https?:\\/\\//i.test(u)) window.api.openExternal(u); }
          });
          return loc;
        }});
        return proxy;
      };
      void 0;
    `);
    if (process.env.SWITCHBOARD_SMOKE_TEST === '1') {
      setTimeout(async () => {
        try {
          const state = await mainWindow.webContents.executeJavaScript(`({
            api: !!window.api,
            app: !!document.getElementById('app-container'),
            react: !!document.getElementById('react-root'),
            sidebar: !!document.getElementById('sidebar'),
            status: !!document.getElementById('status-bar'),
            shellInactive: !document.body.classList.contains('sb-shell-active'),
            shellSlotsAbsent: !document.getElementById('react-shell-sidebar')
              && !document.getElementById('react-shell-topbar')
              && !document.getElementById('react-shell-inspector'),
            legacySidebarVisible: getComputedStyle(document.getElementById('sidebar')).display !== 'none',
            legacyIconTabs: document.querySelectorAll('#sidebar-tabs .sidebar-tab').length === 5,
            legacySessionList: !!document.getElementById('sidebar-content')
          })`);
          const ready = Object.values(state).every(Boolean) && smokeErrors.length === 0;
          if (ready) {
            if (process.env.SWITCHBOARD_SMOKE_VIEW === 'grid') {
              await mainWindow.webContents.executeJavaScript(
                "document.getElementById('grid-toggle-btn')?.click(); void 0",
              );
              await new Promise(resolve => setTimeout(resolve, 150));
            } else if (process.env.SWITCHBOARD_SMOKE_VIEW === 'groups') {
              const legacySidebarReady = await mainWindow.webContents.executeJavaScript(`(() => {
                const sidebar = document.getElementById('sidebar');
                return !!sidebar
                  && getComputedStyle(sidebar).display !== 'none'
                  && document.querySelectorAll('#sidebar-tabs .sidebar-tab').length === 5
                  && !!document.getElementById('sidebar-content');
              })()`);
              if (!legacySidebarReady) {
                throw new Error('Legacy sidebar did not render expected navigation and session list');
              }
            } else if (process.env.SWITCHBOARD_SMOKE_VIEW === 'kb') {
              await mainWindow.webContents.executeJavaScript(
                "document.querySelector('.sidebar-tab[data-tab=\"kb\"]')?.click(); void 0",
              );
              await new Promise(resolve => setTimeout(resolve, 1500));
              const kbReady = await mainWindow.webContents.executeJavaScript(`(() => {
                const viewer = document.getElementById('kb-viewer');
                return !!viewer
                  && getComputedStyle(viewer).display !== 'none'
                  && !!viewer.querySelector('.kb-view')
                  && !!document.querySelector('#kb-content .kb-sidebar');
              })()`);
              if (!kbReady) throw new Error('Knowledge tab did not render its viewer and sidebar');
            }
            if (smokeErrors.length > 0) {
              throw new Error(`Renderer errors: ${smokeErrors.join(' | ')}`);
            }
            if (process.env.SWITCHBOARD_SMOKE_SCREENSHOT) {
              const image = await mainWindow.webContents.capturePage();
              fs.writeFileSync(process.env.SWITCHBOARD_SMOKE_SCREENSHOT, image.toPNG());
            }
            console.log('[smoke] renderer-ready');
            app.quit();
          } else {
            console.error('[smoke] renderer-failed', JSON.stringify({ state, smokeErrors }));
            app.exit(1);
          }
        } catch (error) {
          console.error('[smoke] renderer-failed', error.message);
          app.exit(1);
        }
      }, 750);
    }
  });

  // Prevent Cmd+R / Ctrl+Shift+R from reloading the page (Chromium built-in).
  // Ctrl+R alone on macOS is NOT a reload shortcut and must pass through to xterm
  // for reverse-i-search.
  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const key = input.key.toLowerCase();
    if (key === 'r' && input.meta) event.preventDefault();
    if (key === 'r' && input.control && input.shift) event.preventDefault();
  });

  // Save window bounds on move/resize (debounced)
  let boundsTimer = null;
  const saveBounds = () => {
    if (boundsTimer) clearTimeout(boundsTimer);
    boundsTimer = setTimeout(() => {
      if (!mainWindow || mainWindow.isDestroyed() || mainWindow.isMinimized()) return;
      const b = mainWindow.getBounds();
      const global = getSetting('global') || {};
      global.windowBounds = { x: b.x, y: b.y, width: b.width, height: b.height };
      setSetting('global', global);
    }, 500);
  };
  mainWindow.on('resize', saveBounds);
  mainWindow.on('move', saveBounds);

  // Also save immediately before close (debounce may not have flushed)
  mainWindow.on('close', () => {
    if (boundsTimer) clearTimeout(boundsTimer);
    if (!mainWindow.isMinimized()) {
      const b = mainWindow.getBounds();
      const global = getSetting('global') || {};
      global.windowBounds = { x: b.x, y: b.y, width: b.width, height: b.height };
      setSetting('global', global);
    }
  });

  mainWindow.on('closed', () => {
    // On macOS the app stays alive in the dock after the last window closes.
    // Kill all running PTY processes so orphaned `claude` processes don't
    // accumulate in the background with no way for the user to interact.
    for (const [id, session] of activeSessions) {
      if (!session.exited) {
        try { session.pty.kill(); } catch {}
      }
      activeSessions.delete(id);
    }
    mainWindow = null;
  });
}

function buildMenu() {
  const template = [
    {
      label: app.name,
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' },
      ],
    },
    {
      label: 'View',
      submenu: [
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// --- Native notifications, dock/taskbar badge, and tray (Spec 01) ---
// All emission is driven by the renderer, which funnels attention/ready
// transitions through the pure notification-policy.js decision module.
let tray = null;
let traySummary = 'Switchboard';

function focusMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function updateTrayTooltip() {
  if (tray && !tray.isDestroyed()) tray.setToolTip(traySummary);
}

ipcMain.on('notify', (_event, payload) => {
  if (!Notification.isSupported()) return;
  const { title, body, sessionId } = payload || {};
  try {
    const notification = new Notification({ title: title || 'Switchboard', body: body || '' });
    notification.on('click', () => {
      focusMainWindow();
      if (sessionId && mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('focus-session', sessionId);
      }
    });
    notification.show();
  } catch (err) {
    log.error('[notify] failed to show notification:', err?.message || String(err));
  }
});

ipcMain.on('set-badge', (_event, count) => {
  const n = Number(count) || 0;
  try {
    if (process.platform === 'darwin') {
      // macOS dock badge is the primary target.
      if (app.dock) app.dock.setBadge(n ? String(n) : '');
    } else if (typeof app.setBadgeCount === 'function') {
      // Linux (Unity launchers) honour this; it is a no-op on platforms that
      // don't support a numeric badge (e.g. Windows).
      app.setBadgeCount(n);
    }
  } catch (err) {
    log.error('[set-badge] failed:', err?.message || String(err));
  }
});

ipcMain.on('set-tray-summary', (_event, text) => {
  traySummary = typeof text === 'string' && text ? text : 'Switchboard';
  updateTrayTooltip();
});

function createTray() {
  if (tray) return;
  let trayImage;
  try {
    trayImage = nativeImage.createFromPath(path.join(__dirname, 'build', 'icon.png'));
    if (!trayImage.isEmpty()) trayImage = trayImage.resize({ width: 18, height: 18 });
  } catch {
    trayImage = nativeImage.createEmpty();
  }
  try {
    tray = new Tray(trayImage);
  } catch (err) {
    log.error('[tray] failed to create tray:', err?.message || String(err));
    return;
  }
  const contextMenu = Menu.buildFromTemplate([
    { label: 'Open Switchboard', click: () => focusMainWindow() },
    {
      // Spec 02 owns the real "next attention" handler; until then this just
      // brings the window forward.
      label: 'Focus next attention',
      click: () => {
        focusMainWindow();
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('focus-next-attention');
        }
      },
    },
    { type: 'separator' },
    { label: 'Quit', click: () => app.quit() },
  ]);
  tray.setToolTip(traySummary);
  tray.setContextMenu(contextMenu);
  tray.on('click', () => focusMainWindow());
}

// --- Session cache helpers ---

const { deriveProjectPath } = require('./derive-project-path');

// Session cache → session-cache.js
const sessionCache = require('./session-cache');
sessionCache.init({
  activeSessions,
  getMainWindow: () => mainWindow,
  log,
  db: {
    deleteCachedFolder, getCachedByFolder, upsertCachedSessions, deleteCachedSession,
    deleteSearchFolder, deleteSearchSession, upsertSearchEntries,
    setFolderMeta, getAllFolderMeta, getAllMeta, getAllCached, getSetting, getMeta, setName,
    getAllChildren, replaceSessionChildren,
    getAllSessionTags,
  },
});
const { readSessionFileForRuntime, readFolderFromFilesystem, applyFolderRefreshResult, refreshFolder, refreshFolderForRuntime, reconcileCacheFromFilesystem,
        buildProjectsFromCache, notifyRendererProjectsChanged, sendStatus, populateCacheViaWorker } = sessionCache;


// --- IPC: browse-folder ---
ipcMain.handle('browse-folder', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openDirectory', 'createDirectory'],
    title: 'Select Project Folder',
  });
  if (result.canceled || !result.filePaths.length) return null;
  return result.filePaths[0];
});

// --- IPC: add-project ---
ipcMain.handle('add-project', (_event, projectPath, runtimeId) => {
  try {
    // Validate the path exists and is a directory
    const stat = fs.statSync(projectPath);
    if (!stat.isDirectory()) return { error: 'Path is not a directory' };

    // Unhide if previously hidden
    const global = getSetting('global') || {};
    if (global.hiddenProjects && global.hiddenProjects.includes(projectPath)) {
      global.hiddenProjects = global.hiddenProjects.filter(p => p !== projectPath);
      setSetting('global', global);
    }

    const seeded = ensureProjectSessionFolder(projectPath, runtimeId, { seed: false });
    const runtime = getRuntime(seeded.runtimeId);
    // First-time Pi/omp users may not have a sessions dir yet, so the boot-time
    // watcher never started. Start it now that the folder exists.
    startRuntimeWatcher(runtime);
    setFolderMeta(seeded.folder, projectPath, Date.now());
    notifyRendererProjectsChanged();

    return { ok: true, folder: seeded.folder, projectPath, runtime: seeded.runtimeId };
  } catch (err) {
    return { error: err.message };
  }
});

// --- IPC: remove-project ---
ipcMain.handle('remove-project', (_event, projectPath) => {
  try {
    // Add to hidden projects list
    const global = getSetting('global') || {};
    const hidden = global.hiddenProjects || [];
    if (!hidden.includes(projectPath)) hidden.push(projectPath);
    global.hiddenProjects = hidden;
    setSetting('global', global);

    // Clean up DB cache and search index for this folder
    const folder = encodeProjectPath(projectPath);
    deleteCachedFolder(folder);
    deleteSearchFolder(folder);
    deleteSetting('project:' + projectPath);

    notifyRendererProjectsChanged();
    return { ok: true };
  } catch (err) {
    return { error: err.message };
  }
});

// --- IPC: remap-project ---
ipcMain.handle('remap-project', (event, oldPath, newPath) => {
  if (!isTrustedMainFrame(event, 'remap-project')) {
    return { error: 'operation rejected' };
  }
  try {
    const stat = fs.statSync(newPath);
    if (!stat.isDirectory()) return { error: 'Path is not a directory' };

    // Find the folder key for the old project path (must match Claude CLI encoding)
    const folder = encodeProjectPath(oldPath);
    const folderPath = path.join(PROJECTS_DIR, folder);
    if (!fs.existsSync(folderPath)) return { error: 'No session data found for this project' };

    // Rewrite cwd in all session JSONL files so CLI --resume also works
    const jsonlFiles = fs.readdirSync(folderPath).filter(f => f.endsWith('.jsonl'));
    for (const file of jsonlFiles) {
      const filePath = path.join(folderPath, file);
      const content = fs.readFileSync(filePath, 'utf8');
      const updated = content.split('\n').map(line => {
        if (!line) return line;
        try {
          const parsed = JSON.parse(line);
          if (parsed.cwd === oldPath) {
            parsed.cwd = newPath;
            return JSON.stringify(parsed);
          }
        } catch {}
        return line;
      }).join('\n');
      const tmp = filePath + '.tmp';
      fs.writeFileSync(tmp, updated);
      fs.renameSync(tmp, filePath);
    }

    // Refresh the folder cache so the new path takes effect
    refreshFolder(folder);
    notifyRendererProjectsChanged();
    return { ok: true };
  } catch (err) {
    return { error: err.message };
  }
});

// --- IPC: get-projects ---
// The renderer requests both archived and non-archived views together. Reuse a
// short reconciliation window so those paired reads do not stat every runtime
// folder twice while still detecting external changes promptly.
const PROJECT_RECONCILE_DEDUP_MS = 500;
let lastProjectReconcileAt = 0;

function reconcileProjectsIfStale() {
  const now = Date.now();
  if (now - lastProjectReconcileAt < PROJECT_RECONCILE_DEDUP_MS) return;
  lastProjectReconcileAt = now;
  reconcileCacheFromFilesystem();
}

ipcMain.handle('open-external', (_event, url) => {
  log.info('[open-external IPC]', url);
  if (/^https?:\/\//i.test(url)) return shell.openExternal(url);
});

// --- IPC: clipboard write ---
// The renderer's navigator.clipboard.writeText is gated on focus/user-activation and
// is flaky-to-dead on Linux/Wayland (Ozone). The main-process clipboard has no such
// strings attached, so all terminal copies go through here.
ipcMain.handle('clipboard-write-text', (_event, text) => {
  if (typeof text === 'string') clipboard.writeText(text);
});

// --- IPC: MCP bridge ---
ipcMain.on('mcp-diff-response', (event, sessionId, diffId, action, editedContent) => {
  if (!isTrustedMainFrame(event, 'mcp-diff-response')) return;
  resolvePendingDiff(sessionId, diffId, action, editedContent);
});

ipcMain.handle('read-file-for-panel', async (event, filePath) => {
  try {
    const authorization = authorizeFilePanelPath(event, 'read-file-for-panel', filePath);
    if (!authorization.ok) return { ok: false, error: authorization.error };
    const content = fs.readFileSync(authorization.path, 'utf8');
    return { ok: true, content };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('save-file-for-panel', async (event, filePath, content) => {
  try {
    const authorization = authorizeFilePanelPath(event, 'save-file-for-panel', filePath);
    if (!authorization.ok) return { ok: false, error: authorization.error };
    if (!fs.existsSync(authorization.path)) return { ok: false, error: 'File does not exist' };
    fs.writeFileSync(authorization.path, content, 'utf8');
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// ── File Watching (for viewer panels) ────────────────────────────────
const fileWatchers = new Map(); // filePath → { watcher, debounce }

function closeFileWatcher(entry) {
  if (!entry) return;
  if (entry.debounce) clearTimeout(entry.debounce);
  try { entry.watcher.close(); } catch {}
}

ipcMain.handle('watch-file', (event, filePath) => {
  const authorization = authorizeFilePanelPath(event, 'watch-file', filePath);
  if (!authorization.ok) return { ok: false, error: authorization.error };
  const resolved = authorization.path;
  if (fileWatchers.has(resolved)) return { ok: true };
  try {
    const entry = { watcher: null, debounce: null };
    entry.watcher = fs.watch(resolved, (eventType) => {
      if (eventType !== 'change') return;
      if (entry.debounce) clearTimeout(entry.debounce);
      entry.debounce = setTimeout(() => {
        entry.debounce = null;
        if (fileWatchers.get(resolved) !== entry) return;
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('file-changed', resolved);
        }
      }, 300);
    });
    fileWatchers.set(resolved, entry);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('unwatch-file', (event, filePath) => {
  const authorization = authorizeFilePanelPath(event, 'unwatch-file', filePath);
  if (!authorization.ok) return { ok: false, error: authorization.error };
  const resolved = authorization.path;
  const entry = fileWatchers.get(resolved);
  if (entry) {
    closeFileWatcher(entry);
    fileWatchers.delete(resolved);
  }
  return { ok: true };
});

ipcMain.handle('get-projects', (_event, showArchived) => {
  try {
    const hasSessionCache = isCachePopulated();
    const hasSearchIndex = isSearchIndexPopulated();
    if (!hasSessionCache) {
      populateCacheViaWorker();
      return [];
    }
    // A missing/recreated FTS index should not blank an otherwise useful
    // session sidebar. Rebuild search in the background and return cached
    // projects immediately.
    if (!hasSearchIndex) populateCacheViaWorker();

    // Pick up folders changed while the app was closed, or never indexed by an
    // older build, so sessions/worktrees don't silently go missing. Stat-gated,
    // so it's cheap when nothing has changed.
    reconcileProjectsIfStale();
    return buildProjectsFromCache(showArchived);
  } catch (err) {
    console.error('Error listing projects:', err);
    return [];
  }
});

// --- IPC: get-plans ---
ipcMain.handle('get-plans', () => {
  try {
    if (!fs.existsSync(PLANS_DIR)) return [];
    const files = fs.readdirSync(PLANS_DIR).filter(f => f.endsWith('.md'));
    const plans = [];
    for (const file of files) {
      const filePath = path.join(PLANS_DIR, file);
      try {
        const stat = fs.statSync(filePath);
        const content = fs.readFileSync(filePath, 'utf8');
        const firstLine = content.split('\n').find(l => l.trim());
        const title = firstLine && firstLine.startsWith('# ')
          ? firstLine.slice(2).trim()
          : file.replace(/\.md$/, '');
        plans.push({ filename: file, title, modified: stat.mtime.toISOString() });
      } catch {}
    }
    plans.sort((a, b) => new Date(b.modified) - new Date(a.modified));

    // Index plans for FTS
    try {
      deleteSearchType('plan');
      upsertSearchEntries(plans.map(p => ({
        id: p.filename, type: 'plan', folder: null,
        title: p.title,
        body: fs.readFileSync(path.join(PLANS_DIR, p.filename), 'utf8'),
      })));
    } catch {}

    return plans;
  } catch (err) {
    console.error('Error reading plans:', err);
    return [];
  }
});

// --- IPC: read-plan ---
ipcMain.handle('read-plan', (_event, filename) => {
  try {
    const filePath = path.join(PLANS_DIR, path.basename(filename));
    const content = fs.readFileSync(filePath, 'utf8');
    return { content, filePath };
  } catch (err) {
    console.error('Error reading plan:', err);
    return { content: '', filePath: '' };
  }
});

// --- IPC: save-plan ---
ipcMain.handle('save-plan', (event, filePath, content) => {
  try {
    if (!isTrustedMainFrame(event, 'save-plan')) {
      return { ok: false, error: 'operation rejected' };
    }
    fs.mkdirSync(PLANS_DIR, { recursive: true });
    const authorization = authorizePlanPath(filePath, PLANS_DIR);
    if (!authorization.ok) {
      logRejectedOperation(log, {
        source: 'ipc',
        operation: 'save-plan',
        target: filePath,
        reason: authorization.reason,
      });
      return { ok: false, error: authorization.error };
    }
    fs.writeFileSync(authorization.path, content, 'utf8');
    return { ok: true };
  } catch (err) {
    console.error('Error saving plan:', err);
    return { ok: false, error: err.message };
  }
});

// --- IPC: get-stats ---
ipcMain.handle('get-stats', () => {
  try {
    if (!fs.existsSync(STATS_CACHE_PATH)) return null;
    const raw = fs.readFileSync(STATS_CACHE_PATH, 'utf8');
    return JSON.parse(raw);
  } catch (err) {
    console.error('Error reading stats cache:', err);
    return null;
  }
});

// --- IPC: refresh-stats (run /stats + /usage via PTY) ---
ipcMain.handle('refresh-stats', async () => {
  // For stats, use the configured shell profile
  const globalSettings = getSetting('global') || {};
  const statsProfileId = globalSettings.shellProfile || SETTING_DEFAULTS.shellProfile;
  const statsShellProfile = resolveShell(statsProfileId);
  const statsShell = statsShellProfile.path;
  const statsShellExtraArgs = statsShellProfile.args || [];
  const ptyEnv = {
    ...cleanPtyEnv,
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
    TERM_PROGRAM: 'iTerm.app',
    TERM_PROGRAM_VERSION: '3.6.6',
    FORCE_COLOR: '3',
    ITERM_SESSION_ID: '1',
  };

  // Helper: spawn claude with args, collect output, auto-accept trust, kill when idle
  // waitFor: optional regex tested against stripped output — finish only when matched
  function runClaude(args, { timeoutMs = 15000, waitFor = null } = {}) {
    return new Promise((resolve) => {
      let output = '';
      let settled = false;
      let trustAccepted = false;
      // Track idle: ✳ in OSC title means Claude is idle and waiting for input
      let sawActivity = false;

      const finish = () => {
        if (settled) return;
        settled = true;
        try { p.kill(); } catch {}
        resolve(output);
      };

      const claudeCmd = `claude ${args}`;
      const p = pty.spawn(statsShell, shellArgs(statsShell, claudeCmd, statsShellExtraArgs), {
        name: 'xterm-256color',
        cols: 120,
        rows: 40,
        cwd: os.homedir(),
        env: ptyEnv,
      });

      const strip = (s) => s
        .replace(/\x1b\[[^@-~]*[@-~]/g, '')
        .replace(/\x1b\][^\x07]*\x07/g, '')
        .replace(/\x1b[^[\]].?/g, '');

      p.onData((data) => {
        output += data;

        // Auto-accept trust directory prompt (Enter selects "1. Yes")
        if (!trustAccepted) {
          if (/trust\s*this\s*folder/i.test(strip(output))) {
            trustAccepted = true;
            try { p.write('\r'); } catch {}
            return;
          }
        }

        // If waitFor is set, finish when that pattern appears in stripped output
        if (waitFor) {
          if (waitFor.test(strip(output))) {
            finish();
          }
          return;
        }

        // Default: detect busy→idle transition via OSC title containing ✳
        if (!sawActivity) {
          const oscTitle = data.match(/\x1b\]0;([^\x07\x1b]*)/);
          if (oscTitle) {
            const first = oscTitle[1].charAt(0);
            if (first.charCodeAt(0) >= 0x2800 && first.charCodeAt(0) <= 0x28FF) {
              sawActivity = true;
            }
          }
        } else if (data.includes('\u2733')) {
          finish();
        }
      });

      p.onExit(() => finish());
      setTimeout(finish, timeoutMs);
    });
  }

  try {
    // Run /stats via PTY (for heatmap/chart data) and fetch usage via API in parallel
    const [, usage] = await Promise.all([
      runClaude('"/stats"', { waitFor: /streak/i, timeoutMs: 10000 }),
      fetchAndTransformUsage().catch(() => ({})),
    ]);

    // Read refreshed stats cache
    let stats = null;
    try {
      if (fs.existsSync(STATS_CACHE_PATH)) {
        stats = JSON.parse(fs.readFileSync(STATS_CACHE_PATH, 'utf8'));
      }
    } catch {}

    return { stats, usage: usage || {} };
  } catch (err) {
    log.error('Error refreshing stats:', err);
    return { stats: null, usage: {} };
  }
});

// --- IPC: get-usage (lightweight, API-only, no PTY) ---
ipcMain.handle('get-usage', async () => {
  if (process.env.SWITCHBOARD_SMOKE_TEST === '1') {
    return { _error: true, message: 'Usage lookup disabled during smoke tests' };
  }
  const cachedUsage = getSetting('usage:lastSuccessful');
  try {
    const usage = await fetchAndTransformUsage() || {};
    const result = withMainProcessUsageCache(usage, cachedUsage);
    if (result.cacheValue) {
      try {
        setSetting('usage:lastSuccessful', result.cacheValue);
      } catch (err) {
        log.warn('[usage] failed to persist usage cache', err?.message || String(err));
      }
      log.info('[usage] fetched fresh usage', { keys: Object.keys(usage).filter(key => !key.startsWith('_')) });
    } else if (result.fromCache) {
      log.warn('[usage] serving cached usage', {
        reason: result.response._staleMessage,
        cachedAt: result.response._cachedAt,
      });
    } else if (usage._error || usage._rateLimited) {
      log.warn('[usage] usage unavailable', usage);
    }
    return result.response;
  } catch (err) {
    log.error('Error fetching usage:', err);
    const result = withMainProcessUsageCache({ _error: true, message: err.message }, cachedUsage);
    return result.response;
  }
});

// --- IPC: get-memories ---
function folderToShortPath(folder) {
  // Convert "-Users-home-dev-MyClaude" → "dev/MyClaude"
  const parts = folder.replace(/^-/, '').split('-');
  const meaningful = parts.filter(Boolean);
  return meaningful.slice(-2).join('/');
}

/** Scan a directory for .md files (non-recursive). Returns array of { filename, filePath, modified }. */
function scanMdFiles(dir) {
  const results = [];
  try {
    if (!fs.existsSync(dir)) return results;
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const e of entries) {
      if (e.isFile() && e.name.endsWith('.md')) {
        const fp = path.join(dir, e.name);
        const content = fs.readFileSync(fp, 'utf8').trim();
        if (content) {
          const stat = fs.statSync(fp);
          results.push({ filename: e.name, filePath: fp, modified: stat.mtime.toISOString() });
        }
      }
    }
  } catch {}
  return results;
}

ipcMain.handle('get-memories', () => {
  const global = getSetting('global') || {};
  const hiddenProjects = new Set(global.hiddenProjects || []);

  // --- Global files ---
  const globalFiles = scanMdFiles(CLAUDE_DIR).map(f => ({ ...f, displayPath: '~/.claude' }));

  // --- Per-project files ---
  const projects = [];
  try {
    if (fs.existsSync(PROJECTS_DIR)) {
      const folders = fs.readdirSync(PROJECTS_DIR, { withFileTypes: true })
        .filter(d => d.isDirectory() && d.name !== '.git')
        .map(d => d.name);

      for (const folder of folders) {
        const folderPath = path.join(PROJECTS_DIR, folder);
        const projectPath = deriveProjectPath(folderPath, folder);
        if (projectPath && hiddenProjects.has(projectPath)) continue;

        // Use same 2-deep short path as Sessions tab (e.g. "dev/MyClaude")
        const shortName = projectPath
          ? projectPath.split('/').filter(Boolean).slice(-2).join('/')
          : folderToShortPath(folder);
        const files = [];
        const seenPaths = new Set();

        // 1. ~/.claude/projects/{folder}/ — claude-home .md files
        const claudeHomeFiles = scanMdFiles(folderPath);
        for (const f of claudeHomeFiles) {
          files.push({ ...f, displayPath: '~/.claude', source: 'claude-home' });
          seenPaths.add(f.filePath);
        }
        // memory/MEMORY.md
        const memoryDir = path.join(folderPath, 'memory');
        const memoryFiles = scanMdFiles(memoryDir);
        for (const f of memoryFiles) {
          files.push({ ...f, displayPath: '~/.claude', source: 'claude-home' });
          seenPaths.add(f.filePath);
        }

        // 2. {projectPath}/ — project root CLAUDE.md, agents.md
        if (projectPath) {
          for (const name of ['CLAUDE.md', 'GEMINI.md', 'agents.md']) {
            const fp = path.join(projectPath, name);
            try {
              if (fs.existsSync(fp)) {
                const content = fs.readFileSync(fp, 'utf8').trim();
                if (content && !seenPaths.has(fp)) {
                  const stat = fs.statSync(fp);
                  files.push({ filename: name, filePath: fp, modified: stat.mtime.toISOString(), displayPath: shortName + '/', source: 'project' });
                  seenPaths.add(fp);
                }
              }
            } catch {}
          }

          // 3. {projectPath}/.claude/ — commands/*.md and other .md files
          const dotClaudeDir = path.join(projectPath, '.claude');
          const dotClaudeFiles = scanMdFiles(dotClaudeDir);
          for (const f of dotClaudeFiles) {
            if (!seenPaths.has(f.filePath)) {
              files.push({ ...f, displayPath: shortName + '/.claude/', source: 'project' });
              seenPaths.add(f.filePath);
            }
          }
          // commands/*.md
          const commandsDir = path.join(dotClaudeDir, 'commands');
          const commandFiles = scanMdFiles(commandsDir);
          for (const f of commandFiles) {
            if (!seenPaths.has(f.filePath)) {
              files.push({ ...f, displayPath: shortName + '/.claude/commands/', source: 'project' });
              seenPaths.add(f.filePath);
            }
          }
        }

        if (files.length > 0) {
          projects.push({ folder, projectPath: projectPath || '', shortName, files });
        }
      }
    }
  } catch (err) {
    console.error('Error scanning memories:', err);
  }

  // Sort projects by most recent file modified date
  projects.sort((a, b) => {
    const aMax = Math.max(...a.files.map(f => new Date(f.modified).getTime()));
    const bMax = Math.max(...b.files.map(f => new Date(f.modified).getTime()));
    return bMax - aMax;
  });

  const result = { global: { files: globalFiles }, projects };

  // Index all files for FTS
  try {
    deleteSearchType('memory');
    const allFiles = [
      ...globalFiles.map(f => ({ ...f, label: 'Global' })),
      ...projects.flatMap(p => p.files.map(f => ({ ...f, label: p.shortName }))),
    ];
    upsertSearchEntries(allFiles.map(f => ({
      id: f.filePath, type: 'memory', folder: null,
      title: f.label + ' ' + f.filename,
      body: fs.readFileSync(f.filePath, 'utf8'),
    })));
  } catch {}

  return result;
});

// --- IPC: read-memory ---
ipcMain.handle('read-memory', (event, filePath) => {
  try {
    if (!isTrustedMainFrame(event, 'read-memory')) return '';
    const authorization = getMemoryAuthorization(filePath);
    if (!authorization.ok) return '';
    return fs.readFileSync(authorization.path, 'utf8');
  } catch (err) {
    console.error('Error reading memory file:', err);
    return '';
  }
});

// --- IPC: save-memory ---
ipcMain.handle('save-memory', (event, filePath, content) => {
  try {
    if (!isTrustedMainFrame(event, 'save-memory')) {
      return { ok: false, error: 'operation rejected' };
    }
    const authorization = getMemoryAuthorization(filePath);
    if (!authorization.ok) return { ok: false, error: 'path not allowed' };
    if (!fs.existsSync(authorization.path)) return { ok: false, error: 'file does not exist' };
    fs.writeFileSync(authorization.path, content, 'utf8');
    return { ok: true };
  } catch (err) {
    console.error('Error saving memory file:', err);
    return { ok: false, error: err.message };
  }
});

// --- IPC: search ---
ipcMain.handle('search', (_event, type, query, titleOnly) => {
  return searchByType(type, query, 50, !!titleOnly);
});

// --- IPC: settings ---
ipcMain.handle('get-setting', (_event, key) => {
  return getSetting(key);
});

ipcMain.handle('set-setting', (_event, key, value) => {
  setSetting(key, value);
  return { ok: true };
});

ipcMain.handle('delete-setting', (_event, key) => {
  deleteSetting(key);
  return { ok: true };
});

// --- Claude Code hook → attention ingest (spec 05) -----------------------------
// A tiny loopback HTTP server receives structured hook events from Claude Code
// (registered as `type: "http"` hooks in ~/.claude/settings.json) and forwards a
// normalized `attention-signal` to the renderer. The hook payload's `session_id`
// is the Claude session UUID — exactly Switchboard's realSessionId — so no extra
// correlation is needed. OSC-9 remains a fallback.
const CLAUDE_SETTINGS_JSON = path.join(os.homedir(), '.claude', 'settings.json');

let attentionHookServer = null;
let attentionHookPort = null;

function migrateAttentionHookDefault() {
  const current = getSetting('global') || {};
  const migration = attentionSource.migrateAttentionHookDefaults(current);
  if (migration.changed) setSetting('global', migration.settings);
}

function attentionHooksEnabled() {
  const global = getSetting('global') || {};
  return global.attentionHooks !== false;
}

function getOrCreateAttentionHookToken() {
  const global = getSetting('global') || {};
  if (typeof global.attentionHookToken === 'string' && global.attentionHookToken.length >= 32) {
    return global.attentionHookToken;
  }
  const token = createAttentionHookToken();
  setSetting('global', { ...global, attentionHookToken: token });
  return token;
}

function startAttentionHookServer() {
  if (attentionHookServer) return;
  const server = http.createServer((req, res) => {
    const token = getOrCreateAttentionHookToken();
    if (!isAuthorizedAttentionHookRequest(req, token)) {
      res.writeHead(401);
      res.end();
      return;
    }
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 1_000_000) req.destroy(); // guard against runaway payloads
    });
    req.on('end', () => {
      try {
        const hook = JSON.parse(body || '{}');
        const sessionId = hook.session_id || hook.sessionId;
        const signal = attentionSource.classifyAttentionSignal({ source: 'hook', payload: hook });
        if (sessionId && signal && mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('attention-signal', {
            sessionId,
            kind: signal.kind,
            reason: signal.reason,
            source: 'hook',
          });
          log.info(`[attention-hook] session=${sessionId} kind=${signal.kind} reason="${signal.reason}"`);
        }
      } catch (err) {
        log.warn(`[attention-hook] bad payload: ${err.message}`);
      }
      // Empty decision object = no-op; never block or alter Claude's behavior.
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
  });
  server.on('error', (err) => log.error(`[attention-hook] server error: ${err.message}`));
  server.listen(0, '127.0.0.1', () => {
    attentionHookPort = server.address().port;
    attentionHookServer = server;
    log.info(`[attention-hook] listening on 127.0.0.1:${attentionHookPort}`);
    // Re-stamp the live port into settings.json if the feature is already on.
    try {
      if (attentionHooksEnabled()) writeClaudeAttentionHook(attentionHookPort);
    } catch (err) {
      log.error(`[attention-hook] failed to refresh hook on startup: ${err.message}`);
    }
  });
}

function readClaudeSettings() {
  try {
    return JSON.parse(fs.readFileSync(CLAUDE_SETTINGS_JSON, 'utf8'));
  } catch {
    return {};
  }
}

// Remove only Switchboard-owned HTTP handlers (identified by the sentinel URL),
// pruning now-empty matcher groups and hook events. Leaves all other user hooks
// untouched — this is what makes the change reversible.
function stripSwitchboardHooks(settings) {
  if (!settings || !settings.hooks || typeof settings.hooks !== 'object') return settings;
  for (const event of Object.keys(settings.hooks)) {
    const groups = settings.hooks[event];
    if (!Array.isArray(groups)) continue;
    const keptGroups = [];
    for (const group of groups) {
      if (group && Array.isArray(group.hooks)) {
        group.hooks = group.hooks.filter(
          (h) => !(h && typeof h.url === 'string' && h.url.includes(ATTENTION_HOOK_MARK)),
        );
        if (group.hooks.length > 0) keptGroups.push(group);
      } else {
        keptGroups.push(group);
      }
    }
    if (keptGroups.length > 0) settings.hooks[event] = keptGroups;
    else delete settings.hooks[event];
  }
  if (Object.keys(settings.hooks).length === 0) delete settings.hooks;
  return settings;
}

function writeClaudeAttentionHook(port) {
  if (!port) return;
  const url = buildAttentionHookUrl(port, getOrCreateAttentionHookToken());
  const settings = stripSwitchboardHooks(readClaudeSettings());
  if (!settings.hooks) settings.hooks = {};
  const addHook = (event, matcher) => {
    if (!Array.isArray(settings.hooks[event])) settings.hooks[event] = [];
    settings.hooks[event].push({ matcher: matcher || '', hooks: [{ type: 'http', url, timeout: 5 }] });
  };
  addHook('Notification', ''); // permission_prompt / idle_prompt / elicitation / …
  addHook('Stop', ''); // agent finished responding (matcher ignored for Stop)
  fs.mkdirSync(path.dirname(CLAUDE_SETTINGS_JSON), { recursive: true });
  fs.writeFileSync(CLAUDE_SETTINGS_JSON, JSON.stringify(settings, null, 2) + '\n');
  log.info(`[attention-hook] wrote hooks to ${CLAUDE_SETTINGS_JSON} (port ${port})`);
}

function removeClaudeAttentionHook() {
  if (!fs.existsSync(CLAUDE_SETTINGS_JSON)) return;
  const settings = stripSwitchboardHooks(readClaudeSettings());
  fs.writeFileSync(CLAUDE_SETTINGS_JSON, JSON.stringify(settings, null, 2) + '\n');
  log.info(`[attention-hook] removed Switchboard hooks from ${CLAUDE_SETTINGS_JSON}`);
}

// Renderer toggles the setting then calls this to write/remove the ~/.claude hook.
ipcMain.handle('configure-attention-hook', (event, enabled) => {
  try {
    if (!isTrustedMainFrame(event, 'configure-attention-hook')) {
      return { ok: false, error: 'operation rejected' };
    }
    if (enabled) {
      if (!attentionHookServer) startAttentionHookServer();
      // If the server is still binding, the listen callback will stamp the port.
      if (attentionHookPort) writeClaudeAttentionHook(attentionHookPort);
    } else {
      removeClaudeAttentionHook();
    }
    return { ok: true };
  } catch (err) {
    log.error(`[attention-hook] configure failed: ${err.message}`);
    return { ok: false, error: err.message };
  }
});

// --- Scheduled tasks ---
const scheduleIpc = require('./schedule-ipc');

const SETTING_DEFAULTS = {
  permissionMode: null,
  dangerouslySkipPermissions: false,
  worktree: false,
  worktreeName: '',
  chrome: false,
  preLaunchCmd: '',
  addDirs: '',
  visibleSessionCount: 5,
  sidebarWidth: 340,
  terminalTheme: 'switchboard',
  mcpEmulation: false,
  attentionHooks: true,
  shellProfile: 'auto',
  piProvider: '',
  piModel: '',
  piThinking: '',
  ompProvider: '',
  ompModel: '',
  ompThinking: '',
};

ipcMain.handle('get-shell-profiles', () => {
  _shellProfiles = null; // refresh on each request
  return getShellProfiles();
});

ipcMain.handle('get-effective-settings', (_event, projectPath) => {
  const global = getSetting('global') || {};
  const project = projectPath ? (getSetting('project:' + projectPath) || {}) : {};
  const effective = { ...SETTING_DEFAULTS };
  for (const key of Object.keys(SETTING_DEFAULTS)) {
    if (global[key] !== undefined && global[key] !== null) {
      effective[key] = global[key];
    }
    if (project[key] !== undefined && project[key] !== null) {
      effective[key] = project[key];
    }
  }
  return effective;
});

ipcMain.handle('list-saved-views', (event) => {
  if (!isTrustedMainFrame(event, 'list-saved-views')) return [];
  return listSavedViews();
});

ipcMain.handle('save-saved-view', (event, view) => {
  if (!isTrustedMainFrame(event, 'save-saved-view')) {
    return { ok: false, error: 'operation rejected' };
  }
  try {
    return { ok: true, view: saveSavedView(view) };
  } catch (error) {
    return { ok: false, error: error.message };
  }
});

ipcMain.handle('delete-saved-view', (event, id) => {
  if (!isTrustedMainFrame(event, 'delete-saved-view')) {
    return { ok: false, error: 'operation rejected' };
  }
  try {
    return { ok: true, deleted: deleteSavedView(id) };
  } catch (error) {
    return { ok: false, error: error.message };
  }
});

ipcMain.handle('get-session-annotations', (event, sessionId) => {
  if (!isTrustedMainFrame(event, 'get-session-annotations')) {
    return { note: '', tags: [] };
  }
  const note = getSessionNote(sessionId);
  return { note: note?.note || '', updatedAt: note?.updatedAt || null, tags: getSessionTags(sessionId) };
});

ipcMain.handle('set-session-annotations', (event, sessionId, annotations) => {
  if (!isTrustedMainFrame(event, 'set-session-annotations')) {
    return { ok: false, error: 'operation rejected' };
  }
  try {
    const note = typeof annotations?.note === 'string' ? annotations.note : '';
    const tags = Array.isArray(annotations?.tags) ? annotations.tags : [];
    if (note) setSessionNote(sessionId, note);
    else deleteSessionNote(sessionId);
    const savedTags = setSessionTags(sessionId, tags);
    return { ok: true, note, tags: savedTags };
  } catch (error) {
    return { ok: false, error: error.message };
  }
});

ipcMain.handle('list-schedule-runs', (event, scheduleId, limit) => {
  if (!isTrustedMainFrame(event, 'list-schedule-runs')) return [];
  try {
    return listScheduleRuns(scheduleId, limit);
  } catch (error) {
    log.warn('[schedule] Failed to list run history:', error.message);
    return [];
  }
});

// --- IPC: get-active-sessions ---
ipcMain.handle('get-active-sessions', () => {
  const active = [];
  for (const [sessionId, session] of activeSessions) {
    if (!session.exited) active.push(sessionId);
  }
  return active;
});

// --- IPC: get-active-terminals --- (plain terminal sessions for renderer restore)
ipcMain.handle('get-active-terminals', () => {
  const terminals = [];
  for (const [sessionId, session] of activeSessions) {
    if (!session.exited && session.isPlainTerminal) {
      terminals.push({ sessionId, projectPath: session.projectPath });
    }
  }
  return terminals;
});

// --- IPC: get-git-summary --- (branch + porcelain status + numstat for a
// session's working directory; raw strings, parsed by the renderer's pure
// git-summary module). Only sessions with a live PTY are polled, so the path
// is validated against the directories we actually spawned into.
ipcMain.handle('get-git-summary', async (event, projectPath) => {
  if (!isTrustedMainFrame(event, 'get-git-summary')) return { ok: false };
  if (typeof projectPath !== 'string' || !projectPath) return { ok: false };
  let isKnown = false;
  for (const [, session] of activeSessions) {
    if (!session.exited && session.projectPath === projectPath) { isKnown = true; break; }
  }
  if (!isKnown) return { ok: false };
  try {
    if (!fs.statSync(projectPath).isDirectory()) return { ok: false };
  } catch { return { ok: false }; }

  const { execFile } = require('child_process');
  const run = (args) => new Promise((resolve) => {
    execFile('git', ['-C', projectPath, ...args], { timeout: 4000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      resolve(err ? null : stdout);
    });
  });

  const branch = await run(['rev-parse', '--abbrev-ref', 'HEAD']);
  if (branch === null) return { ok: false }; // not a repo (or no commits yet)
  const [status, numstat] = await Promise.all([
    run(['status', '--porcelain=v1', '-z']),
    run(['diff', '--numstat', 'HEAD']), // staged + unstaged vs HEAD
  ]);
  return { ok: true, branch: branch.trim(), status, numstat };
});

// --- IPC: stop-session ---
ipcMain.handle('stop-session', (event, sessionId) => {
  if (!isTrustedMainFrame(event, 'stop-session')) {
    return { ok: false, error: 'operation rejected' };
  }
  const session = activeSessions.get(sessionId);
  if (!session || session.exited) return { ok: false, error: 'not running' };
  session.pty.kill();
  return { ok: true };
});

// --- IPC: toggle-star ---
ipcMain.handle('toggle-star', (event, sessionId) => {
  if (!isTrustedMainFrame(event, 'toggle-star')) {
    return { starred: null, error: 'operation rejected' };
  }
  const starred = toggleStar(sessionId);
  return { starred };
});

// --- IPC: rename-session ---
ipcMain.handle('rename-session', (event, sessionId, name) => {
  if (!isTrustedMainFrame(event, 'rename-session')) {
    return { error: 'operation rejected' };
  }
  setName(sessionId, name || null);
  // Update search index title to include the new name
  const cached = getCachedSession(sessionId);
  const summary = cached?.summary || '';
  updateSearchTitle(sessionId, 'session', (name ? name + ' ' : '') + summary);
  return { name: name || null };
});

ipcMain.handle('get-agent-runtimes', () => getRuntimeUiCatalog());

// --- IPC: archive-session ---
ipcMain.handle('read-session-jsonl', (event, sessionId, options) => {
  if (!isTrustedMainFrame(event, 'read-session-jsonl')) {
    return { error: 'operation rejected' };
  }
  const cached = getCachedSession(sessionId);
  if (!cached) return { error: 'Session not found in cache' };
  const runtime = getRuntime(cached.runtime);
  const jsonlPath = runtime.resolveSessionFilePath(
    runtime.sessionsDir,
    cached.folder,
    sessionId,
    cached.sessionFile
  );
  if (!jsonlPath) return { error: 'Session file not found' };
  try {
    const { entries, truncated, totalBytes } = readJsonlFile(jsonlPath, options || {});
    return { entries, truncated, totalBytes };
  } catch (err) {
    return { error: err.message };
  }
});

// The transcript of one child agent. The identifier is restricted to the
// characters a filename can hold, so it cannot point outside the child folder.
ipcMain.handle('read-child-jsonl', (event, parentSessionId, agentId, options) => {
  if (!isTrustedMainFrame(event, 'read-child-jsonl')) {
    return { error: 'operation rejected' };
  }
  const cached = getCachedSession(parentSessionId);
  if (!cached) return { error: 'Session not found in cache' };
  const runtime = getRuntime(cached.runtime);
  if (!runtime.childFolder || !/^[\w.-]{1,120}$/.test(String(agentId))) {
    return { error: 'Child session not found' };
  }
  const childFolder = runtime.childFolder(runtime.sessionsDir, cached.folder, {
    sessionId: parentSessionId,
    sessionFile: cached.sessionFile,
  });
  if (!childFolder) return { error: 'Child session not found' };
  const jsonlPath = path.join(childFolder, childFileName(runtime, String(agentId)));
  try {
    const { entries, truncated, totalBytes } = readJsonlFile(jsonlPath, options || {});
    return { entries, truncated, totalBytes };
  } catch (err) {
    return { error: err.message };
  }
});

// Token totals for one child agent, counted from its whole transcript.
ipcMain.handle('count-child-jsonl-tokens', async (event, parentSessionId, agentId) => {
  if (!isTrustedMainFrame(event, 'count-child-jsonl-tokens')) {
    return { error: 'operation rejected' };
  }
  const cached = getCachedSession(parentSessionId);
  if (!cached) return { error: 'Session not found in cache' };
  const runtime = getRuntime(cached.runtime);
  if (!runtime.childFolder || !/^[\w.-]{1,120}$/.test(String(agentId))) {
    return { error: 'Child session not found' };
  }
  const childFolder = runtime.childFolder(runtime.sessionsDir, cached.folder, {
    sessionId: parentSessionId,
    sessionFile: cached.sessionFile,
  });
  if (!childFolder) return { error: 'Child session not found' };
  const jsonlPath = path.join(childFolder, childFileName(runtime, String(agentId)));
  try {
    return await countTranscriptFileTokens(jsonlPath);
  } catch (err) {
    return { error: err.message };
  }
});

ipcMain.handle('archive-session', (event, sessionId, archived) => {
  if (!isTrustedMainFrame(event, 'archive-session')) {
    return { error: 'operation rejected' };
  }
  const val = archived ? 1 : 0;
  setArchived(sessionId, val);
  return { archived: val };
});

// --- IPC: open-terminal ---
ipcMain.handle('open-terminal', async (event, sessionId, projectPath, isNew, sessionOptions) => {
  if (!isTrustedMainFrame(event, 'open-terminal')) {
    return { ok: false, error: 'operation rejected' };
  }
  if (!mainWindow) return { ok: false, error: 'no window' };

  // Reattach to existing session
  if (activeSessions.has(sessionId)) {
    const session = activeSessions.get(sessionId);
    session.rendererAttached = true;
    session.firstResize = !session.isPlainTerminal;

    // If TUI is in alternate screen mode, send escape to switch into it
    if (session.altScreen && !session.isPlainTerminal) {
      mainWindow.webContents.send('terminal-data', sessionId, '\x1b[?1049h');
    }

    // Send buffered output for reattach
    for (const chunk of session.outputBuffer) {
      mainWindow.webContents.send('terminal-data', sessionId, chunk);
    }

    if (!session.isPlainTerminal) {
      // Hide cursor after buffer replay — the live PTY stream or resize nudge
      // will re-show it at the correct position, avoiding a stale cursor artifact
      mainWindow.webContents.send('terminal-data', sessionId, '\x1b[?25l');
    }

    return { ok: true, reattached: true, mcpActive: !!session.mcpServer };
  }

  // Spawn new PTY
  if (!fs.existsSync(projectPath)) {
    return { ok: false, error: `project directory no longer exists: ${projectPath}` };
  }

  const isPlainTerminal = sessionOptions?.type === 'terminal';
  const runtimeId = resolveRuntimeId(sessionOptions, getCachedSession(sessionId));
  const runtimeDef = runtimeId ? getRuntime(runtimeId) : null;

  // Resolve shell profile from effective settings
  const effectiveProfileId = (() => {
    const global = getSetting('global') || {};
    const project = projectPath ? (getSetting('project:' + projectPath) || {}) : {};
    let profileId = SETTING_DEFAULTS.shellProfile;
    if (global.shellProfile !== undefined && global.shellProfile !== null) profileId = global.shellProfile;
    if (project.shellProfile !== undefined && project.shellProfile !== null) profileId = project.shellProfile;
    return profileId;
  })();
  // WSL profiles only work for plain terminals — Claude CLI sessions need the
  // Windows shell because session data lives on the Windows filesystem.
  const requestedProfile = resolveShell(effectiveProfileId);
  const useWslProfile = isWslShell(requestedProfile.path) && isPlainTerminal;
  const shellProfile = (isWslShell(requestedProfile.path) && !isPlainTerminal)
    ? resolveShell('auto')
    : requestedProfile;
  const shell = shellProfile.path;
  const shellExtraArgs = [...(shellProfile.args || [])];
  const isWsl = isWslShell(shell);
  // For WSL, convert Windows path to /mnt/ path and pass via --cd;
  // the spawn cwd must remain a valid Windows path for wsl.exe itself.
  if (isWsl) {
    const wslCwd = windowsToWslPath(projectPath);
    shellExtraArgs.unshift('--cd', wslCwd);
  }
  log.info(`[shell] profile=${shellProfile.id} shell=${shell} args=${JSON.stringify(shellExtraArgs)}`);

  let knownJsonlFiles = new Set();
  let sessionSlug = null;
  let projectFolder = null;

  if (!isPlainTerminal && runtimeDef) {
    projectFolder = runtimeDef.encodeProjectPath(projectPath);
    const agentProjectDir = path.join(runtimeDef.sessionsDir, projectFolder);
    if (fs.existsSync(agentProjectDir)) {
      try {
        knownJsonlFiles = new Set(
          fs.readdirSync(agentProjectDir).filter(f => f.endsWith('.jsonl'))
        );
      } catch {}
    }

    if (!isNew && runtimeDef.readResumeMetadata) {
      const meta = runtimeDef.readResumeMetadata(agentProjectDir, sessionId);
      if (meta.slug) sessionSlug = meta.slug;
    }
  }

  let ptyProcess;
  let mcpServer = null;
  try {
    if (isPlainTerminal) {
      // Plain terminal: interactive login shell, no claude command
      // Inject a shell function to override `claude` with a helpful message
      const claudeShim = 'claude() { echo "\\033[33mTo start a Claude session, use the + button in the sidebar.\\033[0m"; return 1; }; export -f claude 2>/dev/null;';
      ptyProcess = pty.spawn(shell, shellArgs(shell, undefined, shellExtraArgs), {
        name: 'xterm-256color',
        cols: 120,
        rows: 30,
        cwd: isWsl ? os.homedir() : projectPath,
        env: {
          ...cleanPtyEnv,
          TERM: 'xterm-256color', COLORTERM: 'truecolor', TERM_PROGRAM: 'iTerm.app', TERM_PROGRAM_VERSION: '3.6.6', FORCE_COLOR: '3', ITERM_SESSION_ID: '1',
          CLAUDECODE: '1',
          // ZDOTDIR trick won't work reliably; instead inject via ENV (sh/bash) or precmd
          ENV: claudeShim,
          BASH_ENV: claudeShim,
        },
      });
      // For zsh, ENV/BASH_ENV don't apply — write the function after shell starts
      setTimeout(() => {
        if (!ptyProcess._isDisposed) {
          try {
            ptyProcess.write(claudeShim + ' clear\n');
          } catch {}
        }
      }, 300);
    } else if (runtimeDef) {
      const agentArgs = runtimeDef.buildSpawnArgs({ sessionId, isNew, sessionOptions });
      let agentCmd = runtimeDef.command + ' ' + quoteArgvForShell(shell, agentArgs);

      if (sessionOptions?.preLaunchCmd) {
        // Parse the executable prefix into argv, then quote each token for the
        // selected shell. User text is never interpolated as shell syntax.
        agentCmd = buildSafeCommandPrefix(shell, sessionOptions.preLaunchCmd) + ' ' + agentCmd;
      }

      if (runtimeDef.supportsMcp && sessionOptions?.mcpEmulation !== false) {
        try {
          mcpServer = await startMcpServer(sessionId, [projectPath], mainWindow, log);
          agentCmd += ' --ide';
        } catch (err) {
          log.error(`[mcp] Failed to start MCP server for ${sessionId}: ${err.message}`);
        }
      }

      const ptyEnv = {
        ...cleanPtyEnv,
        TERM: 'xterm-256color', COLORTERM: 'truecolor',
        TERM_PROGRAM: 'iTerm.app', TERM_PROGRAM_VERSION: '3.6.6', FORCE_COLOR: '3', ITERM_SESSION_ID: '1',
      };
      if (mcpServer) {
        ptyEnv.CLAUDE_CODE_SSE_PORT = String(mcpServer.port);
      }

      ptyProcess = pty.spawn(shell, shellArgs(shell, agentCmd, shellExtraArgs), {
        name: 'xterm-256color',
        cols: 120,
        rows: 30,
        cwd: isWsl ? os.homedir() : projectPath,
        env: ptyEnv,
      });
    }
  } catch (err) {
    return { ok: false, error: `Error spawning PTY: ${err.message}` };
  }

  const session = {
    pty: ptyProcess, rendererAttached: true, exited: false,
    outputBuffer: [], outputBufferSize: 0, altScreen: false,
    projectPath, firstResize: true,
    projectFolder, knownJsonlFiles, sessionSlug,
    isPlainTerminal,
    runtime: isPlainTerminal ? null : runtimeDef.id,
    forkFrom: sessionOptions?.forkFrom || null,
    _awaitingSessionFile: !!(runtimeDef?.usesTimestampedSessionFiles && isNew && !sessionOptions?.forkFrom && runtimeDef.id === 'omp'),
    mcpServer, _openedAt: Date.now(),
  };
  activeSessions.set(sessionId, session);

  ptyProcess.onData(data => {
    const currentId = session.realSessionId || sessionId;

    // Parse OSC sequences (title changes, progress, notifications, etc.)
    if (data.includes('\x1b]')) {
      const oscMatches = data.matchAll(/\x1b\](\d+);([^\x07\x1b]*)(?:\x07|\x1b\\)/g);
      for (const m of oscMatches) {
        const code = m[1];
        const payload = m[2].slice(0, 120);
        // Detect Claude CLI busy state from window-title OSC sequences. Terminals
        // and CLI versions commonly use OSC 0, 1, or 2 for the same title.
        // Braille spinner chars mean work is in progress. Any subsequent
        // non-spinner title ends that busy period; newer CLI versions do not
        // consistently restore the historical ✳ idle title.
        if (code === '0' || code === '1' || code === '2') {
          const firstChar = payload.charAt(0);
          const busyTitleCodes = session._busyTitleCodes || new Set();
          session._busyTitleCodes = busyTitleCodes;
          const codeWasBusy = busyTitleCodes.has(code);
          const busySignal = getCliBusySignalFromTitle(payload, codeWasBusy);
          const now = Date.now();
          const wasBusy = !!session._cliBusy;
          const shouldHeartbeat = busySignal === true
            && (!wasBusy || now - (session._lastBusyHeartbeatAt || 0) >= 1000);
          log.debug(`[OSC ${code}] session=${currentId} char=U+${firstChar.charCodeAt(0).toString(16).toUpperCase()} signal=${busySignal} codeWasBusy=${codeWasBusy} wasBusy=${wasBusy}`);
          if (busySignal === true) {
            busyTitleCodes.add(code);
            session._cliBusy = true;
            session._oscIdle = false;
            if (!wasBusy) log.debug(`[OSC ${code}] session=${currentId} → BUSY`);
            if (shouldHeartbeat && mainWindow && !mainWindow.isDestroyed()) {
              session._lastBusyHeartbeatAt = now;
              mainWindow.webContents.send('cli-busy-state', currentId, true);
            }
          } else if (busySignal === false && codeWasBusy) {
            // A non-spinner replacement on any title channel is a definitive
            // idle edge. Some CLI versions set multiple OSC title codes while
            // busy but only restore one of them when the turn ends.
            busyTitleCodes.clear();
            if (wasBusy) {
              session._cliBusy = false;
              session._oscIdle = true;
              session._lastBusyHeartbeatAt = 0;
              log.debug(`[OSC ${code}] session=${currentId} → IDLE`);
              if (mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.webContents.send('cli-busy-state', currentId, false);
              }
            }
          }
        }
      }
      // Parse iTerm2 OSC 9 sequences (terminated by BEL \x07 or ST \x1b\\)
      const osc9Matches = data.matchAll(/\x1b\]9;([^\x07\x1b]*)(?:\x07|\x1b\\)/g);
      for (const osc9 of osc9Matches) {
        const payload = osc9[1];
        // OSC 9;4 progress: 4;0; = clear/done, 4;1;N = running at N%, 4;2;N = error, 4;3; = indeterminate
        if (payload.startsWith('4;')) {
          const level = payload.split(';')[1];
          if (level === '0') continue; // 4;0 is also used for clearing, making it unreliable as an idle signal
          log.debug(`[OSC 9;4] session=${currentId} level=${level} payload="${payload}" wasBusy=${!!session._cliBusy}`);
          if (level === '1' || level === '2' || level === '3') {
            const now = Date.now();
            const wasBusy = !!session._cliBusy;
            const shouldHeartbeat = !wasBusy || now - (session._lastBusyHeartbeatAt || 0) >= 1000;
            session._cliBusy = true;
            session._oscIdle = false;
            if (!wasBusy) log.debug(`[OSC 9;4] session=${currentId} → BUSY`);
            if (shouldHeartbeat && mainWindow && !mainWindow.isDestroyed()) {
              session._lastBusyHeartbeatAt = now;
              mainWindow.webContents.send('cli-busy-state', currentId, true);
            }
          }
        } else {
          // Regular notification (attention, permission, etc.)
          log.info(`[OSC 9] session=${currentId} message="${payload}"`);
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('terminal-notification', currentId, payload);
          }
        }
      }
    }

    // Standalone BEL (not part of an OSC sequence)
    if (data.includes('\x07') && !data.includes('\x1b]')) {
      log.info(`[BEL] session=${currentId}`);
    }

    // Track alternate screen mode (only if data contains the marker)
    if (data.includes('\x1b[?')) {
      if (data.includes('\x1b[?1049h') || data.includes('\x1b[?47h')) {
        session.altScreen = true;
        log.info(`[altscreen] session=${currentId} ON`);
      }
      if (data.includes('\x1b[?1049l') || data.includes('\x1b[?47l')) {
        session.altScreen = false;
        log.info(`[altscreen] session=${currentId} OFF`);
      }
    }

    // Buffer output (skip resize-triggered redraws for plain terminals)
    if (!session._suppressBuffer) {
      session.outputBuffer.push(data);
      session.outputBufferSize += data.length;
      while (session.outputBufferSize > MAX_BUFFER_SIZE && session.outputBuffer.length > 1) {
        session.outputBufferSize -= session.outputBuffer.shift().length;
      }
    }

    queueTerminalData(session, currentId, data);
  });

  ptyProcess.onExit(({ exitCode }) => {
    flushTerminalData(session);
    session.exited = true;
    // Clean up MCP server
    const mcpId = session.realSessionId || sessionId;
    shutdownMcpServer(mcpId);
    session.mcpServer = null;

    const realId = session.realSessionId || sessionId;
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('process-exited', realId, exitCode);
      // If a fork/plan-accept transition re-keyed this session under realId
      // but the PTY exited before transition detection ran, also notify the
      // renderer for the original sessionId so it doesn't stay stuck as "Running".
      if (realId !== sessionId && activeSessions.has(sessionId)) {
        mainWindow.webContents.send('process-exited', sessionId, exitCode);
      }
    }
    activeSessions.delete(realId);
    // Clean up the original key too in case transition detection hasn't run yet
    activeSessions.delete(sessionId);
  });

  if (sessionOptions?.forkFrom) {
    log.info(`[fork-spawn] tempId=${sessionId} forkFrom=${sessionOptions.forkFrom} folder=${projectFolder} knownFiles=${knownJsonlFiles.size}`);
  }

  return { ok: true, reattached: false, mcpActive: !!mcpServer };
});

// --- IPC: terminal-input (fire-and-forget) ---
ipcMain.on('terminal-input', (event, sessionId, data) => {
  if (!isTrustedMainFrame(event, 'terminal-input')) return;
  const session = activeSessions.get(sessionId);
  if (session && !session.exited) {
    session.pty.write(data);
  }
});

// --- IPC: terminal-resize (fire-and-forget) ---
ipcMain.on('terminal-resize', (event, sessionId, cols, rows) => {
  if (!isTrustedMainFrame(event, 'terminal-resize')) return;
  const session = activeSessions.get(sessionId);
  if (session && !session.exited) {
    // For plain terminals, suppress buffering during resize to avoid
    // accumulating prompt redraws that pollute reattach replay
    if (session.isPlainTerminal) session._suppressBuffer = true;

    session.pty.resize(cols, rows);

    if (session.isPlainTerminal) {
      setTimeout(() => { session._suppressBuffer = false; }, 200);
    }

    // First resize: nudge to force TUI redraw on reattach (skip for plain terminals — causes duplicate prompts)
    if (session.firstResize && !session.isPlainTerminal) {
      session.firstResize = false;
      setTimeout(() => {
        try {
          session.pty.resize(cols + 1, rows);
          setTimeout(() => {
            try { session.pty.resize(cols, rows); } catch {}
          }, 50);
        } catch {}
      }, 50);
    }
  }
});

// --- IPC: close-terminal ---
ipcMain.on('close-terminal', (event, sessionId) => {
  if (!isTrustedMainFrame(event, 'close-terminal')) return;
  const session = activeSessions.get(sessionId);
  if (session) {
    session.rendererAttached = false;
    if (session.exited) {
      activeSessions.delete(sessionId);
    }
  }
});

// Session transitions → session-transitions.js
const sessionTransitions = require('./session-transitions');
sessionTransitions.init({ activeSessions, getMainWindow: () => mainWindow, log, rekeyMcpServer, copySessionMeta });
const { detectTransitionsForRuntime } = sessionTransitions;

// --- fs.watch on agent session directories ---
const runtimeWatchers = [];

function refreshFolderInWorker(runtime, folder) {
  return new Promise((resolve) => {
    const worker = new Worker(path.join(__dirname, 'workers', 'refresh-folder.js'), {
      workerData: {
        runtimeId: runtime.id,
        sessionsDir: runtime.sessionsDir,
        folder,
        cachedSessions: getCachedByFolder(folder),
      },
    });
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    worker.once('message', (message) => finish(message?.ok ? message.result : null));
    worker.once('error', () => finish(null));
    worker.once('exit', () => finish(null));
  });
}

const startedRuntimeWatchers = new Set();

function startRuntimeWatcher(runtime) {
  if (!runtime?.id || startedRuntimeWatchers.has(runtime.id)) return;
  if (!runtime.sessionsDir || !fs.existsSync(runtime.sessionsDir)) return;

  const pendingFolders = new Set();
  const debounceState = { timer: null, firstPendingAt: 0, QUIET_MS: 500, MAX_WAIT_MS: 2000 };

  async function flushChanges() {
    debounceState.timer = null;
    debounceState.firstPendingAt = 0;
    const folders = new Set(pendingFolders);
    pendingFolders.clear();

    let changed = false;
    await Promise.all([...folders].map(async (folder) => {
      const folderPath = path.join(runtime.sessionsDir, folder);
      if (fs.existsSync(folderPath)) {
        detectTransitionsForRuntime(runtime, folder);
        const result = await refreshFolderInWorker(runtime, folder);
        if (result) applyFolderRefreshResult(result);
        else refreshFolderForRuntime(runtime, folder); // Preserve indexing if a worker cannot start.
      } else {
        deleteCachedFolder(folder);
      }
      changed = true;
    }));

    if (changed) notifyRendererProjectsChanged();
  }

  try {
    const watcher = fs.watch(runtime.sessionsDir, { recursive: true }, (_eventType, filename) => {
      if (!filename) return;
      const parts = filename.split(path.sep);
      const folder = parts[0];
      if (!folder || folder === '.git') return;
      const basename = parts[parts.length - 1];
      if (parts.length === 1) {
        pendingFolders.add(folder);
      } else if (basename.endsWith('.jsonl')) {
        pendingFolders.add(folder);
      } else {
        return;
      }

      const now = Date.now();
      if (!debounceState.firstPendingAt) debounceState.firstPendingAt = now;
      const wait = Math.min(debounceState.QUIET_MS, Math.max(0, debounceState.MAX_WAIT_MS - (now - debounceState.firstPendingAt)));
      if (debounceState.timer) clearTimeout(debounceState.timer);
      debounceState.timer = setTimeout(flushChanges, wait);
    });
    watcher.on('error', (err) => {
      console.error(`[${runtime.id}] projects watcher error:`, err);
    });
    runtimeWatchers.push(watcher);
    startedRuntimeWatchers.add(runtime.id);
  } catch (err) {
    console.error(`Failed to start ${runtime.id} projects watcher:`, err);
  }
}

function startProjectsWatcher() {
  for (const runtime of getAgentRuntimes()) {
    startRuntimeWatcher(runtime);
  }
}

// --- IPC: app version ---
ipcMain.handle('get-app-version', () => app.getVersion());

ipcMain.handle('export-diagnostics', async (event) => {
  if (!isTrustedMainFrame(event, 'export-diagnostics')) {
    return { ok: false, error: 'operation rejected' };
  }
  try {
    let recentLogs = [];
    try {
      const logPath = log.transports.file.getFile().path;
      recentLogs = fs.readFileSync(logPath, 'utf8').split(/\r?\n/).filter(Boolean);
    } catch (error) {
      recentLogs = [`Log file unavailable: ${error.message}`];
    }
    const cachedSessions = getAllCached();
    const report = buildDiagnosticsReport({
      appVersion: app.getVersion(),
      isPackaged: app.isPackaged,
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.versions.node,
      electronVersion: process.versions.electron,
      homeDirectory: os.homedir(),
      runtimes: getRuntimeUiCatalog().map(runtime => ({
        id: runtime.id,
        available: true,
        version: null,
      })),
      index: { ready: isCachePopulated() },
      counts: {
        sessions: cachedSessions.length,
        running: [...activeSessions.values()].filter(session => !session.exited).length,
        projects: new Set(cachedSessions.map(session => session.projectPath).filter(Boolean)).size,
      },
      recentLogs,
    });
    const result = await dialog.showSaveDialog(mainWindow, {
      title: 'Export Switchboard diagnostics',
      defaultPath: `switchboard-diagnostics-${new Date().toISOString().slice(0, 10)}.json`,
      filters: [{ name: 'JSON', extensions: ['json'] }],
    });
    if (result.canceled || !result.filePath) return { ok: false, canceled: true };
    fs.writeFileSync(result.filePath, report, { encoding: 'utf8', mode: 0o600 });
    return { ok: true, filePath: result.filePath };
  } catch (error) {
    log.error('[diagnostics] Export failed:', error.message);
    return { ok: false, error: error.message };
  }
});

// --- IPC: auto-updater ---
ipcMain.handle('updater-check', () => {
  if (!autoUpdater) return { available: false, dev: true };
  return autoUpdater.checkForUpdates();
});
ipcMain.handle('updater-download', () => {
  if (!autoUpdater) return;
  return autoUpdater.downloadUpdate();
});
// Manual install for unsigned macOS builds: Squirrel.Mac won't apply an update
// without a Developer ID signature, so we swap the .app bundle ourselves. A
// detached script waits for this process to exit, replaces the bundle from the
// already-downloaded zip, clears quarantine, ad-hoc re-signs, and relaunches.
function installUpdateMac() {
  if (!pendingUpdateFilePath || !fs.existsSync(pendingUpdateFilePath)) {
    return { ok: false, error: 'No downloaded update is available yet.' };
  }
  // process.execPath: /Applications/Switchboard.app/Contents/MacOS/Switchboard
  const appBundle = path.resolve(process.execPath, '..', '..', '..');
  if (!appBundle.endsWith('.app')) {
    return { ok: false, error: 'Could not locate the application bundle to update.' };
  }

  const script = `#!/bin/bash
set -e
APP_PID="$1"
ZIP="$2"
APP_PATH="$3"
# Wait (up to ~30s) for Switchboard to fully exit before swapping the bundle.
for _ in $(seq 1 150); do
  kill -0 "$APP_PID" 2>/dev/null || break
  sleep 0.2
done
TMP="$(mktemp -d)"
/usr/bin/ditto -x -k "$ZIP" "$TMP"
NEW_APP="$(/usr/bin/find "$TMP" -maxdepth 1 -name '*.app' -print -quit)"
if [ -z "$NEW_APP" ]; then exit 1; fi
/bin/rm -rf "$APP_PATH"
/usr/bin/ditto "$NEW_APP" "$APP_PATH"
/usr/bin/xattr -dr com.apple.quarantine "$APP_PATH" 2>/dev/null || true
/usr/bin/codesign --force --deep --sign - "$APP_PATH" 2>/dev/null || true
/bin/rm -rf "$TMP"
/usr/bin/open "$APP_PATH"
`;

  try {
    const scriptPath = path.join(os.tmpdir(), `switchboard-update-${Date.now()}.sh`);
    fs.writeFileSync(scriptPath, script, { mode: 0o755 });
    const { spawn } = require('child_process');
    const child = spawn('/bin/bash', [scriptPath, String(process.pid), pendingUpdateFilePath, appBundle], {
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
    log.info(`[updater] manual macOS install scheduled for ${appBundle}`);
    setImmediate(() => app.quit());
    return { ok: true };
  } catch (e) {
    log.error('[updater] manual install failed:', e?.message || String(e));
    return { ok: false, error: e?.message || String(e) };
  }
}

ipcMain.handle('updater-install', () => {
  if (!autoUpdater) return { ok: false, dev: true };
  if (process.platform === 'darwin') return installUpdateMac();
  setImmediate(() => autoUpdater.quitAndInstall(false, true));
  return { ok: true };
});

// --- App lifecycle ---
// Prevent a second Electron instance from killing active PTY sessions.
// This happens when the user replaces the AppImage while Switchboard is running:
// the OS spawns the new binary, which would otherwise initialise a second process
// and leave the first one's node-pty sessions orphaned or killed.
// requestSingleInstanceLock ensures only one packaged instance runs at a time.
// Development builds intentionally skip it so `npm start` can run beside the
// installed app while validating local changes.
const useSingleInstanceLock = shouldUseSingleInstanceLock({
  isPackaged: app.isPackaged,
  env: process.env,
});
const gotSingleInstanceLock = !useSingleInstanceLock || app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  // Focus the existing window when a second launch is attempted.
  if (useSingleInstanceLock) {
    app.on('second-instance', () => {
      if (mainWindow) {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.focus();
      }
    });
  }

  app.whenReady().then(() => {
    // Set Content Security Policy
    session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
      callback({
        responseHeaders: {
          ...details.responseHeaders,
          'Content-Security-Policy': ["default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; img-src 'self' data:; font-src 'self'"],
        },
      });
    });

    buildMenu();
    createWindow();
    const smokeTest = process.env.SWITCHBOARD_SMOKE_TEST === '1';
    if (!smokeTest) {
      createTray();
      startProjectsWatcher();
      migrateAttentionHookDefault();
      startAttentionHookServer();
      scheduleIpc.ensureScheduleCreatorCommand();
    }

    // Shared runCommand for cron scheduler and "run now" — takes argv, not a shell string.
    const { spawn: cpSpawn } = require('child_process');
    function runScheduleCommand(claudeArgv, cwd, name, onDone) {
      const globalSettings = getSetting('global') || {};
      const profileId = globalSettings.shellProfile || SETTING_DEFAULTS.shellProfile;
      const profile = resolveShell(profileId);
      const shell = profile.path;
      const cmd = 'claude ' + quoteArgvForShell(shell, claudeArgv);
      const args = shellArgs(shell, cmd, profile.args || []);

      log.info(`[schedule] Running: ${shell} ${args.join(' ')}`);
      const child = cpSpawn(shell, args, {
        cwd,
        stdio: ['ignore', 'ignore', 'pipe'],
        env: { ...cleanPtyEnv, FORCE_COLOR: '0' },
      });

      let stderr = '';
      child.stderr.on('data', (data) => { stderr += data.toString(); });

      child.on('exit', (code) => {
        if (stderr.trim()) log.error(`[schedule] ${name} stderr:\n${stderr.trim()}`);
        log.info(`[schedule] ${name} finished (exit ${code})`);
        if (onDone) onDone({ code, stderr: stderr.trim() });
      });

      child.on('error', (err) => {
        log.error(`[schedule] ${name} error:`, err.message);
        if (onDone) onDone({ code: null, error: err.message, stderr: stderr.trim() });
      });
    }

    scheduleIpc.init(log, runScheduleCommand, isTrustedMainFrame, () => [...getAuthorizedProjectRoots()]);
    require('./kb-ipc').init({ log, isTrustedMainFrame, getMainWindow: () => mainWindow });
    if (!smokeTest) {
      cleanStaleLockFiles(log);
      startScheduler(log, runScheduleCommand);
    }

    // Re-index search if FTS table was recreated (e.g. tokenizer config change)
    if (searchFtsRecreated) populateCacheViaWorker();

    // Check for updates after launch
    if (autoUpdater && !smokeTest) {
      setTimeout(() => autoUpdater.checkForUpdates().catch(e => log.error('[updater] check failed:', e?.message || String(e))), 5000);
      // Re-check every 4 hours for long-running sessions
      setInterval(() => autoUpdater.checkForUpdates().catch(e => log.error('[updater] check failed:', e?.message || String(e))), 4 * 60 * 60 * 1000);
    }

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  }); // end app.whenReady
} // end gotSingleInstanceLock else-branch

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  // Shut down all MCP servers
  shutdownAllMcp();

  // Remove the tray icon
  if (tray && !tray.isDestroyed()) {
    tray.destroy();
    tray = null;
  }

  // Close all filesystem watchers so quit does not retain file descriptors.
  for (const watcher of runtimeWatchers.splice(0)) {
    try { watcher.close(); } catch {}
  }
  for (const entry of fileWatchers.values()) {
    closeFileWatcher(entry);
  }
  fileWatchers.clear();

  // Kill all PTY processes on quit
  for (const [, session] of activeSessions) {
    if (!session.exited) {
      try { session.pty.kill(); } catch {}
    }
  }
});

// Close SQLite after all windows are closed to avoid "connection is not open" errors
app.on('will-quit', () => {
  closeDb();
});
