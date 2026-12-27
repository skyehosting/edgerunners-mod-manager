'use strict';
const fs = require('fs');
const path = require('path');

/** Remove `dir` and the folders above it, up to (not) `stopAt`, for as long as they are empty. */
function removeEmptyParents(dir, stopAt) {
  const stop = path.resolve(stopAt);
  let cur = path.resolve(dir);
  while (cur.startsWith(stop) && cur !== stop) {
    try {
      if (fs.readdirSync(cur).length) return;
      fs.rmdirSync(cur);
    } catch { return; }
    cur = path.dirname(cur);
  }
}

module.exports = { removeEmptyParents };
