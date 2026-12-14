const fs = require('fs');
const path = require('path');

// A subagent (helper agent spawned by a main session for one job) keeps its own
// transcript beside its parent. Claude stores it at
// <parent-session-id>/subagents/agent-<id>.jsonl with a sibling .meta.json;
// omp stores it as <parent file name>/<Name>.jsonl and records the parent file
// in the child's own "session" entry.

// omp opens every child's task with this wrapper line before the task itself.
const OMP_TASK_PREFIX = 'Complete assignment thoroughly:';
// Only the ends of a transcript are read. Child transcripts run to tens of
// megabytes and one parent can have dozens, so the index never parses them in
// full; token totals are added only when a child's transcript is opened.
const EDGE_BYTES = 16 * 1024;

function readJsonFile(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function parseLines(text, { skipIncompleteFirstLine } = {}) {
  const lines = text.split('\n');
  if (skipIncompleteFirstLine) lines.shift();
  const entries = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    try { entries.push(JSON.parse(line)); } catch {}
  }
  return entries;
}

function readEdges(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
  } catch {
    return null;
  }
  try {
    const size = fs.fstatSync(fd).size;
    const read = (position, length, skipIncompleteFirstLine) => {
      const buffer = Buffer.alloc(length);
      fs.readSync(fd, buffer, 0, length, position);
      return parseLines(buffer.toString('utf8'), { skipIncompleteFirstLine });
    };
    const headLength = Math.min(size, EDGE_BYTES);
    const head = read(0, headLength, false);
    // A transcript no longer than one block holds its own last line.
    const tail = size > headLength ? read(size - EDGE_BYTES, EDGE_BYTES, true) : head;
    return { head, tail };
  } finally {
    fs.closeSync(fd);
  }
}

function isUserMessage(entry) {
  return entry.type === 'user' || (entry.type === 'message' && entry.message?.role === 'user');
}

function messageText(entry) {
  if (typeof entry.message === 'string') return entry.message;
  return contentToText(entry.message?.content);
}

function contentToText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map(part => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : '')).join(' ');
  }
  return typeof content?.text === 'string' ? content.text : '';
}

function firstUserText(entries) {
  for (const entry of entries) {
    if (!isUserMessage(entry)) continue;
    const text = messageText(entry).trim();
    if (text) return text;
  }
  return '';
}

// Start and end times come from the first and last lines. The last line's own
// timestamp is not the newest one when output was written out of order, but
// for showing when a child was last active it is close enough and free.
function span(edges) {
  const first = edges.head.find(entry => entry.timestamp);
  const last = [...edges.tail].reverse().find(entry => entry.timestamp);
  return {
    startedAt: first ? new Date(first.timestamp).toISOString() : null,
    lastEntryAt: last ? new Date(last.timestamp).toISOString() : null,
  };
}

function readClaudeChild(filePath, parentSessionId) {
  const meta = readJsonFile(filePath.replace(/\.jsonl$/, '.meta.json')) || {};
  const edges = readEdges(filePath);
  if (!edges && meta.description === undefined) return null;
  const summary = meta.description || firstUserText(edges?.head) || firstUserText(edges?.tail);
  if (!summary) return null;
  return {
    agentId: path.basename(filePath, '.jsonl').replace(/^agent-/, ''),
    parentSessionId,
    agentType: meta.agentType || null,
    model: meta.model || null,
    summary: summary.slice(0, 120),
    finished: typeof meta.finished === 'boolean' ? meta.finished : null,
    ...(edges ? span(edges) : { startedAt: null, lastEntryAt: null }),
    messageCount: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheCreationTokens: 0,
    cacheReadTokens: 0,
  };
}

// A child whose task is known from its metadata needs no transcript read; its
// times are the file's own.
function fileTimes(filePath) {
  const stat = fs.statSync(filePath);
  return { startedAt: stat.birthtime.toISOString(), lastEntryAt: stat.mtime.toISOString() };
}

function readOmpChild(filePath, parentSessionId) {
  const edges = readEdges(filePath);
  if (!edges) return null;
  // The child names its parent file; only index it under that parent.
  if (![...edges.head, ...edges.tail].some(entry => entry.type === 'session' && entry.parentSession)) return null;
  let summary = firstUserText(edges.head);
  if (summary.startsWith(OMP_TASK_PREFIX)) summary = summary.slice(OMP_TASK_PREFIX.length).trim();
  if (!summary) return null;
  return {
    agentId: path.basename(filePath, '.jsonl'),
    parentSessionId,
    agentType: null,
    model: null,
    summary: summary.slice(0, 120),
    finished: null,
    ...span(edges),
    messageCount: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheCreationTokens: 0,
    cacheReadTokens: 0,
  };
}

function readChildTranscript(filePath, runtimeId, parentSessionId) {
  if (runtimeId === 'omp' || runtimeId === 'pi') return readOmpChild(filePath, parentSessionId);
  return readClaudeChild(filePath, parentSessionId);
}

module.exports = { readChildTranscript, OMP_TASK_PREFIX };
