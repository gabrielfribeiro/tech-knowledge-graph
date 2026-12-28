'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { SqliteGraphStore } = require('../core/store/sqlite-store');
const { initTenant } = require('../core/tenant');
const { syncMarkdownToStore } = require('../core/sync');
const { recordDecision, recordObservation } = require('../core/writer');
const { evaluateNoise } = require('../core/ingestion/noise-gate');
const { ingestSignal } = require('../core/ingestion/pipeline');
const { TranscriptDropConnector } = require('../core/connectors/transcript-drop');
const { generateDigest } = require('../core/digest');

function createTempWorkspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-part2-test-'));
  const kbDir = path.join(root, 'knowledge-base');
  const dbPath = path.join(root, '.brain', 'graph.db');
  const inboxDir = path.join(root, 'inbox', 'cobranca');
  fs.mkdirSync(kbDir, { recursive: true });
  fs.mkdirSync(inboxDir, { recursive: true });
  return { root, kbDir, dbPath, inboxDir };
}

function cleanup(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

test('noise gate drops trivial chat and passes durable technical/business content', () => {
  const trivial = evaluateNoise({ raw_content: 'Bom dia pessoal, vou almoçar e já volto kk valeu' });
  assert.equal(trivial.pass, false);

  const real = evaluateNoise({ raw_content: 'Decidimos reduzir o limite de retentativas de cobrança de 5 para 3 tentativas em TB_PARCELAS.' });
  assert.equal(real.pass, true);
  assert.ok(real.score > 0);
});

test('TranscriptDropConnector ingests Teams VTT transcript, records ledger + jsonl, and is idempotent', () => {
  const { root, kbDir, dbPath, inboxDir } = createTempWorkspace();
  const store = new SqliteGraphStore(dbPath).init();
  try {
    initTenant('cobranca', { kbDir, name: 'Cobrança', parentGroup: 'credito' });

    const vttContent = `WEBVTT

00:00:01.000 --> 00:00:05.000
<v Gabriel Ribeiro>Bom dia pessoal, vamos falar sobre a regra de juros do cartão.</v>

00:00:06.000 --> 00:00:12.000
<v Maria Silva>Decidimos ajustar a taxa de juros do cartão rotativo para 9,5% na TB_PARCELAS (concept:cartao/juros-rotativo) ticket COB-412.</v>
`;

    const vttFile = path.join(inboxDir, 'refinamento-cobranca.vtt');
    fs.writeFileSync(vttFile, vttContent, 'utf8');

    const connector = new TranscriptDropConnector();
    const run1 = connector.run({ tenant: 'cobranca', store, kbDir, repoRoot: root, config: { inboxDir } });

    assert.equal(run1.fetched, 1);
    assert.equal(run1.ingested, 1);
    assert.equal(run1.skipped_duplicate, 0);
    assert.ok(run1.affected_nodes.length >= 1);

    const createdId = run1.affected_nodes[0];
    const node = store.getNode(createdId);
    assert.ok(node);
    assert.equal(node.type, 'decision');
    assert.equal(node.source_type, 'meeting');
    assert.ok(node.anchors.includes('concept:cartao/juros-rotativo'));
    assert.ok(node.anchors.includes('jira:cob-412'));
    assert.ok(node.anchors.includes('db:table/tb_parcelas'));

    // Check Transaction Ledger row & JSONL file
    const ledgerRows = store.queryLedger({ tenant: 'cobranca' });
    assert.equal(ledgerRows.length, 1);
    assert.equal(ledgerRows[0].source_id, 'drop:refinamento-cobranca.vtt');
    assert.ok(ledgerRows[0].actor.includes('Gabriel Ribeiro'));
    assert.ok(ledgerRows[0].actor.includes('Maria Silva'));
    assert.ok(fs.existsSync(path.join(kbDir, 'tenants/cobranca/ledger/transactions.jsonl')));

    // Idempotency: running again with unchanged file skips it
    const run2 = connector.run({ tenant: 'cobranca', store, kbDir, repoRoot: root, config: { inboxDir } });
    assert.equal(run2.ingested, 0);
    assert.equal(run2.skipped_duplicate, 1);
  } finally {
    store.close();
    cleanup(root);
  }
});

test('re-ingesting updated source_id keeps single ledger row with embedded history', () => {
  const { root, kbDir, dbPath } = createTempWorkspace();
  const store = new SqliteGraphStore(dbPath).init();
  try {
    initTenant('cobranca', { kbDir, name: 'Cobrança' });

    const r1 = ingestSignal({
      tenant: 'cobranca',
      source_type: 'teams',
      source_id: 'teams:thread-001',
      authors: ['Gabriel'],
      title: 'Thread Timeout API',
      raw_content: 'Observação sobre timeout elevado na API de boletos após deploy do COB-100.',
    }, { kbDir, repoRoot: root, store });
    assert.equal(r1.status, 'INGESTED');

    const r2 = ingestSignal({
      tenant: 'cobranca',
      source_type: 'teams',
      source_id: 'teams:thread-001',
      authors: ['Gabriel', 'Maria'],
      title: 'Thread Timeout API',
      raw_content: 'Atualização: causa raiz do timeout em COB-100 foi pool de conexões esgotado no banco Oracle.',
    }, { kbDir, repoRoot: root, store });
    assert.equal(r2.status, 'INGESTED');

    const rows = store.queryLedger({ tenant: 'cobranca' });
    assert.equal(rows.length, 1, 'Same source_id must remain a single ledger row');
    assert.equal(rows[0].history.length, 2, 'History must record both revisions');
    assert.equal(rows[0].history[0].event, 'created');
    assert.equal(rows[0].history[1].event, 'updated');
  } finally {
    store.close();
    cleanup(root);
  }
});

test('ingestion pipeline detects DRIFT against existing code rule with conflicting metric', () => {
  const { root, kbDir, dbPath } = createTempWorkspace();
  const store = new SqliteGraphStore(dbPath).init();
  try {
    initTenant('cobranca', { kbDir, name: 'Cobrança' });

    const ruleFile = path.join(kbDir, 'tenants/cobranca/rules/rule-juros-cartao.md');
    fs.mkdirSync(path.dirname(ruleFile), { recursive: true });
    fs.writeFileSync(ruleFile, `---
id: rule-juros-cartao
type: rule
title: "Juros do Cartão Rotativo"
status: active
source_type: code
dominio: cartao
updated_at: 2026-12-27
anchors:
  - "concept:cartao/juros-rotativo"
---

O código em produção aplica juros de 12% ao mês no rotativo do cartão.
`, 'utf8');

    syncMarkdownToStore({ kbDir, repoRoot: root, store });

    const res = ingestSignal({
      tenant: 'cobranca',
      source_type: 'meeting',
      source_id: 'meeting:2026-12-27-comite',
      authors: ['Maria Silva'],
      title: 'Comitê Cartão',
      raw_content: 'Decidimos que a taxa de juros do cartão rotativo deve ser 9,5% conforme concept:cartao/juros-rotativo.',
    }, { kbDir, repoRoot: root, store });

    assert.equal(res.status, 'INGESTED');
    assert.equal(res.actions[0].action, 'DRIFT');
    const conflicts = store.listConflicts({ tenant: 'cobranca' });
    assert.ok(conflicts.length >= 1);
    assert.ok(conflicts.some(c => c.kind === 'explicit_conflict' || c.anchor === 'concept:cartao/juros-rotativo'));
  } finally {
    store.close();
    cleanup(root);
  }
});

test('recordDecision with supersedes resolves previous node and clears conflict', () => {
  const { root, kbDir, dbPath } = createTempWorkspace();
  const store = new SqliteGraphStore(dbPath).init();
  try {
    initTenant('cobranca', { kbDir, name: 'Cobrança' });

    const d1 = recordDecision({
      tenant: 'cobranca',
      slug: 'dec-antiga-juros',
      title: 'Taxa Antiga de Juros',
      decision: 'Aplicar 12% no rotativo.',
      decidedBy: ['Gabriel'],
      anchors: ['concept:cartao/juros-rotativo'],
      kbDir,
      repoRoot: root,
      store,
    });

    const d2 = recordDecision({
      tenant: 'cobranca',
      slug: 'dec-nova-juros',
      title: 'Nova Taxa de Juros',
      decision: 'Aplicar 9.5% no rotativo.',
      decidedBy: ['Maria'],
      anchors: ['concept:cartao/juros-rotativo'],
      supersedes: [d1.decisionNode.canonicalId],
      kbDir,
      repoRoot: root,
      store,
    });

    const oldNode = store.getNode(d1.decisionNode.canonicalId);
    assert.equal(oldNode.status, 'superseded');
    assert.ok(oldNode.edges_out.some(e => e.relation === 'deprecated_by' && e.target_id === d2.decisionNode.canonicalId));
    assert.equal(store.listConflicts({ tenant: 'cobranca' }).length, 0);
  } finally {
    store.close();
    cleanup(root);
  }
});

test('recordObservation writes only to ledger and generateDigest builds summary markdown', () => {
  const { root, kbDir, dbPath } = createTempWorkspace();
  const store = new SqliteGraphStore(dbPath).init();
  try {
    initTenant('cobranca', { kbDir, name: 'Cobrança' });

    const obs = recordObservation({
      tenant: 'cobranca',
      summary: 'Fila de boletos reprocessada após lentidão no Oracle',
      detail: 'Causa: lock temporário na tabela TB_PARCELAS.',
      actor: 'Gabriel',
      sourceType: 'teams',
      anchors: ['db:table/tb_parcelas'],
      kbDir,
      repoRoot: root,
      store,
    });

    assert.ok(obs.ledgerEntry.entry_id);
    assert.equal(store.getStats({ tenant: 'cobranca' }).total_nodes, 0, 'Observation must not pollute graph nodes');
    assert.equal(store.getStats({ tenant: 'cobranca' }).ledger_entries, 1);

    recordDecision({
      tenant: 'cobranca',
      title: 'Aumentar pool de conexões',
      decision: 'Aumentar pool Oracle de 20 para 50 conexões.',
      decidedBy: ['Gabriel'],
      kbDir,
      repoRoot: root,
      store,
    });

    const digest = generateDigest({
      tenant: 'cobranca',
      days: 7,
      period: '2026-W52',
      write: true,
      kbDir,
      repoRoot: root,
      store,
    });

    assert.ok(fs.existsSync(digest.filePath));
    assert.ok(digest.markdown.includes('Fila de boletos reprocessada'));
    assert.ok(digest.markdown.includes('Aumentar pool de conexões'));
    assert.equal(digest.stats.total_transactions, 2);
  } finally {
    store.close();
    cleanup(root);
  }
});

test('atomicCommit commits only tool-managed files inside an isolated git repo', () => {
  const { root, kbDir, dbPath } = createTempWorkspace();
  const store = new SqliteGraphStore(dbPath).init();
  try {
    execFileSync('git', ['init'], { cwd: root, stdio: ['pipe', 'pipe', 'pipe'] });
    execFileSync('git', ['config', 'user.name', 'Test Bot'], { cwd: root, stdio: ['pipe', 'pipe', 'pipe'] });
    execFileSync('git', ['config', 'user.email', 'bot@example.com'], { cwd: root, stdio: ['pipe', 'pipe', 'pipe'] });

    // Unrelated dirty file that MUST NOT be included in atomic commit
    fs.writeFileSync(path.join(root, 'unrelated.txt'), 'do not commit me', 'utf8');

    const res = recordDecision({
      tenant: 'cobranca',
      slug: 'dec-atomic-test',
      title: 'Decisão com Commit Atômico',
      decision: 'Validar que somente arquivos desta ação vão para o commit.',
      decidedBy: ['Gabriel'],
      kbDir,
      repoRoot: root,
      store,
      autoCommit: true,
    });

    assert.equal(res.commit.committed, true);
    assert.ok(res.commit.commitHash);
    assert.ok(!res.commit.files.includes('unrelated.txt'));
    assert.ok(res.commit.files.some(f => f.endsWith('dec-atomic-test.md')));
    assert.ok(res.commit.files.some(f => f.endsWith('transactions.jsonl')));
  } finally {
    store.close();
    cleanup(root);
  }
});
