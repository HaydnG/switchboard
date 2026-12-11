const fs = require('fs');
const path = require('path');
const { readChildren } = require('./child-session-index');

// A running child appends to its own transcript, which leaves the parent's file
// and the folder's own mtime untouched, so each child file's time is compared
// with the newest time already stored for that parent. Creating a child does
// change the folder's mtime, so a parent whose children are over a day old is
// skipped until its folder changes; that catches a resumed session spawning a
// new agent without listing every folder on each pass.

function childFileName(runtime, agentId) {
  return runtime.id === 'claude' ? `agent-${agentId}.jsonl` : `${agentId}.jsonl`;
}

function newestMtimeMs(runtime, childFolder) {
  let newest = 0;
  let names;
  try {
    names = fs.readdirSync(childFolder);
  } catch {
    return 0;
  }
  for (const name of names) {
    if (!name.endsWith('.jsonl') || !runtime.isChildFile(name)) continue;
    try {
      const mtimeMs = fs.statSync(path.join(childFolder, name)).mtimeMs;
      if (mtimeMs > newest) newest = mtimeMs;
    } catch {}
  }
  return newest;
}

const SETTLED_AFTER_MS = 24 * 60 * 60 * 1000;

function folderMtimeMs(childFolder) {
  try {
    return fs.statSync(childFolder).mtimeMs;
  } catch {
    return 0;
  }
}

// The folder's mtime is stored on the parent's list of children.
function storedFolderMs(stored) {
  return Number(stored.folderModified) || 0;
}

// A parent with no children settles on its folder time alone, so a folder
// that holds only non-child files is not listed on every pass.
function isSettled(stored, folderMs, now = Date.now()) {
  if (folderMs !== storedFolderMs(stored)) return false;
  return stored.length === 0 || now - newestStoredMs(stored) > SETTLED_AFTER_MS;
}

function newestStoredMs(stored) {
  let newest = 0;
  for (const child of stored) {
    const modified = Number(child.modified);
    if (modified > newest) newest = modified;
  }
  return newest;
}

/**
 * Re-read and store the children of one parent when a child transcript changed.
 * Returns true when they were replaced.
 */
function refreshSessionChildren({ runtime, sessionsDir, folder, session, stored = [], store, budget }) {
  if (!runtime.childFolder) return false;
  const childFolder = runtime.childFolder(sessionsDir, folder, session);
  if (!childFolder) return false;
  // The folder's time is read before its contents. A child created after this
  // point moves the folder time on, so the next pass sees that the folder has
  // changed and lists it again.
  const folderMs = folderMtimeMs(childFolder);
  if (isSettled(stored, folderMs)) return false;
  // A folder with no child files is stored as an empty list with its folder
  // time, so it settles until the folder changes again.
  const newestFileMs = newestMtimeMs(runtime, childFolder);
  if (newestFileMs === 0 && stored.length === 0) {
    store(session.sessionId, [], folderMs);
    return false;
  }
  if (budget && budget.reads >= budget.limit) return false;
  if (newestFileMs <= newestStoredMs(stored)) return false;
  const children = readChildren(runtime, sessionsDir, folder, session).map(child => ({
    ...child,
    // Stored as the raw mtime so it compares exactly with newestMtimeMs.
    modified: String(fs.statSync(path.join(childFolder, childFileName(runtime, child.agentId))).mtimeMs),
  }));
  // Read after the children, so a child created during the read is not missed.
  store(session.sessionId, children, folderMtimeMs(childFolder));
  return true;
}

module.exports = { refreshSessionChildren, newestMtimeMs, childFileName };
