const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { countTranscriptFileTokens } = require('../transcript-tokens');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'switchboard-tokens-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const line = entry => JSON.stringify(entry) + '\n';

test('tokens are summed across every line of the transcript', async (t) => {
  const file = path.join(tempDir(t), 'child.jsonl');
  fs.writeFileSync(file, [
    { type: 'user', message: { role: 'user', content: 'first' } },
    { type: 'assistant', message: { role: 'assistant', usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 5 } } },
    { type: 'message', message: { role: 'assistant', usage: { inputTokens: 100, outputTokens: 200, cacheReadTokens: 50 } } },
    { type: 'system' },
  ].map(line).join(''));
  assert.deepEqual(await countTranscriptFileTokens(file), {
    inputTokens: 110, outputTokens: 220, cacheCreationTokens: 0, cacheReadTokens: 55, messageCount: 3,
  });
});

test('a line that is not valid JSON is skipped rather than failing the count', async (t) => {
  const file = path.join(tempDir(t), 'child.jsonl');
  fs.writeFileSync(file, line({ type: 'user', message: { role: 'user' } }) + '{not json}\n' + line({ type: 'assistant', message: { role: 'assistant', usage: { output_tokens: 7 } } }));
  const totals = await countTranscriptFileTokens(file);
  assert.equal(totals.outputTokens, 7);
  assert.equal(totals.messageCount, 2);
});

test('an empty transcript gives zero totals', async (t) => {
  const file = path.join(tempDir(t), 'child.jsonl');
  fs.writeFileSync(file, '');
  assert.deepEqual(await countTranscriptFileTokens(file), {
    inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0, messageCount: 0,
  });
});

test('a missing transcript rejects, so the caller can report it', async () => {
  await assert.rejects(countTranscriptFileTokens(path.join(os.tmpdir(), 'switchboard-no-such-transcript.jsonl')), /ENOENT/);
});

test('a large transcript is counted in full', async (t) => {
  const file = path.join(tempDir(t), 'child.jsonl');
  const lines = [];
  for (let i = 0; i < 5000; i++) {
    lines.push(line({ type: 'assistant', message: { role: 'assistant', usage: { input_tokens: 1, output_tokens: 2 } }, pad: 'x'.repeat(2000) }));
  }
  fs.writeFileSync(file, lines.join(''));
  const totals = await countTranscriptFileTokens(file);
  assert.equal(totals.inputTokens, 5000);
  assert.equal(totals.outputTokens, 10000);
  assert.equal(totals.messageCount, 5000);
});
