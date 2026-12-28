'use strict';

const fs = require('fs');
const path = require('path');
const {
  NODE_TYPES,
  TENANT_FOLDERS,
  SHARED_FOLDERS,
  detectTypeFromSlug,
  makeCanonicalId,
  parseNodeRef,
  parseFrontmatter,
  extractWikilinks,
} = require('../../../core/ontology');

const KB_DIR = path.resolve(__dirname, '../../../knowledge-base');

const IGNORED_DIRS = new Set(['digests', 'ledger']);

function getAllMarkdownFiles(dir, fileList = []) {
  if (!fs.existsSync(dir)) return fileList;
  const items = fs.readdirSync(dir, { withFileTypes: true });
  for (const item of items) {
    const fullPath = path.join(dir, item.name);
    if (item.isDirectory()) {
      if (IGNORED_DIRS.has(item.name)) continue;
      getAllMarkdownFiles(fullPath, fileList);
    } else if (item.isFile() && item.name.endsWith('.md')) {
      fileList.push(fullPath);
    }
  }
  return fileList;
}

/**
 * Classifies a file relative to knowledge-base/ into:
 *   - shared: shared/<folder>/<file>.md
 *   - tenant: tenants/<tenant>/<folder>/<file>.md
 *   - legacy: <folder>/<file>.md
 */
function classifyLocation(relPath) {
  const parts = relPath.split('/');
  if (parts[0] === 'shared' && parts.length === 3 && SHARED_FOLDERS.includes(parts[1])) {
    return { scope: 'shared', tenant: 'shared', folder: parts[1] };
  }
  if (parts[0] === 'tenants' && parts.length === 4 && TENANT_FOLDERS.includes(parts[2])) {
    return { scope: 'tenant', tenant: parts[1].toLowerCase(), folder: parts[2] };
  }
  if (parts.length === 2 && TENANT_FOLDERS.includes(parts[0])) {
    return { scope: 'legacy', tenant: 'default', folder: parts[0] };
  }
  return { scope: 'invalid', tenant: 'default', folder: parts[0] || '' };
}

function linkExists(rawRef, currentTenant, existingIds, slugIndex) {
  const { tenant, slug } = parseNodeRef(rawRef);
  if (!slug) return true;

  if (tenant) {
    return existingIds.has(makeCanonicalId(tenant, slug));
  }
  // Check shared (team-*, person-*)
  if (existingIds.has(slug)) return true;
  // Check same tenant
  if (existingIds.has(makeCanonicalId(currentTenant, slug))) return true;
  // Check any tenant (allows cross-tenant references by unique slug)
  const matches = slugIndex.get(slug);
  return Boolean(matches && matches.size > 0);
}

function runLint() {
  const files = getAllMarkdownFiles(KB_DIR);
  const issues = [];
  const existingIds = new Set();
  const slugIndex = new Map();
  const parsedNodes = [];

  // Pass 1: Collect canonical IDs and slugs across all scopes
  for (const file of files) {
    const relPath = path.relative(KB_DIR, file).replace(/\\/g, '/');
    const content = fs.readFileSync(file, 'utf8');
    const { hasFrontmatter, frontmatter, body } = parseFrontmatter(content);
    const basename = path.basename(file, '.md');
    const location = classifyLocation(relPath);

    const parsedId = parseNodeRef(frontmatter.id || basename);
    const slug = parsedId.slug || basename;
    const tenant = location.scope === 'legacy' && frontmatter.tenant
      ? String(frontmatter.tenant).trim().toLowerCase()
      : location.tenant;
    const canonicalId = makeCanonicalId(tenant, slug);

    if (hasFrontmatter && frontmatter.id) {
      existingIds.add(canonicalId);
      if (!slugIndex.has(slug)) slugIndex.set(slug, new Set());
      slugIndex.get(slug).add(canonicalId);
    }

    parsedNodes.push({ file, relPath, basename, slug, tenant, location, hasFrontmatter, frontmatter, body, content });
  }

  // Pass 2: Lint rules
  for (const node of parsedNodes) {
    const { relPath, basename, tenant, location, hasFrontmatter, frontmatter, body, content } = node;

    if (!hasFrontmatter) {
      issues.push({ severity: 'ERROR', file: relPath, rule: 'LINT-003', detail: 'Arquivo sem Frontmatter YAML delimitado por ---.' });
      continue;
    }

    // LINT-001: ID matches filename (allowing optional tenant: prefix)
    const idRef = parseNodeRef(frontmatter.id || '');
    if (idRef.slug !== basename) {
      issues.push({
        severity: 'ERROR',
        file: relPath,
        rule: 'LINT-001',
        detail: `ID "${frontmatter.id}" no frontmatter difere do nome do arquivo "${basename}".`,
      });
    }

    // LINT-002: Folder and prefix match
    const config = detectTypeFromSlug(basename);
    if (!config) {
      const allowed = Object.keys(NODE_TYPES).join(', ');
      issues.push({
        severity: 'ERROR',
        file: relPath,
        rule: 'LINT-002',
        detail: `Nome "${basename}" não inicia com prefixo reconhecido (${allowed}).`,
      });
    } else {
      const validFolder = location.folder === config.folder && (
        (config.scope === 'shared' && location.scope === 'shared') ||
        (config.scope === 'tenant' && (location.scope === 'tenant' || location.scope === 'legacy'))
      );

      if (!validFolder) {
        const expectedLoc = config.scope === 'shared'
          ? `knowledge-base/shared/${config.folder}/`
          : `knowledge-base/tenants/<time>/${config.folder}/ (ou legado knowledge-base/${config.folder}/)`;
        issues.push({
          severity: 'ERROR',
          file: relPath,
          rule: 'LINT-002',
          detail: `Nó com prefixo "${config.prefix}" deve estar em "${expectedLoc}".`,
        });
      }

      if (frontmatter.type !== config.type) {
        issues.push({
          severity: 'ERROR',
          file: relPath,
          rule: 'LINT-002',
          detail: `Tipo incorreto: esperado "${config.type}", encontrado "${frontmatter.type}".`,
        });
      }
    }

    // LINT-003: Required global fields
    for (const field of ['id', 'type', 'title', 'updated_at']) {
      if (!frontmatter[field]) {
        issues.push({ severity: 'ERROR', file: relPath, rule: 'LINT-003', detail: `Campo obrigatório ausente: "${field}".` });
      }
    }

    // LINT-004: Specific fields per type
    if (frontmatter.type === 'query') {
      if (!frontmatter.database) issues.push({ severity: 'ERROR', file: relPath, rule: 'LINT-004', detail: 'Query sem campo "database".' });
      if (!frontmatter.belongs_to) issues.push({ severity: 'ERROR', file: relPath, rule: 'LINT-004', detail: 'Query sem campo "belongs_to".' });
    } else if (frontmatter.type === 'project') {
      if (!frontmatter.responsavel && !frontmatter.owned_by_team) {
        issues.push({ severity: 'WARN', file: relPath, rule: 'LINT-004', detail: 'Projeto sem campo "responsavel" ou "owned_by_team".' });
      }
    } else if (frontmatter.type === 'rule') {
      if (!frontmatter.dominio) issues.push({ severity: 'WARN', file: relPath, rule: 'LINT-004', detail: 'Regra sem campo "dominio".' });
    } else if (frontmatter.type === 'table') {
      if (!frontmatter.database) issues.push({ severity: 'ERROR', file: relPath, rule: 'LINT-004', detail: 'Tabela sem campo "database".' });
      if (!frontmatter.service_owner && !frontmatter.belongs_to) {
        issues.push({ severity: 'ERROR', file: relPath, rule: 'LINT-004', detail: 'Tabela sem campo "service_owner" ou "belongs_to".' });
      }
    } else if (frontmatter.type === 'adr') {
      if (!frontmatter.status) {
        issues.push({ severity: 'ERROR', file: relPath, rule: 'LINT-004', detail: 'ADR sem campo "status".' });
      } else {
        const validStatuses = ['draft', 'accepted', 'superseded', 'rejected'];
        if (!validStatuses.includes(String(frontmatter.status).toLowerCase())) {
          issues.push({ severity: 'ERROR', file: relPath, rule: 'LINT-004', detail: `Status de ADR inválido ("${frontmatter.status}"). Permitidos: ${validStatuses.join(', ')}.` });
        }
      }
      if (!frontmatter.deciders && !frontmatter.decisores) {
        issues.push({ severity: 'WARN', file: relPath, rule: 'LINT-004', detail: 'ADR sem campo "deciders" especificado.' });
      }
    } else if (frontmatter.type === 'decision') {
      if (frontmatter.status) {
        const validStatuses = ['active', 'superseded', 'revoked', 'draft'];
        if (!validStatuses.includes(String(frontmatter.status).toLowerCase())) {
          issues.push({ severity: 'ERROR', file: relPath, rule: 'LINT-004', detail: `Status de decisão inválido ("${frontmatter.status}"). Permitidos: ${validStatuses.join(', ')}.` });
        }
      }
    }

    // LINT-005: Referential integrity (tenant-aware + shared + explicit tenant:slug)
    const allLinks = extractWikilinks(content);
    for (const link of allLinks) {
      if (!linkExists(link, tenant, existingIds, slugIndex)) {
        issues.push({
          severity: 'ERROR',
          file: relPath,
          rule: 'LINT-005',
          detail: `Link órfão: refere-se a "[[${link}]]" que não existe na base.`,
        });
      }
    }

    // LINT-007: Token budget
    const words = body.trim().split(/\s+/).filter(Boolean).length;
    if (words > 400) {
      issues.push({
        severity: 'WARN',
        file: relPath,
        rule: 'LINT-007',
        detail: `Nota longa (${words} palavras). Considere desagregar para manter notas atômicas.`,
      });
    }
  }

  return { totalFiles: files.length, issues };
}

const isJson = process.argv.includes('--json');
const { totalFiles, issues } = runLint();

if (isJson) {
  console.log(JSON.stringify({ totalFiles, issues }, null, 2));
} else {
  console.log(`\n🩺 Validação da Base de Conhecimento: ${totalFiles} arquivo(s) analisado(s).`);
  if (issues.length === 0) {
    console.log('✅ Tudo perfeito! Nenhum erro ou aviso encontrado.\n');
    process.exit(0);
  } else {
    console.log(`\nForam encontrados ${issues.length} apontamento(s):\n`);
    for (const issue of issues) {
      const icon = issue.severity === 'ERROR' ? '❌' : '⚠️';
      console.log(`${icon} [${issue.rule}] [${issue.severity}] ${issue.file}: ${issue.detail}`);
    }
    console.log('');
    const hasErrors = issues.some(i => i.severity === 'ERROR');
    process.exit(hasErrors ? 1 : 0);
  }
}
