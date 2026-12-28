'use strict';

const path = require('path');
const { SqliteGraphStore } = require('../../../core/store/sqlite-store');
const { syncMarkdownToStore } = require('../../../core/sync');

const REPO_ROOT = path.resolve(__dirname, '../../../');
const KB_DIR = path.join(REPO_ROOT, 'knowledge-base');
const DB_PATH = path.join(REPO_ROOT, '.brain', 'graph.db');

function compileGraph(options = {}) {
  const repoRoot = options.repoRoot || REPO_ROOT;
  const kbDir = options.kbDir || KB_DIR;
  const dbPath = options.dbPath || DB_PATH;
  const force = Boolean(options.force);

  const store = new SqliteGraphStore(dbPath).init();
  try {
    const syncResult = syncMarkdownToStore({ kbDir, repoRoot, store, force });
    const stats = store.getStats();
    return { syncResult, stats };
  } finally {
    store.close();
  }
}

module.exports = { compileGraph };

if (require.main === module) {
  const force = process.argv.includes('--force');
  const { syncResult, stats } = compileGraph({ force });
  console.log(`\n🕸️ Grafo Sincronizado no SQLite com Sucesso! (${syncResult.durationMs}ms)`);
  console.log(`Banco: ${stats.db_path}`);
  console.log(`Arquivos: ${syncResult.totalFiles} (+${syncResult.added} novos | ~${syncResult.updated} atualizados | =${syncResult.unchanged} inalterados | -${syncResult.removed} removidos)`);
  console.log(`Total de Nós: ${stats.total_nodes}`);
  console.log(`Total de Arestas: ${stats.total_edges} (explícitas: ${stats.explicit_edges} | federadas: ${stats.federated_edges})`);
  console.log(`Conflitos Ativos: ${stats.active_conflicts}`);
  console.log('Por Tipo:', stats.counts_by_type);
  console.log('');
}
