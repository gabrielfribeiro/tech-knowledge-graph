'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { SqliteGraphStore } = require('../core/store/sqlite-store');
const { initTenant } = require('../core/tenant');
const { syncMarkdownToStore } = require('../core/sync');
const { importGraphJson } = require('../scripts/import-graph-json');
const { compileGraph } = require('../skills/knowledge-governance/scripts/compile-graph');
const { exportForTeams, sanitizeFilename } = require('../skills/knowledge-governance/scripts/export-for-teams');

function createTempWorkspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-core-test-'));
  const kbDir = path.join(root, 'knowledge-base');
  const dbPath = path.join(root, '.brain', 'graph.db');
  fs.mkdirSync(kbDir, { recursive: true });
  return { root, kbDir, dbPath };
}

function writeFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function cleanup(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

test('coexistence of same slug in different tenants without false conflict', () => {
  const { root, kbDir, dbPath } = createTempWorkspace();
  const store = new SqliteGraphStore(dbPath).init();
  try {
    initTenant('cobranca', { kbDir, name: 'Cobrança' });
    initTenant('contratacao', { kbDir, name: 'Contratação' });

    writeFile(
      path.join(kbDir, 'tenants/cobranca/rules/rule-juros.md'),
      `---
id: rule-juros
type: rule
title: "Juros de Mora na Cobrança"
dominio: cobranca
status: active
source_type: code
updated_at: 2026-12-27
anchors:
  - "concept:cobranca/juros-mora"
tags: [juros, mora, cobranca]
---

# Juros de Mora na Cobrança
Calcula 1% ao mês pro-rata die sobre parcelas em atraso.
`
    );

    writeFile(
      path.join(kbDir, 'tenants/contratacao/rules/rule-juros.md'),
      `---
id: rule-juros
type: rule
title: "Juros de Contrato na Contratação"
dominio: contratacao
status: active
source_type: manual
updated_at: 2026-12-27
anchors:
  - "concept:contratacao/juros-contrato"
tags: [juros, contrato, contratacao]
---

# Juros de Contrato na Contratação
Taxa nominal aplicada no ato da contratação do empréstimo.
`
    );

    const syncRes = syncMarkdownToStore({ kbDir, repoRoot: root, store });
    assert.equal(syncRes.totalFiles, 4); // 2 teams + 2 rules

    const ambiguous = store.resolveNodeId('rule-juros');
    assert.equal(ambiguous.ambiguous, true);
    assert.deepEqual(ambiguous.candidates.sort(), ['cobranca:rule-juros', 'contratacao:rule-juros']);

    const cobrancaRes = store.resolveNodeId('rule-juros', 'cobranca');
    assert.equal(cobrancaRes.ambiguous, false);
    assert.equal(cobrancaRes.id, 'cobranca:rule-juros');

    const conflicts = store.listConflicts();
    assert.equal(conflicts.length, 0, 'Same slug with different business anchors must NOT conflict');
  } finally {
    store.close();
    cleanup(root);
  }
});

test('semantic conflict detected when two active normative nodes share same anchor (juro do cartao) and resolved when superseded', () => {
  const { root, kbDir, dbPath } = createTempWorkspace();
  const store = new SqliteGraphStore(dbPath).init();
  try {
    initTenant('cobranca', { kbDir, name: 'Cobrança' });
    initTenant('contratacao', { kbDir, name: 'Contratação' });

    const cobRulePath = path.join(kbDir, 'tenants/cobranca/rules/rule-juros-cartao.md');
    writeFile(
      cobRulePath,
      `---
id: rule-juros-cartao
type: rule
title: "Juros do Cartão (Cobrança / Código)"
dominio: cartao
status: active
source_type: code
updated_at: 2026-12-27
anchors:
  - "concept:cartao/juros-rotativo"
---

Cobra 12% no rotativo segundo o código legado.
`
    );

    writeFile(
      path.join(kbDir, 'tenants/contratacao/rules/rule-juros-cartao.md'),
      `---
id: rule-juros-cartao
type: rule
title: "Juros do Cartão (Contratação / Reunião)"
dominio: cartao
status: active
source_type: meeting
updated_at: 2026-12-27
anchors:
  - "concept:cartao/juros-rotativo"
---

Cobra 9.5% no rotativo conforme decisão comercial.
`
    );

    syncMarkdownToStore({ kbDir, repoRoot: root, store });

    const conflicts = store.listConflicts();
    assert.equal(conflicts.length, 1);
    assert.equal(conflicts[0].kind, 'shared_anchor_conflict');
    assert.equal(conflicts[0].anchor, 'concept:cartao/juros-rotativo');
    assert.equal(conflicts[0].nodes.length, 2);

    // Superseding one rule clears the conflict
    writeFile(
      cobRulePath,
      `---
id: rule-juros-cartao
type: rule
title: "Juros do Cartão (Cobrança / Código)"
dominio: cartao
status: superseded
source_type: code
updated_at: 2026-12-27
anchors:
  - "concept:cartao/juros-rotativo"
---

Substituída pela decisão comercial.
`
    );

    syncMarkdownToStore({ kbDir, repoRoot: root, store });
    assert.equal(store.listConflicts().length, 0);
  } finally {
    store.close();
    cleanup(root);
  }
});

test('explicit conflicts_with relation is surfaced by listConflicts', () => {
  const { root, kbDir, dbPath } = createTempWorkspace();
  const store = new SqliteGraphStore(dbPath).init();
  try {
    initTenant('cobranca', { kbDir, name: 'Cobrança' });

    writeFile(
      path.join(kbDir, 'tenants/cobranca/rules/rule-desconto-oficial.md'),
      `---
id: rule-desconto-oficial
type: rule
title: "Desconto Oficial"
status: active
source_type: manual
updated_at: 2026-12-27
conflicts_with:
  - "[[dec-desconto-codigo]]"
---

Desconto máximo de 10%.
`
    );

    writeFile(
      path.join(kbDir, 'tenants/cobranca/decisions/dec-desconto-codigo.md'),
      `---
id: dec-desconto-codigo
type: decision
title: "Desconto no Código"
status: active
source_type: code
updated_at: 2026-12-27
---

Código aplica até 15% para VIP.
`
    );

    syncMarkdownToStore({ kbDir, repoRoot: root, store });
    const conflicts = store.listConflicts();
    assert.equal(conflicts.length, 1);
    assert.equal(conflicts[0].kind, 'explicit_conflict');
  } finally {
    store.close();
    cleanup(root);
  }
});

test('cross-tenant federation connects teams via shared table anchor (Company Brain)', () => {
  const { root, kbDir, dbPath } = createTempWorkspace();
  const store = new SqliteGraphStore(dbPath).init();
  try {
    initTenant('cobranca', { kbDir, name: 'Cobrança' });
    initTenant('pagamentos', { kbDir, name: 'Pagamentos' });

    writeFile(
      path.join(kbDir, 'tenants/cobranca/tables/table-parcelas.md'),
      `---
id: table-parcelas
type: table
title: "Tabela TB_PARCELAS"
database: oracle
schema: cob
service_owner: "[[proj-motor-cobranca]]"
updated_at: 2026-12-27
anchors:
  - "db:oracle/cob.tb_parcelas"
---

Armazena parcelas em aberto.
`
    );

    writeFile(
      path.join(kbDir, 'tenants/cobranca/projects/proj-motor-cobranca.md'),
      `---
id: proj-motor-cobranca
type: project
title: "Motor de Cobrança"
owned_by_team: "[[team-cobranca]]"
updated_at: 2026-12-27
---

Serviço principal de cobrança.
`
    );

    writeFile(
      path.join(kbDir, 'tenants/pagamentos/projects/proj-pix.md'),
      `---
id: proj-pix
type: project
title: "Liquidação PIX"
owned_by_team: "[[team-pagamentos]]"
updated_at: 2026-12-27
anchors:
  - "db:oracle/cob.tb_parcelas"
---

Baixa parcelas pagas via PIX.
`
    );

    syncMarkdownToStore({ kbDir, repoRoot: root, store });

    const crossGraph = store.getSubgraph('cobranca:table-parcelas', { depth: 2, crossTenant: true });
    assert.ok(crossGraph.nodes.some(n => n.id === 'pagamentos:proj-pix'), 'Should reach pagamentos:proj-pix via shared anchor');
    assert.ok(crossGraph.cross_tenant_connections.length >= 1);

    const isolatedGraph = store.getSubgraph('cobranca:table-parcelas', { depth: 2, crossTenant: false });
    assert.ok(!isolatedGraph.nodes.some(n => n.id === 'pagamentos:proj-pix'), 'Should stay isolated when crossTenant=false');
  } finally {
    store.close();
    cleanup(root);
  }
});

test('FTS5 search handles Portuguese diacritics and special characters safely', () => {
  const { root, kbDir, dbPath } = createTempWorkspace();
  const store = new SqliteGraphStore(dbPath).init();
  try {
    initTenant('cobranca', { kbDir, name: 'Cobrança' });
    writeFile(
      path.join(kbDir, 'tenants/cobranca/rules/rule-liquidacao.md'),
      `---
id: rule-liquidacao
type: rule
title: "Liquidação de Cobrança Bancária"
status: active
updated_at: 2026-12-27
anchors:
  - "db:oracle/cob.tb_parcelas"
tags: [liquidação, cobrança]
---

Regras de liquidação e conciliação bancária.
`
    );

    syncMarkdownToStore({ kbDir, repoRoot: root, store });

    const hitNoAccent = store.search('cobranca liquidacao');
    assert.ok(hitNoAccent.some(r => r.id === 'cobranca:rule-liquidacao'));

    const hitAnchor = store.search('db:oracle/cob.tb_parcelas');
    assert.ok(hitAnchor.some(r => r.id === 'cobranca:rule-liquidacao'));

    const hitSlug = store.search('rule-liquidacao');
    assert.ok(hitSlug.some(r => r.id === 'cobranca:rule-liquidacao'));
  } finally {
    store.close();
    cleanup(root);
  }
});

test('whoKnows returns people (expert_in) and teams (owned_by_team)', () => {
  const { root, kbDir, dbPath } = createTempWorkspace();
  const store = new SqliteGraphStore(dbPath).init();
  try {
    initTenant('cobranca', { kbDir, name: 'Cobrança' });

    writeFile(
      path.join(kbDir, 'tenants/cobranca/projects/proj-boleto.md'),
      `---
id: proj-boleto
type: project
title: "API de Boletos"
owned_by_team: "[[team-cobranca]]"
updated_at: 2026-12-27
---

Emissão e registro de boletos.
`
    );

    writeFile(
      path.join(kbDir, 'shared/people/person-gabriel.md'),
      `---
id: person-gabriel
type: person
title: "Gabriel Ribeiro"
role: "Tech Lead"
email: "gabriel@empresa.com"
team: "[[team-cobranca]]"
expert_in:
  - "[[proj-boleto]]"
updated_at: 2026-12-27
---

Especialista no fluxo de boletos.
`
    );

    syncMarkdownToStore({ kbDir, repoRoot: root, store });
    const result = store.whoKnows('boletos');
    assert.ok(result.people.some(p => p.id === 'person-gabriel'));
    assert.ok(result.teams.some(t => t.id === 'team-cobranca'));
  } finally {
    store.close();
    cleanup(root);
  }
});

test('incremental sync only updates changed files and removes deleted files', () => {
  const { root, kbDir, dbPath } = createTempWorkspace();
  const store = new SqliteGraphStore(dbPath).init();
  try {
    initTenant('cobranca', { kbDir, name: 'Cobrança' });
    const ruleFile = path.join(kbDir, 'tenants/cobranca/rules/rule-a.md');
    writeFile(
      ruleFile,
      `---
id: rule-a
type: rule
title: "Regra A v1"
updated_at: 2026-12-27
---

Versão 1.
`
    );

    const r1 = syncMarkdownToStore({ kbDir, repoRoot: root, store });
    assert.equal(r1.added, 2); // team-cobranca + rule-a
    assert.equal(r1.updated, 0);

    const r2 = syncMarkdownToStore({ kbDir, repoRoot: root, store });
    assert.equal(r2.added, 0);
    assert.equal(r2.updated, 0);
    assert.equal(r2.unchanged, 2);

    writeFile(
      ruleFile,
      `---
id: rule-a
type: rule
title: "Regra A v2"
updated_at: 2026-12-27
---

Versão 2.
`
    );
    const r3 = syncMarkdownToStore({ kbDir, repoRoot: root, store });
    assert.equal(r3.added, 0);
    assert.equal(r3.updated, 1);
    assert.equal(r3.unchanged, 1);

    fs.rmSync(ruleFile);
    const r4 = syncMarkdownToStore({ kbDir, repoRoot: root, store });
    assert.equal(r4.removed, 1);
    assert.equal(store.getNode('cobranca:rule-a'), null);
  } finally {
    store.close();
    cleanup(root);
  }
});

test('importGraphJson handles 2000-node legacy graph-index.json quickly and supports --materialize-md', () => {
  const { root, kbDir, dbPath } = createTempWorkspace();
  try {
    // 1. Build synthetic 2000-node, ~6000-edge legacy graph-index.json
    const nodes = {};
    const edges = [];
    for (let i = 0; i < 2000; i++) {
      const kind = i % 5 === 0 ? 'project' : i % 5 === 1 ? 'rule' : i % 5 === 2 ? 'table' : i % 5 === 3 ? 'query' : 'process';
      const prefix = kind === 'project' ? 'proj-' : kind === 'rule' ? 'rule-' : kind === 'table' ? 'table-' : kind === 'query' ? 'qry-' : 'proc-';
      const id = `${prefix}item-${i}`;
      nodes[id] = {
        id,
        type: kind,
        title: `Item ${i} ${i === 1337 ? 'Cobrança Especial Cartão' : kind}`,
        path: `knowledge-base/${kind}s/${id}.md`,
        updated_at: '2026-12-27',
        tags: ['legacy', kind],
        metadata: kind === 'table' ? { database: 'oracle', schema: 'cob' } : {},
      };
      if (i > 0) {
        edges.push({ source: id, target: `proj-item-${Math.floor((i - 1) / 5) * 5}`, relation: 'belongs_to' });
      }
      if (i > 2) {
        edges.push({ source: id, target: `${nodes[Object.keys(nodes)[i - 2]].id}`, relation: 'references' });
      }
      if (i > 5) {
        edges.push({ source: id, target: `table-item-${(Math.floor(i / 5) * 5 + 2) % 2000}`, relation: 'reads_from_table' });
      }
    }

    const legacyJsonPath = path.join(root, 'graph-index.json');
    fs.writeFileSync(legacyJsonPath, JSON.stringify({ metadata: { total_nodes: 2000 }, nodes, edges }), 'utf8');

    const res = importGraphJson({
      jsonPath: legacyJsonPath,
      tenant: 'cobranca',
      dbPath,
      kbDir,
    });

    assert.equal(res.nodes_imported, 2000);
    assert.ok(res.edges_imported >= 4000);
    assert.ok(res.duration_ms < 5000, `Expected < 5000ms for 2000 nodes, got ${res.duration_ms}ms`);

    const store = new SqliteGraphStore(dbPath).init();
    try {
      const hits = store.search('cobranca especial cartao');
      assert.ok(hits.some(h => h.id === 'cobranca:table-item-1337'));
      const sg = store.getSubgraph('cobranca:proj-item-0', { depth: 2 });
      assert.ok(sg.nodes.length >= 2);
    } finally {
      store.close();
    }

    // 2. Test --materialize-md on a small graph
    const miniJsonPath = path.join(root, 'mini-graph.json');
    const miniDbPath = path.join(root, '.brain', 'mini.db');
    fs.writeFileSync(miniJsonPath, JSON.stringify({
      nodes: {
        'proj-demo': { id: 'proj-demo', type: 'project', title: 'Demo Service', path: 'knowledge-base/projects/proj-demo.md', tags: ['demo'], metadata: { repositorio: 'https://dev.azure.com/org/proj/_git/demo' } },
      },
      edges: [],
    }), 'utf8');

    const matRes = importGraphJson({
      jsonPath: miniJsonPath,
      tenant: 'pagamentos',
      dbPath: miniDbPath,
      kbDir,
      materializeMd: true,
    });
    assert.equal(matRes.markdown_files_materialized, 1);
    assert.ok(fs.existsSync(path.join(kbDir, 'tenants/pagamentos/projects/proj-demo.md')));
  } finally {
    cleanup(root);
  }
});

test('exportGraphSnapshot filters by tenant and returns full metadata, nodes, and edges', () => {
  const { root, kbDir, dbPath } = createTempWorkspace();
  const store = new SqliteGraphStore(dbPath).init();
  try {
    initTenant('cobranca', { kbDir, name: 'Cobrança' });
    initTenant('pagamentos', { kbDir, name: 'Pagamentos' });

    writeFile(
      path.join(kbDir, 'tenants/cobranca/rules/rule-juros.md'),
      `---
id: rule-juros
type: rule
title: "Juros Cobrança"
dominio: cobranca
updated_at: 2026-12-27
anchors:
  - "db:oracle/cob.tb_parcelas"
---

Regra de juros da cobrança.
`
    );

    writeFile(
      path.join(kbDir, 'tenants/pagamentos/projects/proj-pix.md'),
      `---
id: proj-pix
type: project
title: "Motor PIX"
updated_at: 2026-12-27
anchors:
  - "db:oracle/cob.tb_parcelas"
---

Motor PIX.
`
    );

    syncMarkdownToStore({ kbDir, repoRoot: root, store });

    const fullSnap = store.exportGraphSnapshot();
    assert.equal(fullSnap.metadata.total_nodes, 4); // 2 teams + rule + proj
    assert.ok(fullSnap.nodes['cobranca:rule-juros']);
    assert.ok(fullSnap.nodes['pagamentos:proj-pix']);
    assert.ok(fullSnap.edges.some(e => e.relation === 'shares_anchor' && e.origin === 'anchor'));

    const cobSnap = store.exportGraphSnapshot({ tenant: 'cobranca' });
    assert.equal(cobSnap.metadata.total_nodes, 1);
    assert.ok(cobSnap.nodes['cobranca:rule-juros']);
    assert.equal(cobSnap.nodes['pagamentos:proj-pix'], undefined);
  } finally {
    store.close();
    cleanup(root);
  }
});

test('compileGraph and exportForTeams work purely via SQLite without creating graph-index.json and sanitize colons for Windows', () => {
  const { root, kbDir, dbPath } = createTempWorkspace();
  const outDir = path.join(root, 'dist', 'teams');
  try {
    initTenant('cobranca', { kbDir, name: 'Cobrança' });
    writeFile(
      path.join(kbDir, 'tenants/cobranca/rules/rule-juros.md'),
      `---
id: rule-juros
type: rule
title: "Juros de Mora"
dominio: cobranca
updated_at: 2026-12-27
---

Calcula juros de mora.
`
    );

    const { stats } = compileGraph({ repoRoot: root, kbDir, dbPath });
    assert.equal(stats.total_nodes, 2); // team-cobranca + cobranca:rule-juros
    assert.equal(fs.existsSync(path.join(kbDir, 'graph-index.json')), false, 'Must NOT create graph-index.json');

    const exp = exportForTeams({ repoRoot: root, kbDir, dbPath, outDir, quiet: true });
    assert.equal(exp.totalNodes, 2);
    assert.equal(sanitizeFilename('cobranca:rule-juros'), 'cobranca__rule-juros');
    assert.ok(fs.existsSync(path.join(outDir, 'regras', 'cobranca__rule-juros.md')));
    assert.ok(fs.existsSync(path.join(outDir, 'times', 'team-cobranca.md')));
  } finally {
    cleanup(root);
  }
});
