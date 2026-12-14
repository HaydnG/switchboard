const fs = require('fs');
const path = require('path');
const { readChildTranscript } = require('./child-sessions');

// Where a runtime keeps the subagent transcripts of one parent session, or null
// when that parent has none. Children live in a folder beside the parent
// transcript, so listing one folder per parent is enough; nothing is written
// into the parent's own folder index.
function childFolderFor(runtime, sessionsDir, folder, session) {
  if (!runtime.childFolder) return null;
  return runtime.childFolder(sessionsDir, folder, session);
}

function listChildFiles(runtime, childFolder) {
  let names;
  try {
    names = fs.readdirSync(childFolder);
  } catch {
    return [];
  }
  return names
    .filter(name => name.endsWith('.jsonl') && runtime.isChildFile(name))
    .sort()
    .map(name => path.join(childFolder, name));
}

/** Read every child transcript of one parent session, newest activity first. */
function readChildren(runtime, sessionsDir, folder, session) {
  const childFolder = childFolderFor(runtime, sessionsDir, folder, session);
  if (!childFolder) return [];
  const children = [];
  for (const file of listChildFiles(runtime, childFolder)) {
    const child = readChildTranscript(file, runtime.id, session.sessionId);
    if (child) children.push(child);
  }
  return children.sort((a, b) => String(b.lastEntryAt || '').localeCompare(String(a.lastEntryAt || '')));
}

module.exports = { readChildren };
