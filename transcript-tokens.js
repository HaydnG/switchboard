const fs = require('fs');
const readline = require('readline');

// Token totals for one transcript file, however large. The file is read line by
// line, so a transcript of tens of megabytes costs no more memory than one line.
async function countTranscriptFileTokens(filePath) {
  const totals = { inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0 };
  let messageCount = 0;
  const stream = fs.createReadStream(filePath, { encoding: 'utf8' });
  const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (!line.trim()) continue;
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      addUsage(totals, entry.usage);
      addUsage(totals, entry.message?.usage);
      const role = entry.message?.role;
      if (entry.type === 'user' || entry.type === 'assistant' || (entry.type === 'message' && (role === 'user' || role === 'assistant'))) {
        messageCount += 1;
      }
    }
  } finally {
    lines.close();
    stream.destroy();
  }
  return { ...totals, messageCount };
}

function addUsage(totals, usage) {
  if (!usage || typeof usage !== 'object') return;
  totals.inputTokens += Number(usage.input_tokens || usage.inputTokens || usage.input || 0);
  totals.outputTokens += Number(usage.output_tokens || usage.outputTokens || usage.output || 0);
  totals.cacheCreationTokens += Number(usage.cache_creation_input_tokens || usage.cacheCreationInputTokens || usage.cacheCreationTokens || 0);
  totals.cacheReadTokens += Number(usage.cache_read_input_tokens || usage.cacheReadInputTokens || usage.cacheReadTokens || 0);
}

module.exports = { countTranscriptFileTokens };
