'use strict';

const fs = require('fs');
const path = require('path');
const { SqliteGraphStore } = require('../core/store/sqlite-store');

const REPO_ROOT = path.resolve(__dirname, '../');
const KB_DIR = path.join(REPO_ROOT, 'knowledge-base');
const DB_PATH = path.join(REPO_ROOT, '.brain', 'graph.db');
const SPEC_DIR = path.join(REPO_ROOT, 'spec');
const OUT_DIR = path.join(REPO_ROOT, 'dist', 'context');

function getArgValue(flag) {
  const idx = process.argv.indexOf(flag);
  if (idx !== -1 && process.argv[idx + 1]) return process.argv[idx + 1];
  return null;
}

function readJsonSafe(filePath, fallback = {}) {
  if (!fs.existsSync(filePath)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
  } catch (_) {
    return fallback;
  }
}

function compactBodyText(raw) {
  const body = String(raw || '').replace(/^---[\s\S]*?---\s*/, '');
  return body
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l && !l.startsWith('> ') && !l.startsWith('---'))
    .slice(0, 18)
    .join(' | ');
}

function generateCompactContext(projectOverride, taskOverride) {
  fs.mkdirSync(OUT_DIR, { recursive: true });

  const profile = readJsonSafe(path.join(SPEC_DIR, 'squad-profile.json'), {});
  const pipeline = readJsonSafe(path.join(KB_DIR, 'squad-pipeline.json'), {});

  const projectId = projectOverride || pipeline.project_id || 'aguardando-projeto';
  const taskId = taskOverride || pipeline.task_id || 'aguardando-tarefa';

  const relevantMap = new Map();
  const store = new SqliteGraphStore(DB_PATH).init();
  try {
    for (const seedId of [projectId, taskId]) {
      if (!seedId) continue;
      const sg = store.getSubgraph(seedId, { depth: 1, crossTenant: true });
      for (const n of sg.nodes || []) {
        if (!relevantMap.has(n.id)) {
          const full = store.getNode(n.id);
          if (full && !full.ambiguous) relevantMap.set(n.id, full);
        }
      }
    }
  } finally {
    store.close();
  }

  const relevantNodes = Array.from(relevantMap.values());
  const stack = profile.stack || {};
  const qaSec = profile.quality_and_security || {};

  const lines = [
    `# ⚡ CONTEXTO ULTRA-COMPACTO (TOKEN-SAVER | SQLite)`,
    `SQUAD: ${profile.identity?.squad_name || 'Squad'} | TL: ${profile.identity?.tech_lead || 'TL'} | STATUS: ${pipeline.status || 'IDLE'}`,
    `STACK: FE=${stack.frontend} | BE=${stack.backend} | DB=${stack.database} | ORM=${stack.orm_data_access || stack.orm_or_data_access} | ARCH=${stack.architecture_style}`,
    `QA/SEC: Unit=${qaSec.test_framework_backend}/${qaSec.test_framework_frontend} (${qaSec.min_coverage_percent}%) | E2E=${qaSec.e2e_automation_tool || 'Cypress'} | Evid=${qaSec.test_management_tool || 'Jira Xray'} | Sec=OWASP+BindParams+LGPD`,
    `MISSÃO ATIVA: Projeto=${projectId} | Tarefa=${taskId}`,
    `NÓS CONECTADOS (${relevantNodes.length}):`,
  ];

  for (const node of relevantNodes) {
    const summary = compactBodyText(node.body);
    lines.push(`- [${(node.type || 'node').toUpperCase()}] ${node.id} (${node.path || ''}): ${summary}`);
  }

  lines.push(`DIRETIVA DE CUSTO: Proibido texto longo/saudações. Edite os arquivos direto e responda em <= 4 linhas (STATUS / ARQUIVOS / PRÓXIMO).`);

  const content = lines.join('\n');
  const outPath = path.join(OUT_DIR, 'active-context.md');
  fs.writeFileSync(outPath, content, 'utf8');

  const approxTokens = Math.ceil(content.length / 4);
  console.log(`⚡ [Token-Saver] Contexto minificado gerado em dist/context/active-context.md (~${approxTokens} tokens | fonte: SQLite)`);
  return { outPath, approxTokens, relevantCount: relevantNodes.length };
}

if (require.main === module) {
  const proj = getArgValue('--project');
  const task = getArgValue('--task');
  generateCompactContext(proj, task);
}

module.exports = { generateCompactContext };
