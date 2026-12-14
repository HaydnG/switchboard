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
  // A reader within this distance of the end counts as reading the newest
  // messages, so the next open shows whatever has arrived since.
  const AT_BOTTOM_PX = 4;

  function createScrollMemory() {
    return new Map();
  }

  // scrollTop, clientHeight and scrollHeight describe the viewer when it is
  // closed. At the bottom there is nothing to resume, so any earlier saved
  // position is dropped.
  function rememberScroll(memory, sessionId, { scrollTop, clientHeight, scrollHeight }) {
    if (!memory || !sessionId) return;
    if (scrollTop + clientHeight >= scrollHeight - AT_BOTTOM_PX) {
      memory.delete(sessionId);
      return;
    }
    memory.delete(sessionId);
    memory.set(sessionId, scrollTop);
    if (memory.size > MAX_REMEMBERED) {
      memory.delete(memory.keys().next().value);
    }
  }

  // A session opened for the first time, or left at its newest messages, has
  // no saved position.
  function recallScroll(memory, sessionId) {
    return memory?.has(sessionId) ? memory.get(sessionId) : null;
  }

  return { createScrollMemory, rememberScroll, recallScroll };
});
