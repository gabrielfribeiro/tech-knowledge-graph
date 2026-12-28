'use strict';

const fs = require('fs');
const path = require('path');
const { parseFrontmatter } = require('../../../core/ontology');
const { loadGraphFromSqlite } = require('../../../core/brain-loader');

const REPO_ROOT = path.resolve(__dirname, '../../../');
const KB_DIR = path.join(REPO_ROOT, 'knowledge-base');
const DB_PATH = path.join(REPO_ROOT, '.brain', 'graph.db');
const DIST_TEAMS = path.join(REPO_ROOT, 'dist/teams');

const EXPORT_FOLDERS = {
  project: { folder: 'servicos', label: 'SERVIÇO / MICROSSERVIÇO' },
  rule: { folder: 'regras', label: 'REGRA DE NEGÓCIO' },
  query: { folder: 'queries', label: 'CONSULTA SQL / AUDITORIA' },
  process: { folder: 'processos', label: 'RUNBOOK OPERACIONAL / PROCESSO' },
  table: { folder: 'tabelas', label: 'TABELA DE BANCO DE DADOS / MODELO' },
  adr: { folder: 'adrs', label: 'DECISÃO ARQUITETURAL / ADR' },
  decision: { folder: 'decisoes', label: 'DECISÃO RÁPIDA' },
  person: { folder: 'pessoas', label: 'PESSOA / ESPECIALISTA' },
  team: { folder: 'times', label: 'TIME / SQUAD' },
};

function sanitizeFilename(id) {
  return String(id || 'node').replace(/[:/\\?*|"<>]/g, '__');
}

function cleanId(raw) {
  if (!raw) return '';
  const match = String(raw).match(/\[\[([a-zA-Z0-9_\-:]+)\]\]/);
  return match ? match[1] : String(raw).replace(/[\[\]]/g, '').trim();
}

function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function getArgValue(flag) {
  const idx = process.argv.indexOf(flag);
  if (idx !== -1 && idx + 1 < process.argv.length) return process.argv[idx + 1];
  return null;
}

function exportForTeams(options = {}) {
  const repoRoot = options.repoRoot || REPO_ROOT;
  const kbDir = options.kbDir || KB_DIR;
  const dbPath = options.dbPath || DB_PATH;
  const outDir = options.outDir || DIST_TEAMS;
  const tenant = options.tenant || null;
  const quiet = Boolean(options.quiet);

  if (!quiet) {
    console.log('\n🚀 Iniciando Exportação Otimizada para Microsoft Teams & Copilot Studio (fonte: SQLite)...\n');
  }

  const graph = loadGraphFromSqlite({ repoRoot, kbDir, dbPath, tenant, autoSync: true });
  const nodes = graph.nodes || {};
  const edges = graph.edges || [];

  ensureDir(outDir);
  const allFolders = ['servicos', 'regras', 'queries', 'processos', 'tabelas', 'adrs', 'decisoes', 'pessoas', 'times'];
  for (const sub of allFolders) {
    const subPath = path.join(outDir, sub);
    if (fs.existsSync(subPath)) {
      fs.rmSync(subPath, { recursive: true, force: true });
    }
    ensureDir(subPath);
  }

  // Load body/frontmatter directly from SQLite snapshot (preferring live .md if present)
  const loadedNodes = {};
  for (const [id, meta] of Object.entries(nodes)) {
    let frontmatter = { ...(meta.metadata || {}) };
    let body = meta.body || '';
    if (meta.path) {
      const fullPath = path.join(repoRoot, meta.path);
      if (fs.existsSync(fullPath)) {
        const rawContent = fs.readFileSync(fullPath, 'utf8');
        const parsed = parseFrontmatter(rawContent);
        frontmatter = { ...frontmatter, ...(parsed.frontmatter || {}) };
        body = parsed.body || body;
      }
    }
    loadedNodes[id] = { meta, frontmatter, body };
  }

  function replaceWikilinksWithHumanText(text) {
    return String(text || '').replace(/\[\[([a-zA-Z0-9_\-:]+)(?:\|([^\]]+))?\]\]/g, (match, linkId, alias) => {
      const target = nodes[linkId] || (metaFindBySlug(linkId));
      if (target) {
        return `**${alias || target.title}** (\`${target.id}\`)`;
      }
      return alias ? `**${alias}** (\`${linkId}\`)` : `\`${linkId}\``;
    });
  }

  const bySlug = {};
  for (const n of Object.values(nodes)) {
    if (n.slug && !bySlug[n.slug]) bySlug[n.slug] = n;
  }
  function metaFindBySlug(slug) {
    return bySlug[slug] || null;
  }

  const outEdges = {};
  const inEdges = {};
  for (const id of Object.keys(nodes)) {
    outEdges[id] = [];
    inEdges[id] = [];
  }
  for (const edge of edges) {
    if (outEdges[edge.source]) outEdges[edge.source].push(edge);
    if (inEdges[edge.target]) inEdges[edge.target].push(edge);
  }

  const exportedFiles = [];

  for (const [id, node] of Object.entries(loadedNodes)) {
    const { meta, frontmatter, body } = node;
    const humanBody = replaceWikilinksWithHumanText(body);
    const cat = EXPORT_FOLDERS[meta.type] || EXPORT_FOLDERS.project;

    let doc = `# [${cat.label}] ${meta.title}\n\n`;
    doc += `> **ID Técnico:** \`${meta.id}\` | **Tenant:** \`${meta.tenant}\` | **Status:** \`${meta.status || 'active'}\` | **Atualizado em:** ${meta.updated_at || 'N/A'}\n\n`;

    doc += `## 📋 Metadados de Contexto\n`;
    if (frontmatter.responsavel) doc += `- **Squad / Responsável:** ${frontmatter.responsavel}\n`;
    if (frontmatter.repositorio || frontmatter.repository) doc += `- **Repositório Git:** ${frontmatter.repositorio || frontmatter.repository}\n`;
    if (frontmatter.dominio) doc += `- **Domínio de Negócio:** ${frontmatter.dominio}\n`;
    if (frontmatter.database) doc += `- **Banco de Dados:** ${frontmatter.database}\n`;
    if (frontmatter.schema) doc += `- **Schema / Namespace:** ${frontmatter.schema}\n`;
    if (frontmatter.service_owner) doc += `- **Microsserviço Proprietário:** ${frontmatter.service_owner}\n`;
    if (frontmatter.primary_key) doc += `- **Chave Primária (PK):** ${frontmatter.primary_key}\n`;
    if (frontmatter.retention) doc += `- **Retenção de Dados:** ${frontmatter.retention}\n`;
    if (frontmatter.source_type) doc += `- **Origem:** ${frontmatter.source_type}\n`;
    if (frontmatter.source_ref) doc += `- **Referência de Origem:** ${frontmatter.source_ref}\n`;
    if (frontmatter.deciders && frontmatter.deciders.length > 0) {
      doc += `- **Decisores:** ${(Array.isArray(frontmatter.deciders) ? frontmatter.deciders : [frontmatter.deciders]).join(', ')}\n`;
    }
    if (frontmatter.date || frontmatter.valid_from) doc += `- **Data / Vigência:** ${frontmatter.date || frontmatter.valid_from}\n`;
    if (meta.anchors && meta.anchors.length > 0) doc += `- **Âncoras:** ${meta.anchors.join(', ')}\n`;
    if (meta.tags && meta.tags.length > 0) doc += `- **Tags:** ${meta.tags.join(', ')}\n`;
    doc += `\n`;

    doc += `## 🔗 Relações e Conexões com o Ecossistema\n`;
    const outgoing = outEdges[id] || [];
    const incoming = inEdges[id] || [];

    if (outgoing.length === 0 && incoming.length === 0) {
      doc += `*Este componente não possui dependências diretas registradas.*\n\n`;
    } else {
      if (outgoing.length > 0) {
        doc += `### Dependências e Saídas:\n`;
        for (const edge of outgoing) {
          const target = nodes[edge.target];
          const targetTitle = target ? target.title : edge.target;
          const targetType = target ? target.type.toUpperCase() : 'NÓ';
          doc += `- **[${edge.relation.toUpperCase()}]** Aponta para o ${targetType}: **${targetTitle}** (\`${edge.target}\`)\n`;
        }
        doc += `\n`;
      }
      if (incoming.length > 0) {
        doc += `### Componentes que Dependem ou Utilizam Este Nó:\n`;
        for (const edge of incoming) {
          const source = nodes[edge.source];
          const sourceTitle = source ? source.title : edge.source;
          const sourceType = source ? source.type.toUpperCase() : 'NÓ';
          doc += `- O ${sourceType} **${sourceTitle}** (\`${edge.source}\`) conecta via **${edge.relation.toUpperCase()}**\n`;
        }
        doc += `\n`;
      }
    }

    doc += `## 📖 Conteúdo e Especificação Técnica\n\n`;
    doc += humanBody + `\n\n`;

    const safeFile = `${sanitizeFilename(id)}.md`;
    const targetPath = path.join(outDir, cat.folder, safeFile);
    fs.writeFileSync(targetPath, doc, 'utf8');
    exportedFiles.push(targetPath);
  }

  // Master Catalog
  let catalog = `# 🗺️ Catálogo Mestre da Área Técnica (Visão Geral para IA & Equipe)\n\n`;
  catalog += `Este documento consolida serviços, regras, queries, processos, tabelas, ADRs, decisões, times e especialistas para alimentar agentes no **Microsoft Teams**.\n\n`;
  catalog += `## 📊 Resumo Executivo da Base\n`;
  catalog += `- **Total de Componentes:** ${Object.keys(nodes).length}\n`;
  catalog += `- **Total de Conexões Relacionais:** ${edges.length}\n`;
  if (tenant) catalog += `- **Tenant Filtrado:** \`${tenant}\`\n`;
  catalog += `- **Última Compilação:** ${new Date().toISOString()}\n\n`;

  catalog += `## 📦 Microsserviços e Sistemas\n\n| ID | Nome do Serviço | Tenant | Dono | Depende De |\n| :--- | :--- | :--- | :--- | :--- |\n`;
  for (const [id, n] of Object.entries(nodes)) {
    if (n.type === 'project') {
      const deps = (outEdges[id] || []).filter(e => e.relation === 'depends_on').map(e => `\`${e.target}\``).join(', ') || 'Nenhuma';
      const owner = n.metadata?.responsavel || (outEdges[id] || []).find(e => e.relation === 'owned_by_team')?.target || 'Não definido';
      catalog += `| \`${id}\` | **${n.title}** | \`${n.tenant}\` | ${owner} | ${deps} |\n`;
    }
  }
  catalog += `\n`;

  catalog += `## 📜 Regras de Negócio e Políticas\n\n| ID | Regra de Negócio | Tenant | Domínio | Status |\n| :--- | :--- | :--- | :--- | :--- |\n`;
  for (const [id, n] of Object.entries(nodes)) {
    if (n.type === 'rule') {
      catalog += `| \`${id}\` | **${n.title}** | \`${n.tenant}\` | ${n.metadata?.dominio || 'Geral'} | ${n.status} |\n`;
    }
  }
  catalog += `\n`;

  catalog += `## 💡 Decisões Rápidas (Reuniões / Chat / Jira)\n\n| ID | Decisão | Tenant | Origem | Status |\n| :--- | :--- | :--- | :--- | :--- |\n`;
  for (const [id, n] of Object.entries(nodes)) {
    if (n.type === 'decision') {
      catalog += `| \`${id}\` | **${n.title}** | \`${n.tenant}\` | ${n.source_type} | ${n.status} |\n`;
    }
  }
  catalog += `\n`;

  catalog += `## 🔍 Consultas SQL & Scripts de Banco Críticos\n\n| ID | Nome da Consulta | Banco de Dados | Serviço Dono | Regra que Executa |\n| :--- | :--- | :--- | :--- | :--- |\n`;
  for (const [id, n] of Object.entries(nodes)) {
    if (n.type === 'query') {
      const db = n.metadata?.database || 'N/A';
      const service = (outEdges[id] || []).find(e => e.relation === 'belongs_to')?.target || 'N/A';
      const rule = (outEdges[id] || []).find(e => e.relation === 'implements_rule')?.target || 'N/A';
      catalog += `| \`${id}\` | **${n.title}** | ${db} | \`${service}\` | \`${rule}\` |\n`;
    }
  }
  catalog += `\n`;

  catalog += `## 🛠️ Processos Operacionais e Runbooks\n\n| ID | Nome do Processo | Serviços Envolvidos |\n| :--- | :--- | :--- |\n`;
  for (const [id, n] of Object.entries(nodes)) {
    if (n.type === 'process') {
      const related = (outEdges[id] || []).map(e => `\`${e.target}\``).join(', ') || 'Geral';
      catalog += `| \`${id}\` | **${n.title}** | ${related} |\n`;
    }
  }
  catalog += `\n`;

  catalog += `## 🗄️ Tabelas de Banco de Dados & Schemas\n\n| ID | Nome da Tabela | Banco / Schema | Proprietário | Chave Primária |\n| :--- | :--- | :--- | :--- | :--- |\n`;
  for (const [id, n] of Object.entries(nodes)) {
    if (n.type === 'table') {
      const db = n.metadata?.database || 'N/A';
      const schema = n.metadata?.schema ? ` (${n.metadata.schema})` : '';
      const owner = n.metadata?.service_owner ? `\`${cleanId(n.metadata.service_owner)}\`` : 'Não definido';
      const pk = n.metadata?.primary_key || 'id';
      catalog += `| \`${id}\` | **${n.title}** | ${db}${schema} | ${owner} | \`${pk}\` |\n`;
    }
  }
  catalog += `\n`;

  catalog += `## 📐 Decisões Arquiteturais Registradas (ADRs)\n\n| ID | Título da Decisão | Status | Data | Componentes Afetados |\n| :--- | :--- | :--- | :--- | :--- |\n`;
  for (const [id, n] of Object.entries(nodes)) {
    if (n.type === 'adr') {
      const status = (n.metadata?.status || n.status || 'draft').toUpperCase();
      const date = n.metadata?.date || n.updated_at || 'N/A';
      const affected = (outEdges[id] || []).filter(e => e.relation === 'decides_on').map(e => `\`${e.target}\``).join(', ') || 'Geral';
      catalog += `| \`${id}\` | **${n.title}** | ${status} | ${date} | ${affected} |\n`;
    }
  }
  catalog += `\n`;

  fs.writeFileSync(path.join(outDir, '00_CATALOGO_E_MAPA_GERAL_DA_AREA.md'), catalog, 'utf8');

  let configGuide = `# 🤖 Guia de Configuração do Agente no Microsoft Teams / Copilot Studio\n\n`;
  configGuide += `1. Crie uma pasta no SharePoint da sua Squad (ex: \`Documentos/Base-Tecnica-Teams/\`).\n`;
  configGuide += `2. Faça o upload de todos os arquivos desta pasta (\`dist/teams/\`).\n`;
  configGuide += `3. No **Microsoft Copilot Studio**, adicione a pasta em **Knowledge > SharePoint**.\n`;
  fs.writeFileSync(path.join(outDir, 'CONFIGURACAO_AGENTE_COPILOT_STUDIO.md'), configGuide, 'utf8');

  if (!quiet) {
    console.log(`✅ Exportação concluída com sucesso em: ${path.relative(repoRoot, outDir) || outDir}\n`);
    console.log(`📁 Arquivos gerados (${exportedFiles.length + 2} arquivos):`);
    for (const sub of allFolders) {
      console.log(`   - ${sub}/ (${fs.readdirSync(path.join(outDir, sub)).length})`);
    }
    console.log('');
  }

  return { exportedFiles, totalNodes: Object.keys(nodes).length, outDir };
}

module.exports = { exportForTeams, sanitizeFilename };

if (require.main === module) {
  const tenant = getArgValue('--tenant');
  exportForTeams({ tenant });
}
