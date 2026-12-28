'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  TYPE_TO_FOLDER,
  stripBom,
  detectTypeFromSlug,
  makeCanonicalId,
  parseNodeRef,
  loadRelationSynonymMap,
  normalizeRelation,
  parseFrontmatter,
  inferAutoAnchors,
  asStringArray,
} = require('../core/ontology');
const { sanitizeTenantSlug, initTenant } = require('../core/tenant');
const { SqliteGraphStore } = require('../core/store/sqlite-store');

const REPO_ROOT = path.resolve(__dirname, '..');
const DEFAULT_KB_DIR = path.join(REPO_ROOT, 'knowledge-base');
const DEFAULT_DB_PATH = path.join(REPO_ROOT, '.brain', 'graph.db');

function sha256(str) {
  return crypto.createHash('sha256').update(str, 'utf8').digest('hex');
}

function getArgValue(args, flag) {
  const idx = args.indexOf(flag);
  if (idx !== -1 && idx + 1 < args.length) return args[idx + 1];
  return null;
}

function serializeYamlValue(key, value) {
  if (value === null || value === undefined) return [];
  if (Array.isArray(value)) {
    if (value.length === 0) return [];
    const lines = [`${key}:`];
    for (const item of value) {
      lines.push(`  - "${String(item).replace(/"/g, '\\"')}"`);
    }
    return lines;
  }
  const s = String(value);
  if (/[:#\[\]{}&*!|>'"%@`]/.test(s) || s.trim() !== s) {
    return [`${key}: "${s.replace(/"/g, '\\"')}"`];
  }
  return [`${key}: ${s}`];
}

function resolveMarkdownCandidate(nodePath, jsonPath, kbRoot) {
  if (!nodePath) return null;
  const cleanPath = String(nodePath).replace(/\\/g, '/').replace(/^\/+/, '');
  const jsonDir = path.dirname(path.resolve(jsonPath));

  const candidates = [];
  if (kbRoot) {
    candidates.push(path.resolve(kbRoot, cleanPath));
    const stripped = cleanPath.replace(/^knowledge-base\//, '');
    candidates.push(path.resolve(kbRoot, stripped));
  }
  // Common layouts relative to graph-index.json
  candidates.push(path.resolve(jsonDir, cleanPath));
  candidates.push(path.resolve(jsonDir, cleanPath.replace(/^knowledge-base\//, '')));
  candidates.push(path.resolve(jsonDir, '..', cleanPath));
  candidates.push(path.resolve(jsonDir, '..', '..', cleanPath));

  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) {
      return c;
    }
  }
  return null;
}

function buildSearchableFallbackBody(node, metadata) {
  const lines = [`# ${node.title || node.slug}`];
  if (node.tags && node.tags.length > 0) {
    lines.push(`Tags: ${node.tags.join(', ')}`);
  }
  for (const [k, v] of Object.entries(metadata || {})) {
    if (v === null || v === undefined || v === '') continue;
    lines.push(`${k}: ${Array.isArray(v) ? v.join(', ') : String(v)}`);
  }
  return lines.join('\n');
}

function injectTenantIntoMarkdown(rawContent, tenant, slug) {
  const { hasFrontmatter } = parseFrontmatter(rawContent);
  const clean = stripBom(rawContent);
  if (!hasFrontmatter) {
    return `---\nid: ${slug}\ntenant: ${tenant}\n---\n\n${clean}`;
  }
  const match = clean.match(/^(---\r?\n)([\s\S]*?)(\r?\n---(?:\r?\n|$))/);
  if (!match) return clean;
  const yaml = match[2];
  if (/^tenant\s*:/m.test(yaml)) {
    const updatedYaml = yaml.replace(/^tenant\s*:.*$/m, `tenant: ${tenant}`);
    return `${match[1]}${updatedYaml}${match[3]}${clean.slice(match[0].length)}`;
  }
  return `${match[1]}${yaml}\ntenant: ${tenant}${match[3]}${clean.slice(match[0].length)}`;
}

function buildMarkdownFromJsonNode(rec) {
  const fmLines = ['---'];
  fmLines.push(...serializeYamlValue('id', rec.slug));
  fmLines.push(...serializeYamlValue('type', rec.type));
  fmLines.push(...serializeYamlValue('title', rec.title));
  fmLines.push(...serializeYamlValue('tenant', rec.tenant));
  fmLines.push(...serializeYamlValue('status', rec.status));
  fmLines.push(...serializeYamlValue('source_type', rec.source_type));
  fmLines.push(...serializeYamlValue('updated_at', rec.updated_at || new Date().toISOString().slice(0, 10)));
  if (rec.tags.length > 0) fmLines.push(...serializeYamlValue('tags', rec.tags));
  if (rec.anchors.length > 0) fmLines.push(...serializeYamlValue('anchors', rec.anchors));
  for (const [k, v] of Object.entries(rec.metadata || {})) {
    if (k === 'status') continue;
    fmLines.push(...serializeYamlValue(k, v));
  }
  fmLines.push('---', '', rec.body || `# ${rec.title}`, '');
  return fmLines.join('\n');
}

function importGraphJson(options = {}) {
  const startMs = Date.now();
  const {
    jsonPath,
    tenant: rawTenant,
    kbRoot = null,
    dbPath = DEFAULT_DB_PATH,
    kbDir = DEFAULT_KB_DIR,
    materializeMd = false,
    dryRun = false,
    catalogPath = undefined,
    store: externalStore = null,
  } = options;

  if (!jsonPath) throw new Error('Caminho do graph-index.json é obrigatório.');
  const absJsonPath = path.resolve(jsonPath);
  if (!fs.existsSync(absJsonPath)) {
    throw new Error(`Arquivo não encontrado: ${absJsonPath}`);
  }

  const tenant = sanitizeTenantSlug(rawTenant || 'default');
  if (!tenant) throw new Error(`Tenant inválido: "${rawTenant}"`);

  const synonymMap = loadRelationSynonymMap(catalogPath);
  const raw = JSON.parse(stripBom(fs.readFileSync(absJsonPath, 'utf8')));

  const rawNodesList = Array.isArray(raw.nodes)
    ? raw.nodes
    : Object.entries(raw.nodes || {}).map(([key, val]) => ({ id: key, ...val }));

  const rawEdgesList = Array.isArray(raw.edges) ? raw.edges : [];

  const records = [];
  const slugToCanonical = new Map();
  let mdMatched = 0;
  let mdMaterialized = 0;

  for (const item of rawNodesList) {
    if (!item || (!item.id && !item.slug)) continue;
    const parsed = parseNodeRef(item.id || item.slug);
    const slug = parsed.slug;
    const detected = detectTypeFromSlug(slug);
    const type = item.type || (detected ? detected.type : 'unknown');

    // Keep team-* and person-* in 'shared' scope; everything else goes into requested tenant
    const nodeTenant = (detected && detected.scope === 'shared') ? 'shared' : tenant;
    const canonicalId = makeCanonicalId(nodeTenant, slug);
    slugToCanonical.set(slug, canonicalId);
    if (item.id) slugToCanonical.set(String(item.id).trim(), canonicalId);

    const mdFile = resolveMarkdownCandidate(item.path, absJsonPath, kbRoot);
    let fm = {};
    let body = '';
    let rawMdContent = null;

    if (mdFile) {
      rawMdContent = fs.readFileSync(mdFile, 'utf8');
      const parsedMd = parseFrontmatter(rawMdContent);
      fm = parsedMd.frontmatter || {};
      body = parsedMd.body || '';
      mdMatched++;
    }

    const metadata = { ...(item.metadata && typeof item.metadata === 'object' ? item.metadata : {}) };
    const tags = asStringArray(fm.tags && fm.tags.length ? fm.tags : item.tags);
    const anchors = inferAutoAnchors(slug, type, fm, metadata);

    if (!body) {
      body = buildSearchableFallbackBody({ slug, title: item.title || slug, tags }, metadata);
    }

    const defaultStatus = type === 'adr' ? 'draft' : 'active';
    const status = fm.status || metadata.status || item.status || defaultStatus;
    const sourceType = fm.source_type || item.source_type || 'json_import';

    const folder = TYPE_TO_FOLDER[type] || (detected ? detected.folder : 'projects');
    const targetMdRelPath = nodeTenant === 'shared'
      ? `knowledge-base/shared/${folder}/${slug}.md`
      : `knowledge-base/tenants/${nodeTenant}/${folder}/${slug}.md`;

    const nodePath = materializeMd ? targetMdRelPath : (item.path || targetMdRelPath);
    const contentHash = sha256(`${nodeTenant}\n${nodePath}\n${item.title || slug}\n${body}`);

    records.push({
      canonicalId,
      slug,
      tenant: nodeTenant,
      type,
      title: fm.title || item.title || slug,
      path: nodePath,
      status,
      source_type: sourceType,
      source_ref: fm.source_ref || item.source_ref || null,
      decided_by: fm.decided_by || null,
      valid_from: fm.valid_from || fm.date || metadata.date || null,
      updated_at: fm.updated_at || item.updated_at || new Date().toISOString().slice(0, 10),
      content_hash: contentHash,
      origin_kind: materializeMd ? 'markdown' : 'json_import',
      tags,
      metadata,
      anchors,
      body,
      rawMdContent,
      folder,
    });
  }

  // Remap and deduplicate edges per source (preferring specific relations over generic 'references')
  const edgesBySource = new Map();
  const specificPairs = new Set();

  for (const e of rawEdgesList) {
    if (!e || !e.source || !e.target) continue;
    const srcParsed = parseNodeRef(e.source);
    const tgtParsed = parseNodeRef(e.target);

    const sourceId = slugToCanonical.get(String(e.source).trim())
      || slugToCanonical.get(srcParsed.slug)
      || makeCanonicalId(tenant, srcParsed.slug);
    const targetId = slugToCanonical.get(String(e.target).trim())
      || slugToCanonical.get(tgtParsed.slug)
      || makeCanonicalId(tenant, tgtParsed.slug);

    if (!sourceId || !targetId || sourceId === targetId) continue;

    const relation = normalizeRelation(e.relation, synonymMap);
    const pairKey = `${sourceId}->${targetId}`;
    if (relation !== 'references') {
      specificPairs.add(pairKey);
    }

    if (!edgesBySource.has(sourceId)) edgesBySource.set(sourceId, []);
    edgesBySource.get(sourceId).push({ target_id: targetId, relation, pairKey });
  }

  // Filter out generic references where a specific relation exists for the same pair
  let totalEdgesPrepared = 0;
  const cleanedEdgesBySource = new Map();
  for (const [sourceId, list] of edgesBySource.entries()) {
    const seen = new Set();
    const cleaned = [];
    for (const edge of list) {
      if (edge.relation === 'references' && specificPairs.has(edge.pairKey)) continue;
      const key = `${edge.pairKey}:${edge.relation}`;
      if (seen.has(key)) continue;
      seen.add(key);
      cleaned.push({ target_id: edge.target_id, relation: edge.relation });
      totalEdgesPrepared++;
    }
    cleanedEdgesBySource.set(sourceId, cleaned);
  }

  if (dryRun) {
    return {
      dry_run: true,
      tenant,
      source_json: absJsonPath,
      nodes_found: records.length,
      edges_prepared: totalEdgesPrepared,
      markdown_files_matched: mdMatched,
      materialize_md: materializeMd,
      duration_ms: Date.now() - startMs,
    };
  }

  // Materialize markdown files into tenant folders if requested
  if (materializeMd) {
    if (tenant !== 'shared' && tenant !== 'default') {
      initTenant(tenant, { kbDir, name: tenant });
    }
    for (const rec of records) {
      const destFile = rec.tenant === 'shared'
        ? path.join(kbDir, 'shared', rec.folder, `${rec.slug}.md`)
        : path.join(kbDir, 'tenants', rec.tenant, rec.folder, `${rec.slug}.md`);
      const destDir = path.dirname(destFile);
      if (!fs.existsSync(destDir)) fs.mkdirSync(destDir, { recursive: true });

      const content = rec.rawMdContent
        ? injectTenantIntoMarkdown(rec.rawMdContent, rec.tenant, rec.slug)
        : buildMarkdownFromJsonNode(rec);

      fs.writeFileSync(destFile, content, 'utf8');
      rec.content_hash = sha256(`${rec.tenant}\n${rec.path}\n${content}`);
      mdMaterialized++;
    }
  }

  const ownsStore = !externalStore;
  const store = externalStore || new SqliteGraphStore(dbPath).init();

  try {
    store.runInTransaction(() => {
      store.upsertTenant({
        id: tenant,
        name: tenant,
        description: `Tenant importado de ${path.basename(absJsonPath)}`,
        config: { imported_from: absJsonPath },
      });

      const hasShared = records.some(r => r.tenant === 'shared');
      if (hasShared) {
        store.upsertTenant({
          id: 'shared',
          name: 'Shared (Global)',
          description: 'Nós globais compartilhados entre times (pessoas e times).',
          config: {},
        });
      }

      for (const rec of records) {
        store.upsertNode({ ...rec, id: rec.canonicalId });
        store.replaceAnchorsForNode(rec.canonicalId, rec.anchors);
        store.replaceExplicitEdgesForSource(rec.canonicalId, cleanedEdgesBySource.get(rec.canonicalId) || []);
      }
    });

    const federatedEdges = store.rebuildAnchorFederation();

    store.setCheckpoint('graph-json-importer', tenant, new Date().toISOString(), {
      source: absJsonPath,
      nodes: records.length,
      edges: totalEdgesPrepared,
      md_matched: mdMatched,
      md_materialized: mdMaterialized,
    });

    return {
      dry_run: false,
      tenant,
      db_path: store.dbPath,
      source_json: absJsonPath,
      nodes_imported: records.length,
      edges_imported: totalEdgesPrepared,
      federated_edges: federatedEdges,
      markdown_files_matched: mdMatched,
      markdown_files_materialized: mdMaterialized,
      duration_ms: Date.now() - startMs,
    };
  } finally {
    if (ownsStore) store.close();
  }
}

function main() {
  const args = process.argv.slice(2);
  const isJson = args.includes('--json');
  const dryRun = args.includes('--dry-run');
  const materializeMd = args.includes('--materialize-md');
  const tenant = getArgValue(args, '--tenant');
  const kbRoot = getArgValue(args, '--kb-root');
  const dbPath = getArgValue(args, '--db') || DEFAULT_DB_PATH;
  const kbDir = getArgValue(args, '--kb-dir') || DEFAULT_KB_DIR;

  const flagsWithValues = new Set(['--tenant', '--kb-root', '--db', '--kb-dir']);
  let jsonPath = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (flagsWithValues.has(a)) {
      i++;
      continue;
    }
    if (a.startsWith('--')) continue;
    jsonPath = a;
    break;
  }

  if (!jsonPath || !tenant) {
    console.error('Uso: node scripts/import-graph-json.js <caminho-graph-index.json> --tenant <nome-do-time> [--kb-root <pasta>] [--db <caminho-db>] [--materialize-md] [--dry-run] [--json]');
    process.exit(1);
  }

  const result = importGraphJson({
    jsonPath,
    tenant,
    kbRoot,
    dbPath,
    kbDir,
    materializeMd,
    dryRun,
  });

  if (isJson) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  console.log(`\n${dryRun ? '🔎 SIMULAÇÃO (DRY-RUN)' : '✅ IMPORTAÇÃO CONCLUÍDA'} — graph-index.json -> SQLite`);
  console.log(`Tenant:               ${result.tenant}`);
  if (!dryRun) console.log(`Banco SQLite:         ${result.db_path}`);
  console.log(`Nós ${dryRun ? 'encontrados' : 'importados'}:       ${dryRun ? result.nodes_found : result.nodes_imported}`);
  console.log(`Arestas ${dryRun ? 'preparadas' : 'importadas'}:  ${dryRun ? result.edges_prepared : result.edges_imported}`);
  if (!dryRun) console.log(`Arestas federadas:    ${result.federated_edges}`);
  console.log(`Arquivos .md achados: ${result.markdown_files_matched}`);
  if (materializeMd && !dryRun) {
    console.log(`Arquivos .md criados: ${result.markdown_files_materialized}`);
  }
  console.log(`Tempo total:          ${result.duration_ms}ms\n`);
}

if (require.main === module) {
  main();
}

module.exports = { importGraphJson };
