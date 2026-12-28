'use strict';

const fs = require('fs');
const path = require('path');
const { SqliteGraphStore } = require('./store/sqlite-store');
const { syncMarkdownToStore, scanKnowledgeBaseFiles } = require('./sync');

function getDefaultPaths(repoRoot) {
  const root = repoRoot || path.resolve(__dirname, '..');
  return {
    repoRoot: root,
    kbDir: path.join(root, 'knowledge-base'),
    dbPath: path.join(root, '.brain', 'graph.db'),
  };
}

function loadGraphFromSqlite(options = {}) {
  const defaults = getDefaultPaths(options.repoRoot);
  const repoRoot = options.repoRoot || defaults.repoRoot;
  const kbDir = options.kbDir || defaults.kbDir;
  const dbPath = options.dbPath || defaults.dbPath;
  const tenant = options.tenant || null;
  const autoSync = options.autoSync !== false;

  const dbExisted = dbPath !== ':memory:' && fs.existsSync(dbPath);
  const store = new SqliteGraphStore(dbPath).init();

  try {
    if (autoSync) {
      const needsInitialSync = !dbExisted;
      let shouldSync = needsInitialSync;
      if (!shouldSync) {
        const total = store.db.prepare('SELECT COUNT(*) AS c FROM nodes').get().c;
        if (Number(total) === 0 && scanKnowledgeBaseFiles(kbDir).length > 0) {
          shouldSync = true;
        }
      }
      if (shouldSync) {
        syncMarkdownToStore({ kbDir, repoRoot, store });
      }
    }

    return store.exportGraphSnapshot({ tenant });
  } finally {
    store.close();
  }
}

module.exports = { getDefaultPaths, loadGraphFromSqlite };
