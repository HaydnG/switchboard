(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    Object.assign(root, factory());
  }
})(typeof window !== 'undefined' ? window : globalThis, function () {
  // The rows arrow keys move between, in the order they appear in the list.
  // Rows that are hidden (inside a collapsed section) have no height and are
  // left out. Rows scrolled out of view stay in, so moving up from the top
  // visible row scrolls to the row above instead of wrapping.
  function navigationRows(elements) {
    return [...elements].filter(el => el.getBoundingClientRect().height > 0);
  }

  // The row `step` places from `current`. Returns null at either end, so the
  // keys stop there instead of wrapping around.
  function rowAtOffset(rows, current, step) {
    const index = current ? rows.indexOf(current) : -1;
    if (index === -1) return step > 0 ? rows[0] || null : rows[rows.length - 1] || null;
    return rows[index + step] || null;
  }

  return { navigationRows, rowAtOffset };
});
