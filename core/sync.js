'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  TENANT_FOLDERS,
  SHARED_FOLDERS,
  detectTypeFromSlug,
  makeCanonicalId,
  parseNodeRef,
  loadRelationSynonymMap,
  normalizeRelation,
  parseFrontmatter,
  extractWikilinks,
  inferAutoAnchors,
  asStringArray,
} = require('./ontology');
const { discoverTenants } = require('./tenant');

function collectMarkdownFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectMarkdownFiles(full, out);
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      out.push(full);
    }
  }
  return out;
}

function scanKnowledgeBaseFiles(kbDir) {
  const discovered = [];

  // 1. Shared nodes (teams/, people/)
  for (const folder of SHARED_FOLDERS) {
    const files = collectMarkdownFiles(path.join(kbDir, 'shared', folder));
    for (const file of files) {
      discovered.push({ file, tenant: 'shared', scope: 'shared' });
    }
  }

  // 2. Tenant-scoped nodes (tenants/<tenant>/<folder>/)
  const tenantsRoot = path.join(kbDir, 'tenants');
  if (fs.existsSync(tenantsRoot)) {
    for (const entry of fs.readdirSync(tenantsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const tenant = entry.name.toLowerCase();
      for (const folder of TENANT_FOLDERS) {
        const files = collectMarkdownFiles(path.join(tenantsRoot, entry.name, folder));
        for (const file of files) {
          discovered.push({ file, tenant, scope: 'tenant' });
        }
      }
    }
  }

  // 3. Legacy flat root folders (backward compatibility under tenant 'default')
  for (const folder of TENANT_FOLDERS) {
    const files = collectMarkdownFiles(path.join(kbDir, folder));
    for (const file of files) {
      discovered.push({ file, tenant: 'default', scope: 'legacy' });
    }
  }

  return discovered;
}

function buildMetadata(type, fm) {
  const metadata = {};
  if (type === 'query') {
    if (fm.database) metadata.database = fm.database;
  } else if (type === 'project') {
    if (fm.responsavel) metadata.responsavel = fm.responsavel;
    if (fm.repositorio || fm.repository) metadata.repositorio = fm.repositorio || fm.repository;
  } else if (type === 'rule') {
    if (fm.dominio) metadata.dominio = fm.dominio;
  } else if (type === 'table') {
    if (fm.database) metadata.database = fm.database;
    if (fm.schema) metadata.schema = fm.schema;
    if (fm.service_owner || fm.belongs_to) metadata.service_owner = fm.service_owner || fm.belongs_to;
    if (fm.primary_key) metadata.primary_key = fm.primary_key;
  } else if (type === 'adr') {
    metadata.status = fm.status || 'draft';
    const deciders = fm.deciders || fm.decisores;
    if (deciders && deciders.length) metadata.deciders = deciders;
    if (fm.date) metadata.date = fm.date;
  } else if (type === 'decision') {
    if (fm.valid_from) metadata.valid_from = fm.valid_from;
    if (fm.source_type) metadata.source_type = fm.source_type;
    if (fm.source_ref) metadata.source_ref = fm.source_ref;
  } else if (type === 'person') {
    if (fm.role) metadata.role = fm.role;
    if (fm.email) metadata.email = fm.email;
    if (fm.team) metadata.team = fm.team;
  } else if (type === 'team') {
    if (fm.tenant) metadata.tenant = fm.tenant;
    if (fm.leads) metadata.leads = asStringArray(fm.leads);
    if (fm.channels) metadata.channels = asStringArray(fm.channels);
    if (fm.jira_projects) metadata.jira_projects = asStringArray(fm.jira_projects);
  }
  return metadata;
}

function sha256(str) {
  return crypto.createHash('sha256').update(str, 'utf8').digest('hex');
}

function resolveTarget(rawRef, currentTenant, slugIndex, idSet) {
  const { tenant, slug } = parseNodeRef(rawRef);
  if (!slug) return null;

  if (tenant) {
    return makeCanonicalId(tenant, slug);
  }

  // Prefer shared nodes (team-*, person-*)
  if (idSet.has(slug)) {
    return slug;
  }

  // Prefer current tenant
  const localId = makeCanonicalId(currentTenant, slug);
  if (idSet.has(localId)) {
    return localId;
  }

  // Unique match in another tenant
  const matches = slugIndex.get(slug);
  if (matches && matches.size === 1) {
    return Array.from(matches)[0];
  }

  // Fallback keeps reference scoped to current tenant (or slug for shared prefix)
  const detected = detectTypeFromSlug(slug);
  if (detected && detected.scope === 'shared') {
    return slug;
  }
  return localId;
}

function extractEdges(canonicalId, tenant, fm, body, synonymMap, slugIndex, idSet) {
  const edges = [];
  const edgeKeys = new Set();
  const specificPairs = new Set();

  const addEdge = (targetRaw, relRaw, isFromSource = true) => {
    const targetId = resolveTarget(targetRaw, tenant, slugIndex, idSet);
    if (!targetId || targetId === canonicalId) return;

    const relation = normalizeRelation(relRaw, synonymMap);
    const sourceId = isFromSource ? canonicalId : targetId;
    const finalTargetId = isFromSource ? targetId : canonicalId;

    // Note: store only outgoing edges from canonicalId so replaceExplicitEdgesForSource is clean
    if (sourceId !== canonicalId) return;

    const pairKey = `${sourceId}->${finalTargetId}`;
    if (relation === 'references' && specificPairs.has(pairKey)) return;
    if (relation !== 'references') specificPairs.add(pairKey);

    const key = `${pairKey}:${relation}`;
    if (!edgeKeys.has(key)) {
      edgeKeys.add(key);
      edges.push({ target_id: finalTargetId, relation });
    }
  };

  // Structured frontmatter links block
  if (Array.isArray(fm._links)) {
    for (const lnk of fm._links) {
      if (lnk && lnk.target && lnk.rel) {
        addEdge(lnk.target, lnk.rel);
      }
    }
  }

  // Standard semantic fields
  for (const val of asStringArray(fm.belongs_to)) addEdge(val, 'belongs_to');
  for (const val of asStringArray(fm.service_owner)) addEdge(val, 'belongs_to');
  for (const val of asStringArray(fm.implements_rule)) addEdge(val, 'implements_rule');
  for (const val of asStringArray(fm.depends_on)) addEdge(val, 'depends_on');
  for (const val of asStringArray(fm.related_projects)) addEdge(val, 'belongs_to');
  for (const val of asStringArray(fm.affects_projects)) addEdge(val, 'decides_on');
  for (const val of asStringArray(fm.decides_on)) addEdge(val, 'decides_on');
  for (const val of asStringArray(fm.reads_tables || fm.reads_from_table)) addEdge(val, 'reads_from_table');
  for (const val of asStringArray(fm.writes_tables || fm.writes_to_table)) addEdge(val, 'writes_to_table');
  for (const val of asStringArray(fm.owned_by_team)) addEdge(val, 'owned_by_team');
  for (const val of asStringArray(fm.expert_in)) addEdge(val, 'expert_in');
  for (const val of asStringArray(fm.decided_by)) addEdge(val, 'decided_by');
  for (const val of asStringArray(fm.conflicts_with)) addEdge(val, 'conflicts_with');
  for (const val of asStringArray(fm.deprecated_by || fm.superseded_by)) addEdge(val, 'deprecated_by');
  for (const val of asStringArray(fm.recovers_service)) addEdge(val, 'recovers_service');
  for (const val of asStringArray(fm.publishes_event)) addEdge(val, 'publishes_event');
  for (const val of asStringArray(fm.consumed_by)) addEdge(val, 'consumed_by');
  for (const val of asStringArray(fm.owns_table)) addEdge(val, 'owns_table');

  if (fm.type === 'person' && fm.team) {
    for (const val of asStringArray(fm.team)) addEdge(val, 'belongs_to');
  }

  if (Array.isArray(fm.foreign_keys)) {
    for (const fk of fm.foreign_keys) {
      if (fk && fk.references_table) addEdge(fk.references_table, 'foreign_key_to');
    }
  }

  // Body wikilinks (added as generic 'references' only if no stronger relation exists for pair)
  for (const link of extractWikilinks(body)) {
    addEdge(link, 'references');
  }

  return edges;
}

function syncMarkdownToStore({ kbDir, repoRoot, store, catalogPath, force = false }) {
  const startMs = Date.now();
  const root = repoRoot || path.resolve(kbDir, '..');
  const synonymMap = loadRelationSynonymMap(catalogPath);

  const declaredTenants = discoverTenants(kbDir);
  const discoveredFiles = scanKnowledgeBaseFiles(kbDir);

  // Pass 1: Read files and build slug/id inventory for accurate link resolution
  const records = [];
  const slugIndex = new Map();
  const idSet = new Set();
  const activeTenants = new Map();

  for (const t of declaredTenants) {
    activeTenants.set(t.id, t);
  }

  for (const entry of discoveredFiles) {
    const rawContent = fs.readFileSync(entry.file, 'utf8');
    const basename = path.basename(entry.file, '.md');
    const relPath = path.relative(root, entry.file).replace(/\\/g, '/');
    const { hasFrontmatter, frontmatter, body } = parseFrontmatter(rawContent);

    if (!hasFrontmatter) continue;
    const rawId = frontmatter.id || basename;
    const parsedRef = parseNodeRef(rawId);
    const slug = parsedRef.slug || basename;
    const detected = detectTypeFromSlug(slug);
    const type = frontmatter.type || (detected ? detected.type : 'unknown');

    // Allow explicit tenant in frontmatter only if file is not inside a tenant folder
    const tenant = entry.scope === 'legacy' && frontmatter.tenant
      ? String(frontmatter.tenant).trim().toLowerCase()
      : entry.tenant;

    const canonicalId = makeCanonicalId(tenant, slug);
    const contentHash = sha256(`${tenant}\n${relPath}\n${rawContent}`);

    idSet.add(canonicalId);
    if (!slugIndex.has(slug)) slugIndex.set(slug, new Set());
    slugIndex.get(slug).add(canonicalId);

    if (!activeTenants.has(tenant)) {
      activeTenants.set(tenant, {
        id: tenant,
        name: tenant === 'shared' ? 'Shared (Global)' : tenant,
        description: tenant === 'shared'
          ? 'Nós globais compartilhados entre todos os times (pessoas e times).'
          : tenant === 'default'
            ? 'Nós legados na raiz da knowledge-base.'
            : `Tenant ${tenant}`,
        config: {},
      });
    }

    records.push({
      canonicalId,
      slug,
      tenant,
      type,
      relPath,
      frontmatter,
      body,
      contentHash,
    });
  }

  const existingHashes = store.getNodeHashes('markdown');
  const seenIds = new Set();

  let added = 0;
  let updated = 0;
  let unchanged = 0;

  store.runInTransaction(() => {
    for (const t of activeTenants.values()) {
      store.upsertTenant(t);
    }

    for (const rec of records) {
      seenIds.add(rec.canonicalId);
      const prevHash = existingHashes.get(rec.canonicalId);

      if (!force && prevHash && prevHash === rec.contentHash) {
        unchanged++;
        continue;
      }

      const fm = rec.frontmatter;
      const metadata = buildMetadata(rec.type, fm);
      const anchors = inferAutoAnchors(rec.slug, rec.type, fm, metadata);
      const edges = extractEdges(rec.canonicalId, rec.tenant, fm, rec.body, synonymMap, slugIndex, idSet);

      const defaultStatus = rec.type === 'adr' ? 'draft' : 'active';
      const node = {
        id: rec.canonicalId,
        slug: rec.slug,
        tenant: rec.tenant,
        type: rec.type,
        title: fm.title || rec.slug,
        path: rec.relPath,
        status: fm.status || defaultStatus,
        source_type: fm.source_type || 'manual',
        source_ref: fm.source_ref || null,
        decided_by: fm.decided_by || null,
        valid_from: fm.valid_from || fm.date || null,
        updated_at: fm.updated_at || null,
        content_hash: rec.contentHash,
        origin_kind: 'markdown',
        tags: asStringArray(fm.tags),
        metadata,
        anchors,
        body: rec.body,
      };

      store.upsertNode(node);
      store.replaceAnchorsForNode(rec.canonicalId, anchors);
      store.replaceExplicitEdgesForSource(rec.canonicalId, edges);

      if (prevHash) updated++;
      else added++;
    }
  });

  // Remove markdown nodes deleted from disk
  const toDelete = [];
  for (const existingId of existingHashes.keys()) {
    if (!seenIds.has(existingId)) {
      toDelete.push(existingId);
    }
  }
  const removed = store.deleteNodesByIds(toDelete);

  // Rebuild anchor federation whenever graph changed or forced
  let federatedEdges = 0;
  if (force || added > 0 || updated > 0 || removed > 0) {
    federatedEdges = store.rebuildAnchorFederation();
  }

  return {
    totalFiles: records.length,
    added,
    updated,
    unchanged,
    removed,
    federatedEdges,
    tenants: Array.from(activeTenants.keys()).sort(),
    durationMs: Date.now() - startMs,
  };
}

module.exports = { syncMarkdownToStore, scanKnowledgeBaseFiles };
