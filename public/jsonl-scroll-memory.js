// Scroll positions of the message-history viewer, keyed by session, so a
// session reopens where the reader left it.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    Object.assign(root, factory());
  }
})(typeof window !== 'undefined' ? window : globalThis, function () {
  const MAX_REMEMBERED = 50;

  function createScrollMemory() {
    return new Map();
  }

  function rememberScroll(memory, sessionId, scrollTop) {
    if (!memory || !sessionId) return;
    memory.delete(sessionId);
    memory.set(sessionId, scrollTop);
    if (memory.size > MAX_REMEMBERED) {
      memory.delete(memory.keys().next().value);
    }
  }

  // A session opened for the first time has no saved position.
  function recallScroll(memory, sessionId) {
    return memory?.has(sessionId) ? memory.get(sessionId) : null;
  }

  return { createScrollMemory, rememberScroll, recallScroll, MAX_REMEMBERED };
});
