'use strict';

const path = require('path');
const { SqliteGraphStore } = require('../../../core/store/sqlite-store');
const { loadGraphFromSqlite } = require('../../../core/brain-loader');

const REPO_ROOT = path.resolve(__dirname, '../../../');
const KB_DIR = path.join(REPO_ROOT, 'knowledge-base');
const DB_PATH = path.join(REPO_ROOT, '.brain', 'graph.db');

function getArgValue(flag) {
  const idx = process.argv.indexOf(flag);
  if (idx !== -1 && idx + 1 < process.argv.length) return process.argv[idx + 1];
  return null;
}

function auditGaps(options = {}) {
  const repoRoot = options.repoRoot || REPO_ROOT;
  const kbDir = options.kbDir || KB_DIR;
  const dbPath = options.dbPath || DB_PATH;
  const tenant = options.tenant || null;

  const graph = loadGraphFromSqlite({ repoRoot, kbDir, dbPath, tenant, autoSync: true });
  const { nodes, edges } = graph;

  const store = new SqliteGraphStore(dbPath).init();
  let conflicts = [];
  try {
    conflicts = store.listConflicts({ tenant });
  } finally {
    store.close();
  }

  const inDegrees = {};
  const outDegrees = {};
  const edgesBySource = {};
  const edgesByTarget = {};

  for (const id of Object.keys(nodes)) {
    inDegrees[id] = 0;
    outDegrees[id] = 0;
    edgesBySource[id] = [];
    edgesByTarget[id] = [];
  }

  for (const edge of edges) {
    if (outDegrees[edge.source] !== undefined) outDegrees[edge.source]++;
    if (inDegrees[edge.target] !== undefined) inDegrees[edge.target]++;
    if (edgesBySource[edge.source]) edgesBySource[edge.source].push(edge);
    if (edgesByTarget[edge.target]) edgesByTarget[edge.target].push(edge);
  }

  const projectsWithoutRunbooks = [];
  const projectsWithoutQueries = [];
  const queriesWithoutRules = [];
  const rulesWithoutProjects = [];
  const tablesWithoutOwners = [];
  const adrsWithoutDecisions = [];
  const isolatedNodes = [];

  for (const [id, node] of Object.entries(nodes)) {
    if (inDegrees[id] === 0 && outDegrees[id] === 0) {
      isolatedNodes.push(node);
    }

    if (node.type === 'project') {
      const incoming = edgesByTarget[id] || [];
      const hasQuery = incoming.some(e => e.relation === 'belongs_to' && nodes[e.source]?.type === 'query');
      const hasProcess = incoming.some(e => nodes[e.source]?.type === 'process');
      if (!hasQuery) projectsWithoutQueries.push(node);
      if (!hasProcess) projectsWithoutRunbooks.push(node);
    }

    if (node.type === 'query') {
      const outgoing = edgesBySource[id] || [];
      const hasRule = outgoing.some(e => e.relation === 'implements_rule');
      if (!hasRule) queriesWithoutRules.push(node);
    }

    if (node.type === 'rule') {
      const outgoing = edgesBySource[id] || [];
      const incoming = edgesByTarget[id] || [];
      const hasProject =
        outgoing.some(e => (e.relation === 'belongs_to' || e.relation === 'related_to') && nodes[e.target]?.type === 'project') ||
        incoming.some(e => nodes[e.source]?.type === 'project');
      if (!hasProject) rulesWithoutProjects.push(node);
    }

    if (node.type === 'table') {
      const outgoing = edgesBySource[id] || [];
      const incoming = edgesByTarget[id] || [];
      const hasOwner = outgoing.some(e => e.relation === 'belongs_to') || incoming.some(e => e.relation === 'owns_table');
      if (!hasOwner) tablesWithoutOwners.push(node);
    }

    if (node.type === 'adr') {
      const outgoing = edgesBySource[id] || [];
      const hasDecision = outgoing.some(e => e.relation === 'decides_on' || e.relation === 'references');
      if (!hasDecision) adrsWithoutDecisions.push(node);
    }
  }

  return {
    summary: {
      totalNodes: Object.keys(nodes).length,
      totalEdges: edges.length,
      isolatedCount: isolatedNodes.length,
      projectsWithoutRunbooksCount: projectsWithoutRunbooks.length,
      projectsWithoutQueriesCount: projectsWithoutQueries.length,
      queriesWithoutRulesCount: queriesWithoutRules.length,
      tablesWithoutOwnersCount: tablesWithoutOwners.length,
      adrsWithoutDecisionsCount: adrsWithoutDecisions.length,
      conflictsCount: conflicts.length,
    },
    gaps: {
      isolatedNodes,
      projectsWithoutRunbooks,
      projectsWithoutQueries,
      queriesWithoutRules,
      rulesWithoutProjects,
      tablesWithoutOwners,
      adrsWithoutDecisions,
    },
    conflicts,
  };
}

module.exports = { auditGaps };

if (require.main === module) {
  const isJson = process.argv.includes('--json');
  const tenant = getArgValue('--tenant');
  const report = auditGaps({ tenant });

  if (isJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log('\n📊 Relatório de Governança e Lacunas Técnicas (Knowledge Debt)\n');
    console.log(`Total de Nós: ${report.summary.totalNodes} | Total de Conexões: ${report.summary.totalEdges} | Conflitos Ativos: ${report.summary.conflictsCount}`);
    console.log('------------------------------------------------------------');

    if (report.summary.totalNodes === 0) {
      console.log('A base de conhecimento ainda não possui nós cadastrados.');
      console.log('Use a skill knowledge-creator ou scripts/brain.js para adicionar os primeiros nós.\n');
      process.exit(0);
    }

    console.log(`\n1. Projetos sem Runbooks / Processos Mapeados (${report.gaps.projectsWithoutRunbooks.length}):`);
    if (report.gaps.projectsWithoutRunbooks.length === 0) console.log('   ✅ Todos os projetos possuem ao menos um runbook.');
    else report.gaps.projectsWithoutRunbooks.forEach(p => console.log(`   ⚠️  ${p.id} (${p.title})`));

    console.log(`\n2. Queries sem Regra de Negócio Associada (${report.gaps.queriesWithoutRules.length}):`);
    if (report.gaps.queriesWithoutRules.length === 0) console.log('   ✅ Todas as queries documentam a regra que implementam.');
    else report.gaps.queriesWithoutRules.forEach(q => console.log(`   ⚠️  ${q.id} (${q.title})`));

    console.log(`\n3. Tabelas sem Serviço Proprietário Mapeado (${report.gaps.tablesWithoutOwners.length}):`);
    if (report.gaps.tablesWithoutOwners.length === 0) console.log('   ✅ Todas as tabelas possuem um microsserviço proprietário definido.');
    else report.gaps.tablesWithoutOwners.forEach(t => console.log(`   ⚠️  ${t.id} (${t.title})`));

    console.log(`\n4. ADRs sem Impacto Registrado no Ecossistema (${report.gaps.adrsWithoutDecisions.length}):`);
    if (report.gaps.adrsWithoutDecisions.length === 0) console.log('   ✅ Todas as decisões arquiteturais estão vinculadas a serviços ou componentes.');
    else report.gaps.adrsWithoutDecisions.forEach(a => console.log(`   ⚠️  ${a.id} (${a.title})`));

    console.log(`\n5. Nós Isolados no Grafo (Sem nenhuma conexão) (${report.gaps.isolatedNodes.length}):`);
    if (report.gaps.isolatedNodes.length === 0) console.log('   ✅ Nenhum nó isolado encontrado.');
    else report.gaps.isolatedNodes.forEach(n => console.log(`   ⚠️  [${n.type}] ${n.id}`));

    console.log(`\n6. Conflitos / Drifts Semânticos Ativos (${report.conflicts.length}):`);
    if (report.conflicts.length === 0) console.log('   ✅ Nenhum conflito semântico detectado.');
    else report.conflicts.forEach(c => console.log(`   ⚠️  [${c.kind}] ${c.reason}`));

    console.log('\n------------------------------------------------------------\n');
  }
}
