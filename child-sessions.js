const fs = require('fs');
const path = require('path');
const {
  addUsageTotals,
  isUserMessage,
  isAssistantMessage,
  messageText,
} = require('./agent-runtimes/jsonl-utils');

// A subagent (helper agent spawned by a main session for one job) keeps its own
// transcript beside its parent. Claude stores it at
// <parent-session-id>/subagents/agent-<id>.jsonl with a sibling .meta.json;
// omp stores it as <parent file name>/<Name>.jsonl and records the parent file
// in the child's own "session" entry.

// omp opens every child's task with this wrapper line before the task itself.
const OMP_TASK_PREFIX = 'Complete assignment thoroughly:';

function readJsonFile(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function firstUserText(lines) {
  for (const entry of lines) {
    if (!isUserMessage(entry)) continue;
    const text = messageText(entry).trim();
    if (text) return text;
  }
  return '';
}

function readUsageAndCounts(lines) {
  const usageTotals = { inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0 };
  let messageCount = 0;
  let startedAt = null;
  let lastEntryAt = null;
  for (const entry of lines) {
    if (entry.timestamp) {
      const timestamp = new Date(entry.timestamp);
      if (!Number.isNaN(timestamp.getTime())) {
        const iso = timestamp.toISOString();
        if (!startedAt || timestamp < new Date(startedAt)) startedAt = iso;
        if (!lastEntryAt || timestamp > new Date(lastEntryAt)) lastEntryAt = iso;
      }
    }
    addUsageTotals(usageTotals, entry.usage);
    addUsageTotals(usageTotals, entry.message?.usage);
    if (isUserMessage(entry) || isAssistantMessage(entry)) messageCount++;
  }
  return { ...usageTotals, messageCount, startedAt, lastEntryAt };
}

function parseLines(content) {
  const lines = [];
  for (const line of content.split('\n')) {
    if (!line.trim()) continue;
    try { lines.push(JSON.parse(line)); } catch {}
  }
  return lines;
}

function readLines(filePath) {
  let content;
  try {
    content = fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
  return parseLines(content);
}

function readClaudeChild(filePath, parentSessionId) {
  const meta = readJsonFile(filePath.replace(/\.jsonl$/, '.meta.json')) || {};
  const lines = readLines(filePath);
  if (!lines) return null;
  const summary = meta.description || firstUserText(lines);
  if (!summary) return null;
  return {
    agentId: path.basename(filePath, '.jsonl').replace(/^agent-/, ''),
    parentSessionId,
    agentType: meta.agentType || null,
    model: meta.model || null,
    summary: summary.slice(0, 120),
    finished: meta.finished === true,
    ...readUsageAndCounts(lines),
  };
}

function readOmpChild(filePath, parentSessionId) {
  const lines = readLines(filePath);
  if (!lines) return null;
  // The child names its parent file; only index it under that parent.
  if (!lines.some(entry => entry.type === 'session' && entry.parentSession)) return null;
  let summary = firstUserText(lines);
  if (summary.startsWith(OMP_TASK_PREFIX)) summary = summary.slice(OMP_TASK_PREFIX.length).trim();
  if (!summary) return null;
  return {
    agentId: path.basename(filePath, '.jsonl'),
    parentSessionId,
    agentType: null,
    model: null,
    summary: summary.slice(0, 120),
    finished: null,
    ...readUsageAndCounts(lines),
  };
}

function readChildTranscript(filePath, runtimeId, parentSessionId) {
  if (runtimeId === 'omp' || runtimeId === 'pi') return readOmpChild(filePath, parentSessionId);
  return readClaudeChild(filePath, parentSessionId);
}

module.exports = { readChildTranscript, OMP_TASK_PREFIX };
