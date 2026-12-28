'use strict';

const path = require('path');
const { SqliteGraphStore } = require('../core/store/sqlite-store');
const { initTenant } = require('../core/tenant');
const { syncMarkdownToStore } = require('../core/sync');
const { recordDecision, recordObservation } = require('../core/writer');
const { TranscriptDropConnector } = require('../core/connectors/transcript-drop');
const { generateDigest } = require('../core/digest');
const { importGraphJson } = require('./import-graph-json');

const REPO_ROOT = path.resolve(__dirname, '..');
const DEFAULT_KB_DIR = path.join(REPO_ROOT, 'knowledge-base');
const DEFAULT_DB_PATH = path.join(REPO_ROOT, '.brain', 'graph.db');

function getArgValue(args, flag) {
  const idx = args.indexOf(flag);
  if (idx !== -1 && idx + 1 < args.length) return args[idx + 1];
  return null;
}

function splitCsv(raw) {
  if (!raw) return [];
  return String(raw).split(',').map(s => s.trim()).filter(Boolean);
}

function getPositionalArgs(args, flagsWithValues) {
  const positionals = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (flagsWithValues.has(a)) {
      i++;
      continue;
    }
    if (a.startsWith('--')) continue;
    positionals.push(a);
  }
  return positionals;
}

function printUsage() {
  console.log(`
🧠 Brain Core v2 — CLI (Git + SQLite nativo + Ledger + Ingestão)

Uso:
  node scripts/brain.js <comando> [argumentos] [opções]

Comandos de Estrutura & Sync:
  tenant:init <slug> [--name "..."] [--desc "..."] [--group "..."]
  tenants [--json]
  sync [--force] [--json]
  import-json <graph-index.json> --tenant <slug> [--kb-root <dir>] [--materialize-md] [--dry-run] [--json]

Tools de Escrita Controlada (Schema-Valid + Ledger + Commit Opcional):
  observe --tenant <t> --summary "..." [--detail "..."] [--actor "..."] [--source-type manual|teams|meeting] [--source-url "..."] [--nodes "a,b"] [--anchors "a,b"] [--commit] [--json]
  decide --tenant <t> --title "..." --decision "..." [--context "..."] [--by "..."] [--anchors "a,b"] [--tags "a,b"] [--affects "a,b"] [--supersedes "a,b"] [--conflicts-with "a,b"] [--source-type manual|meeting|teams] [--source-ref "..."] [--commit] [--json]

Ingestão, Ledger & Digests:
  ingest --tenant <t> [--inbox <dir>] [--file <path>] [--dry-run] [--commit] [--json]
  ledger [--tenant <t>] [--kind <k>] [--since <iso>] [--limit N] [--json]
  digest [--tenant <t>] [--days N] [--period <label>] [--write] [--commit] [--json]

Consultas do Grafo:
  search <query> [--tenant <t>] [--type <tipo>] [--include-deprecated] [--limit N] [--json]
  get <id-ou-slug> [--tenant <t>] [--json]
  subgraph <id-ou-slug> [--tenant <t>] [--depth N] [--direction both|outgoing|incoming] [--no-cross-tenant] [--json]
  who-knows <assunto-ou-id> [--tenant <t>] [--json]
  anchor <ancora-ou-prefixo> [--json]
  conflicts [--tenant <t>] [--json]
  stats [--tenant <t>] [--json]

Opções globais:
  --db <caminho>       Caminho do SQLite (padrão: .brain/graph.db)
  --kb-dir <caminho>   Diretório da knowledge-base (padrão: knowledge-base/)
  --commit             Cria commit Git atômico apenas com os arquivos alterados
  --json               Saída em JSON puro
`);
}

function run() {
  const rawArgs = process.argv.slice(2);
  if (rawArgs.length === 0 || rawArgs.includes('--help') || rawArgs.includes('-h')) {
    printUsage();
    return;
  }

  const flagsWithValues = new Set([
    '--db', '--kb-dir', '--kb-root', '--tenant', '--type', '--limit',
    '--depth', '--direction', '--name', '--desc', '--group',
    '--summary', '--detail', '--actor', '--source-type', '--source-url', '--source-ref',
    '--nodes', '--anchors', '--title', '--decision', '--context', '--by', '--tags',
    '--affects', '--supersedes', '--conflicts-with', '--inbox', '--file',
    '--kind', '--since', '--days', '--period',
  ]);
  const isJson = rawArgs.includes('--json');
  const autoCommit = rawArgs.includes('--commit');
  const dbPath = getArgValue(rawArgs, '--db') || DEFAULT_DB_PATH;
  const kbDir = getArgValue(rawArgs, '--kb-dir') || DEFAULT_KB_DIR;
  const tenant = getArgValue(rawArgs, '--tenant');
  const positionals = getPositionalArgs(rawArgs, flagsWithValues);
  const cmd = positionals[0];

  if (cmd === 'tenant:init') {
    const slug = positionals[1];
    if (!slug) {
      console.error('Erro: informe o slug do tenant. Ex: node scripts/brain.js tenant:init cobranca --name "Cobrança"');
      process.exit(1);
    }
    const res = initTenant(slug, {
      kbDir,
      name: getArgValue(rawArgs, '--name') || undefined,
      description: getArgValue(rawArgs, '--desc') || undefined,
      parentGroup: getArgValue(rawArgs, '--group') || undefined,
    });
    if (isJson) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`\n✅ Tenant "${res.slug}" pronto!`);
      console.log(`   Pasta:    ${res.tenantDir}`);
      console.log(`   Manifest: ${res.manifestPath} (${res.manifestCreated ? 'criado' : 'já existia'})`);
      console.log(`   Time:     ${res.teamFilePath} (${res.teamNodeCreated ? 'criado' : 'já existia'})\n`);
    }
    return;
  }

  if (cmd === 'import-json') {
    const jsonPath = positionals[1];
    if (!jsonPath || !tenant) {
      console.error('Erro: informe o caminho do JSON e --tenant. Ex: node scripts/brain.js import-json graph-index.json --tenant cobranca');
      process.exit(1);
    }
    const res = importGraphJson({
      jsonPath,
      tenant,
      kbRoot: getArgValue(rawArgs, '--kb-root'),
      dbPath,
      kbDir,
      materializeMd: rawArgs.includes('--materialize-md'),
      dryRun: rawArgs.includes('--dry-run'),
    });
    if (isJson) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`\n${res.dry_run ? '🔎 DRY-RUN' : '✅ IMPORTAÇÃO CONCLUÍDA'} — Tenant: ${res.tenant}`);
      console.log(`   Nós: ${res.dry_run ? res.nodes_found : res.nodes_imported} | Arestas: ${res.dry_run ? res.edges_prepared : res.edges_imported}${res.dry_run ? '' : ` | Federadas: ${res.federated_edges}`} | Tempo: ${res.duration_ms}ms\n`);
    }
    return;
  }

  const store = new SqliteGraphStore(dbPath).init();
  try {
    if (cmd === 'sync') {
      const force = rawArgs.includes('--force');
      const res = syncMarkdownToStore({ kbDir, repoRoot: REPO_ROOT, store, force });
      if (isJson) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(`\n🧠 Sync Incremental Concluído (${res.durationMs}ms)`);
        console.log(`   Arquivos:   ${res.totalFiles} (+${res.added} novos | ~${res.updated} atualizados | =${res.unchanged} inalterados | -${res.removed} removidos)`);
        console.log(`   Tenants:    ${res.tenants.length > 0 ? res.tenants.join(', ') : '(nenhum)'}`);
        console.log(`   Arestas federadas (anchors): ${res.federatedEdges}\n`);
      }
      return;
    }

    if (cmd === 'observe') {
      const summary = getArgValue(rawArgs, '--summary') || positionals.slice(1).join(' ');
      if (!tenant || !summary) {
        console.error('Erro: informe --tenant e --summary. Ex: node scripts/brain.js observe --tenant cobranca --summary "..."');
        process.exit(1);
      }
      const res = recordObservation({
        tenant,
        summary,
        detail: getArgValue(rawArgs, '--detail') || '',
        actor: getArgValue(rawArgs, '--actor') || 'system',
        sourceType: getArgValue(rawArgs, '--source-type') || 'manual',
        sourceUrl: getArgValue(rawArgs, '--source-url') || null,
        relatedNodes: splitCsv(getArgValue(rawArgs, '--nodes')),
        anchors: splitCsv(getArgValue(rawArgs, '--anchors')),
        kbDir,
        repoRoot: REPO_ROOT,
        store,
        autoCommit,
      });
      if (isJson) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(`\n📝 Observação registrada no Ledger (${res.ledgerEntry.entry_id})`);
        console.log(`   Tenant: ${tenant} | Ator: ${res.ledgerEntry.actor}`);
        console.log(`   Resumo: ${res.ledgerEntry.summary}`);
        if (res.commit && res.commit.committed) console.log(`   Commit: ${res.commit.commitHash}`);
        console.log('');
      }
      return;
    }

    if (cmd === 'decide') {
      const title = getArgValue(rawArgs, '--title');
      const decision = getArgValue(rawArgs, '--decision') || title;
      if (!tenant || !title) {
        console.error('Erro: informe --tenant e --title. Ex: node scripts/brain.js decide --tenant cobranca --title "..." --decision "..."');
        process.exit(1);
      }
      const res = recordDecision({
        tenant,
        title,
        decision,
        context: getArgValue(rawArgs, '--context') || '',
        decidedBy: splitCsv(getArgValue(rawArgs, '--by')),
        anchors: splitCsv(getArgValue(rawArgs, '--anchors')),
        tags: splitCsv(getArgValue(rawArgs, '--tags')),
        affects: splitCsv(getArgValue(rawArgs, '--affects')),
        supersedes: splitCsv(getArgValue(rawArgs, '--supersedes')),
        conflictsWith: splitCsv(getArgValue(rawArgs, '--conflicts-with')),
        sourceType: getArgValue(rawArgs, '--source-type') || 'manual',
        sourceRef: getArgValue(rawArgs, '--source-ref') || null,
        kbDir,
        repoRoot: REPO_ROOT,
        store,
        autoCommit,
      });
      if (isJson) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(`\n✅ Decisão registrada: ${res.decisionNode.canonicalId}`);
        console.log(`   Arquivo: ${res.decisionNode.relPath}`);
        if (res.supersededNodes.length > 0) {
          console.log(`   Substituiu: ${res.supersededNodes.map(s => s.supersededId).join(', ')}`);
        }
        if (res.commit && res.commit.committed) console.log(`   Commit: ${res.commit.commitHash}`);
        console.log('');
      }
      return;
    }

    if (cmd === 'ingest') {
      if (!tenant) {
        console.error('Erro: informe --tenant. Ex: node scripts/brain.js ingest --tenant cobranca [--file reuniao.vtt] [--dry-run]');
        process.exit(1);
      }
      const singleFile = getArgValue(rawArgs, '--file');
      const inboxDir = getArgValue(rawArgs, '--inbox') || path.join(REPO_ROOT, 'inbox', tenant);
      const dryRun = rawArgs.includes('--dry-run');
      const connector = new TranscriptDropConnector();

      const res = connector.run({
        tenant,
        store,
        kbDir,
        repoRoot: REPO_ROOT,
        dryRun,
        autoCommit,
        config: { inboxDir, filePath: singleFile },
      });

      if (isJson) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(`\n${dryRun ? '🔎 SIMULAÇÃO (DRY-RUN)' : '📥 INGESTÃO CONCLUÍDA'} — ${res.connector_id} (tenant: ${tenant})`);
        console.log(`   Lidos: ${res.fetched} | Ingeridos: ${res.ingested} | Duplicados: ${res.skipped_duplicate} | Ruído: ${res.skipped_noise} | Drifts: ${res.drifts}`);
        if (res.affected_nodes.length > 0) {
          console.log(`   Nós afetados: ${res.affected_nodes.join(', ')}`);
        }
        for (const r of res.results) {
          console.log(`   - [${r.status}] ${r.source_id}${r.reason ? ` (${r.reason})` : ''}`);
          for (const a of r.actions || []) {
            console.log(`      • [${a.action}/${a.type}] ${a.node_id || a.target_id || ''} ${a.title}`);
          }
        }
        console.log('');
      }
      return;
    }

    if (cmd === 'ledger') {
      const rows = store.queryLedger({
        tenant,
        kind: getArgValue(rawArgs, '--kind'),
        sourceType: getArgValue(rawArgs, '--source-type'),
        since: getArgValue(rawArgs, '--since'),
        limit: Number(getArgValue(rawArgs, '--limit') || 30),
      });
      if (isJson) {
        console.log(JSON.stringify(rows, null, 2));
      } else {
        console.log(`\n📒 Transaction Ledger (${rows.length} registro(s)):\n`);
        for (const r of rows) {
          const histCount = r.history.length > 1 ? ` [rev:${r.history.length}]` : '';
          console.log(`   [${r.updated_at.slice(0, 16)}] [${r.tenant} | ${r.kind}/${r.source_type}]${histCount} ${r.summary} — ${r.actor}`);
          if (r.node_ids.length > 0) console.log(`      Nós: ${r.node_ids.join(', ')}`);
        }
        console.log('');
      }
      return;
    }

    if (cmd === 'digest') {
      const res = generateDigest({
        tenant,
        days: Number(getArgValue(rawArgs, '--days') || 7),
        period: getArgValue(rawArgs, '--period') || null,
        write: rawArgs.includes('--write'),
        kbDir,
        repoRoot: REPO_ROOT,
        store,
        autoCommit,
      });
      if (isJson) {
        console.log(JSON.stringify(res, null, 2));
      } else if (res.filePath) {
        console.log(`\n🗞️ Digest gerado: ${res.filePath}`);
        console.log(`   Transações: ${res.stats.total_transactions} | Decisões: ${res.stats.decisions} | Conflitos: ${res.stats.active_conflicts}`);
        if (res.commit && res.commit.committed) console.log(`   Commit: ${res.commit.commitHash}`);
        console.log('');
      } else {
        console.log('\n' + res.markdown + '\n');
      }
      return;
    }

    if (cmd === 'tenants') {
      const list = store.listTenants();
      if (isJson) {
        console.log(JSON.stringify(list, null, 2));
      } else {
        console.log(`\n🏢 Tenants cadastrados (${list.length}):`);
        for (const t of list) {
          console.log(`   - ${t.id} (${t.name}): ${t.node_count} nó(s)`);
        }
        console.log('');
      }
      return;
    }

    if (cmd === 'search') {
      const query = positionals.slice(1).join(' ');
      if (!query) {
        console.error('Erro: informe o termo de busca.');
        process.exit(1);
      }
      const results = store.search(query, {
        tenant,
        type: getArgValue(rawArgs, '--type'),
        includeDeprecated: rawArgs.includes('--include-deprecated'),
        limit: Number(getArgValue(rawArgs, '--limit') || 15),
      });
      if (isJson) {
        console.log(JSON.stringify(results, null, 2));
      } else {
        console.log(`\n🔎 Busca por "${query}" (${results.length} resultado(s)):\n`);
        for (const r of results) {
          console.log(`   [${r.tenant} | ${r.type}] ${r.id} — ${r.title}`);
          if (r.snippet) console.log(`      ${r.snippet.replace(/\r?\n/g, ' ')}`);
        }
        console.log('');
      }
      return;
    }

    if (cmd === 'get') {
      const id = positionals[1];
      if (!id) {
        console.error('Erro: informe o ID ou slug do nó.');
        process.exit(1);
      }
      const node = store.getNode(id, tenant);
      if (!node) {
        if (isJson) console.log(JSON.stringify(null));
        else console.log(`Nó não encontrado: "${id}"`);
        process.exit(1);
      }
      if (node.ambiguous) {
        if (isJson) console.log(JSON.stringify(node, null, 2));
        else console.log(`⚠️ ID ambíguo "${id}". Especifique o tenant:\n   - ${node.candidates.join('\n   - ')}`);
        process.exit(2);
      }
      if (isJson) {
        console.log(JSON.stringify(node, null, 2));
      } else {
        console.log(`\n📄 ${node.id} (${node.type} | status=${node.status} | origin=${node.source_type})`);
        console.log(`   Título:  ${node.title}`);
        if (node.path) console.log(`   Arquivo: ${node.path}`);
        if (node.anchors.length) console.log(`   Âncoras: ${node.anchors.join(', ')}`);
        console.log(`   Saída (${node.edges_out.length}) | Entrada (${node.edges_in.length})\n`);
        console.log(node.body);
        console.log('');
      }
      return;
    }

    if (cmd === 'subgraph') {
      const id = positionals[1];
      if (!id) {
        console.error('Erro: informe o ID ou slug do nó inicial.');
        process.exit(1);
      }
      const res = store.getSubgraph(id, {
        tenant,
        depth: Number(getArgValue(rawArgs, '--depth') || 2),
        direction: getArgValue(rawArgs, '--direction') || 'both',
        crossTenant: !rawArgs.includes('--no-cross-tenant'),
      });
      if (isJson) {
        console.log(JSON.stringify(res, null, 2));
      } else if (res.ambiguous) {
        console.log(`⚠️ ID ambíguo "${id}". Especifique o tenant:\n   - ${res.candidates.join('\n   - ')}`);
        process.exit(2);
      } else if (!res.root) {
        console.log(`Nó não encontrado: "${id}"`);
        process.exit(1);
      } else {
        console.log(`\n🕸️ Sub-grafo de ${res.root} (profundidade=${res.depth}): ${res.nodes.length} nós, ${res.edges.length} arestas, ${res.cross_tenant_connections.length} conexões cross-time\n`);
        for (const n of res.nodes) {
          console.log(`   [d=${n.depth}] [${n.tenant} | ${n.type}] ${n.id} — ${n.title}`);
        }
        if (res.cross_tenant_connections.length > 0) {
          console.log('\n   🔗 Conexões entre times:');
          for (const c of res.cross_tenant_connections) {
            console.log(`      ${c.source_id} --(${c.relation}${c.anchor_key ? `:${c.anchor_key}` : ''})--> ${c.target_id}`);
          }
        }
        console.log('');
      }
      return;
    }

    if (cmd === 'who-knows') {
      const topic = positionals.slice(1).join(' ');
      if (!topic) {
        console.error('Erro: informe o assunto ou ID do nó.');
        process.exit(1);
      }
      const res = store.whoKnows(topic, { tenant });
      if (isJson) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(`\n👥 Especialistas para "${topic}":`);
        console.log(`   Pessoas (${res.people.length}):`);
        for (const p of res.people) {
          const via = p.reasons.map(r => `${r.relation}:${r.node_id}`).join(', ');
          console.log(`      - ${p.name}${p.email ? ` <${p.email}>` : ''} [${via}]`);
        }
        console.log(`   Times (${res.teams.length}):`);
        for (const t of res.teams) {
          const via = t.reasons.map(r => `${r.relation}:${r.node_id}`).join(', ');
          console.log(`      - ${t.name} [${via}]`);
        }
        console.log('');
      }
      return;
    }

    if (cmd === 'anchor') {
      const anchorKey = positionals[1];
      if (!anchorKey) {
        console.error('Erro: informe a âncora ou prefixo (ex: db:oracle/cob.tb_parcelas).');
        process.exit(1);
      }
      const rows = store.findByAnchor(anchorKey);
      if (isJson) {
        console.log(JSON.stringify(rows, null, 2));
      } else {
        console.log(`\n⚓ Nós vinculados à âncora "${anchorKey}" (${rows.length}):\n`);
        for (const r of rows) {
          console.log(`   [${r.tenant} | ${r.type}] ${r.id} — ${r.title} (${r.anchor})`);
        }
        console.log('');
      }
      return;
    }

    if (cmd === 'conflicts') {
      const conflicts = store.listConflicts({ tenant });
      if (isJson) {
        console.log(JSON.stringify(conflicts, null, 2));
      } else {
        console.log(`\n⚠️ Conflitos / Drifts ativos (${conflicts.length}):\n`);
        for (const c of conflicts) {
          console.log(`   [${c.kind}] ${c.reason}`);
          for (const n of c.nodes) {
            console.log(`      - [${n.tenant} | ${n.type} | ${n.source_type}] ${n.id}: ${n.title}`);
          }
        }
        console.log('');
      }
      return;
    }

    if (cmd === 'stats') {
      const stats = store.getStats({ tenant });
      if (isJson) {
        console.log(JSON.stringify(stats, null, 2));
      } else {
        console.log(`\n📊 Brain Core v2 — Estatísticas`);
        console.log(`   Banco SQLite:     ${stats.db_path}`);
        console.log(`   Total de nós:     ${stats.total_nodes}`);
        console.log(`   Total de arestas: ${stats.total_edges} (explícitas: ${stats.explicit_edges} | federadas: ${stats.federated_edges})`);
        console.log(`   Âncoras únicas:   ${stats.distinct_anchors}`);
        console.log(`   Conflitos ativos: ${stats.active_conflicts}`);
        console.log(`   Ledger entries:   ${stats.ledger_entries}`);
        console.log(`   Por tipo:         ${JSON.stringify(stats.counts_by_type)}`);
        console.log(`   Por tenant:       ${JSON.stringify(stats.counts_by_tenant)}\n`);
      }
      return;
    }

    console.error(`Comando desconhecido: "${cmd}". Use --help para listar os comandos.`);
    process.exit(1);
  } finally {
    store.close();
  }
}

if (require.main === module) {
  run();
}
