(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    Object.assign(root, factory());
  }
})(typeof window !== 'undefined' ? window : globalThis, function () {
  // A pin is a boolean per project path, so a path is pinned at most once.
  function togglePinnedProject(pinned, projectPath) {
    const next = new Set(pinned || []);
    if (next.has(projectPath)) next.delete(projectPath);
    else next.add(projectPath);
    return [...next];
  }

  function isProjectPinned(pinned, projectPath) {
    return Array.isArray(pinned) && pinned.includes(projectPath);
  }

  // Pinned projects first, in the order they were pinned; the rest keep the
  // order they were given.
  function orderProjectsByPin(projects, pinned) {
    const pinRank = new Map((pinned || []).map((projectPath, index) => [projectPath, index]));
    return projects.map((project, index) => ({ project, index }))
      .sort((a, b) => {
        const aRank = pinRank.has(a.project.projectPath) ? pinRank.get(a.project.projectPath) : Infinity;
        const bRank = pinRank.has(b.project.projectPath) ? pinRank.get(b.project.projectPath) : Infinity;
        if (aRank !== bRank) return aRank - bRank;
        return a.index - b.index;
      })
      .map(entry => entry.project);
  }

  return { togglePinnedProject, isProjectPinned, orderProjectsByPin };
});
