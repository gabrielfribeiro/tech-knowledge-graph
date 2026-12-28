'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  NODE_TYPES,
  TYPE_TO_FOLDER,
  stripBom,
  makeCanonicalId,
  normalizeAnchor,
  loadRelationSynonymMap,
  normalizeRelation,
  parseFrontmatter,
  asStringArray,
} = require('./ontology');
const { sanitizeTenantSlug, initTenant } = require('./tenant');
const { syncMarkdownToStore } = require('./sync');
const { atomicCommit } = require('./git-commit');

const TYPE_TO_PREFIX = Object.entries(NODE_TYPES).reduce((acc, [prefix, cfg]) => {
  acc[cfg.type] = prefix;
  return acc;
}, {});

function slugify(text, maxLen = 60) {
  const clean = String(text || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-|-$/g, '');
  if (!clean) return 'item';
  if (clean.length <= maxLen) return clean;
  return clean.slice(0, maxLen).replace(/-+$/, '');
}

function sha256(str) {
  return crypto.createHash('sha256').update(str, 'utf8').digest('hex');
}

function ensurePrefix(slug, type) {
  const prefix = TYPE_TO_PREFIX[type];
  if (!prefix) {
    throw new Error(`Tipo de nó inválido: "${type}".`);
  }
  const clean = slugify(slug, 72);
  return clean.startsWith(prefix) ? clean : `${prefix}${clean}`;
}

function serializeYamlValue(key, value) {
  if (value === null || value === undefined) return [];
  if (Array.isArray(value)) {
    const cleanItems = value.map(v => String(v).trim()).filter(Boolean);
    if (cleanItems.length === 0) return [];
    const lines = [`${key}:`];
    for (const item of cleanItems) {
      lines.push(`  - "${item.replace(/"/g, '\\"')}"`);
    }
    return lines;
  }
  const s = String(value);
  if (!s.trim()) return [];
  if (/[:#\[\]{}&*!|>'"%@`]/.test(s) || s.trim() !== s) {
    return [`${key}: "${s.replace(/"/g, '\\"')}"`];
  }
  return [`${key}: ${s}`];
}

function serializeFrontmatter(fields) {
  const lines = ['---'];
  for (const [key, value] of Object.entries(fields)) {
    lines.push(...serializeYamlValue(key, value));
  }
  lines.push('---');
  return lines.join('\n');
}

function appendLedgerJsonl(kbDir, tenant, entry) {
  const safeTenant = sanitizeTenantSlug(tenant || 'default') || 'default';
  const ledgerDir = path.join(kbDir, 'tenants', safeTenant, 'ledger');
  if (!fs.existsSync(ledgerDir)) {
    fs.mkdirSync(ledgerDir, { recursive: true });
  }
  const filePath = path.join(ledgerDir, 'transactions.jsonl');
  fs.appendFileSync(filePath, JSON.stringify(entry) + '\n', 'utf8');
  return filePath;
}

function ensureTenantReady(kbDir, tenant) {
  if (tenant === 'shared' || tenant === 'default') return;
  const manifestPath = path.join(kbDir, 'tenants', tenant, 'tenant.json');
  if (!fs.existsSync(manifestPath)) {
    initTenant(tenant, { kbDir, name: tenant });
  }
}

function formatWikilink(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  if (s.startsWith('[[') && s.endsWith(']]')) return s;
  return `[[${s}]]`;
}

function writeNode(options) {
  const {
    tenant: rawTenant,
    type,
    slug: rawSlug,
    title,
    body = '',
    status = null,
    sourceType = 'manual',
    sourceRef = null,
    decidedBy = null,
    validFrom = null,
    anchors = [],
    tags = [],
    relations = {},
    metadata = {},
    kbDir,
    repoRoot,
    store,
    catalogPath,
    autoCommit = false,
    actor = 'system',
    recordLedger = true,
    syncAfter = true,
    ledgerSourceId = null,
  } = options;

  if (!kbDir || !store) {
    throw new Error('writeNode requer kbDir e store.');
  }
  if (!title || !String(title).trim()) {
    throw new Error('writeNode requer title.');
  }

  const prefix = TYPE_TO_PREFIX[type];
  if (!prefix) {
    throw new Error(`Tipo inválido: "${type}". Permitidos: ${Object.keys(TYPE_TO_PREFIX).join(', ')}`);
  }

  const cfg = NODE_TYPES[prefix];
  const tenant = cfg.scope === 'shared' ? 'shared' : sanitizeTenantSlug(rawTenant || 'default');
  if (!tenant) throw new Error(`Tenant inválido: "${rawTenant}"`);

  ensureTenantReady(kbDir, tenant);

  const slug = ensurePrefix(rawSlug || title, type);
  const canonicalId = makeCanonicalId(tenant, slug);
  const today = new Date().toISOString().slice(0, 10);
  const synonymMap = loadRelationSynonymMap(catalogPath);

  const normAnchors = Array.from(new Set(asStringArray(anchors).map(normalizeAnchor).filter(Boolean)));
  const normTags = Array.from(new Set([type, ...asStringArray(tags)]));

  const fm = {
    id: slug,
    type,
    title: String(title).trim(),
    status: status || (type === 'adr' ? 'draft' : 'active'),
    source_type: sourceType || 'manual',
    source_ref: sourceRef || null,
    decided_by: asStringArray(decidedBy).length > 0 ? asStringArray(decidedBy).map(formatWikilink).filter(Boolean) : null,
    valid_from: validFrom || (type === 'decision' ? today : null),
    updated_at: today,
  };

  for (const [mk, mv] of Object.entries(metadata || {})) {
    if (mv !== null && mv !== undefined && mv !== '') fm[mk] = mv;
  }

  if (normAnchors.length > 0) fm.anchors = normAnchors;
  if (normTags.length > 0) fm.tags = normTags;

  for (const [relKey, targets] of Object.entries(relations || {})) {
    const canonicalRel = normalizeRelation(relKey, synonymMap);
    const list = asStringArray(targets).map(formatWikilink).filter(Boolean);
    if (list.length > 0) {
      fm[canonicalRel] = list.length === 1 ? list[0] : list;
    }
  }

  const targetDir = cfg.scope === 'shared'
    ? path.join(kbDir, 'shared', cfg.folder)
    : path.join(kbDir, 'tenants', tenant, cfg.folder);
  if (!fs.existsSync(targetDir)) fs.mkdirSync(targetDir, { recursive: true });

  const filePath = path.join(targetDir, `${slug}.md`);
  const root = repoRoot || path.resolve(kbDir, '..');
  const relPath = path.relative(root, filePath).replace(/\\/g, '/');

  const mdContent = `${serializeFrontmatter(fm)}\n\n${String(body || `# ${title}`).trim()}\n`;
  fs.writeFileSync(filePath, mdContent, 'utf8');

  if (syncAfter) {
    syncMarkdownToStore({ kbDir, repoRoot: root, store, catalogPath });
  }

  const filesTouched = [filePath];
  let ledgerEntry = null;
  if (recordLedger) {
    const entryTenant = tenant === 'shared' ? (sanitizeTenantSlug(rawTenant || 'shared') || 'shared') : tenant;
    ledgerEntry = store.upsertLedgerEntry({
      tenant: entryTenant,
      kind: type === 'decision' ? 'decision' : 'node_write',
      source_type: sourceType || 'manual',
      source_id: ledgerSourceId || `${type}:${canonicalId}`,
      source_url: sourceRef || null,
      actor: Array.isArray(decidedBy) ? decidedBy.join(', ') : (decidedBy || actor),
      summary: `${type} gravado: ${title} (${canonicalId})`,
      content_hash: sha256(mdContent),
      node_ids: [canonicalId],
      payload: { path: relPath, anchors: normAnchors, status: fm.status },
    });
    if (entryTenant !== 'shared') {
      const jsonlPath = appendLedgerJsonl(kbDir, entryTenant, ledgerEntry);
      filesTouched.push(jsonlPath);
    }
  }

  let commit = null;
  if (autoCommit) {
    commit = atomicCommit({
      repoRoot: root,
      files: filesTouched,
      message: `brain(${tenant}): write ${canonicalId}`,
    });
  }

  return {
    canonicalId,
    slug,
    tenant,
    type,
    filePath,
    relPath,
    anchors: normAnchors,
    ledgerEntry,
    commit,
  };
}

function updateFrontmatterField(rawContent, updates) {
  const clean = stripBom(rawContent);
  const match = clean.match(/^(---\r?\n)([\s\S]*?)(\r?\n---(?:\r?\n|$))/);
  if (!match) return clean;

  const { frontmatter, body } = parseFrontmatter(clean);
  const nextFm = { ...frontmatter };
  delete nextFm._links;

  for (const [k, v] of Object.entries(updates)) {
    if (v === undefined) continue;
    if (v === null) delete nextFm[k];
    else nextFm[k] = v;
  }

  const ordered = {};
  for (const k of ['id', 'type', 'title', 'status', 'dominio', 'database', 'schema', 'service_owner', 'source_type', 'source_ref', 'decided_by', 'valid_from', 'updated_at', 'anchors', 'tags']) {
    if (nextFm[k] !== undefined) ordered[k] = nextFm[k];
  }
  for (const [k, v] of Object.entries(nextFm)) {
    if (ordered[k] === undefined) ordered[k] = v;
  }

  return `${serializeFrontmatter(ordered)}\n\n${body}\n`;
}

function supersedeNode({
  targetId,
  tenant = null,
  supersededById,
  reason = null,
  kbDir,
  repoRoot,
  store,
  catalogPath,
  autoCommit = false,
  actor = 'system',
  recordLedger = true,
  syncAfter = true,
}) {
  const root = repoRoot || path.resolve(kbDir, '..');
  const target = store.getNode(targetId, tenant);
  if (!target || target.ambiguous) {
    throw new Error(`Nó alvo para supersede não encontrado ou ambíguo: "${targetId}"`);
  }
  if (!target.path) {
    throw new Error(`Nó "${target.id}" não possui arquivo Markdown associado.`);
  }

  const absPath = path.resolve(root, target.path);
  if (!fs.existsSync(absPath)) {
    throw new Error(`Arquivo não encontrado: ${absPath}`);
  }

  const raw = fs.readFileSync(absPath, 'utf8');
  const { frontmatter } = parseFrontmatter(raw);
  const existingDep = asStringArray(frontmatter.deprecated_by);
  const newLink = formatWikilink(supersededById);
  if (newLink && !existingDep.includes(newLink)) existingDep.push(newLink);

  const today = new Date().toISOString().slice(0, 10);
  let updated = updateFrontmatterField(raw, {
    status: 'superseded',
    updated_at: today,
    deprecated_by: existingDep.length === 1 ? existingDep[0] : existingDep,
  });

  if (reason) {
    updated += `\n> **Substituído em ${today}** por \`${supersededById}\`: ${reason}\n`;
  }

  fs.writeFileSync(absPath, updated, 'utf8');

  if (syncAfter) {
    syncMarkdownToStore({ kbDir, repoRoot: root, store, catalogPath });
  }

  const filesTouched = [absPath];
  let ledgerEntry = null;
  if (recordLedger) {
    const entryTenant = target.tenant === 'shared' ? 'default' : target.tenant;
    ledgerEntry = store.upsertLedgerEntry({
      tenant: entryTenant,
      kind: 'supersede',
      source_type: 'manual',
      source_id: `supersede:${target.id}->${supersededById}`,
      actor,
      summary: `${target.id} substituído por ${supersededById}${reason ? ` (${reason})` : ''}`,
      content_hash: sha256(updated),
      node_ids: [target.id, supersededById],
      payload: { superseded_id: target.id, superseded_by: supersededById, reason },
    });
    if (entryTenant !== 'shared' && entryTenant !== 'default') {
      filesTouched.push(appendLedgerJsonl(kbDir, entryTenant, ledgerEntry));
    }
  }

  let commit = null;
  if (autoCommit) {
    commit = atomicCommit({
      repoRoot: root,
      files: filesTouched,
      message: `brain(${target.tenant}): supersede ${target.id} -> ${supersededById}`,
    });
  }

  return { supersededId: target.id, supersededById, filePath: absPath, ledgerEntry, commit };
}

function recordDecision(options) {
  const {
    tenant: rawTenant,
    slug: rawSlug = null,
    title,
    decision,
    context = '',
    impact = '',
    decidedBy = null,
    sourceType = 'manual',
    sourceRef = null,
    validFrom = null,
    anchors = [],
    tags = [],
    affects = [],
    supersedes = [],
    conflictsWith = [],
    kbDir,
    repoRoot,
    store,
    catalogPath,
    autoCommit = false,
    recordLedger = true,
    syncAfter = true,
    ledgerSourceId = null,
  } = options;

  const tenant = sanitizeTenantSlug(rawTenant || 'default');
  const root = repoRoot || path.resolve(kbDir, '..');
  const today = validFrom || new Date().toISOString().slice(0, 10);
  const slug = rawSlug
    ? ensurePrefix(rawSlug, 'decision')
    : ensurePrefix(`dec-${today}-${slugify(title, 48)}`, 'decision');

  const bodyLines = [`# ${title}`, ''];
  if (context) {
    bodyLines.push('## Contexto', context.trim(), '');
  }
  bodyLines.push('## Decisão', String(decision || title).trim(), '');
  if (impact) {
    bodyLines.push('## Impacto', impact.trim(), '');
  }
  const affectsList = asStringArray(affects);
  if (affectsList.length > 0) {
    bodyLines.push('## Componentes Afetados');
    for (const a of affectsList) bodyLines.push(`- \`${formatWikilink(a)}\``);
    bodyLines.push('');
  }

  const relations = {};
  if (affectsList.length > 0) relations.decides_on = affectsList;
  const conflictsList = asStringArray(conflictsWith);
  if (conflictsList.length > 0) relations.conflicts_with = conflictsList;

  const decisionNode = writeNode({
    tenant,
    type: 'decision',
    slug,
    title,
    body: bodyLines.join('\n'),
    status: 'active',
    sourceType,
    sourceRef,
    decidedBy,
    validFrom: today,
    anchors,
    tags,
    relations,
    kbDir,
    repoRoot: root,
    store,
    catalogPath,
    autoCommit: false,
    recordLedger: false,
    syncAfter: true,
  });

  const filesTouched = [decisionNode.filePath];
  const supersededNodes = [];
  for (const oldId of asStringArray(supersedes)) {
    const sup = supersedeNode({
      targetId: oldId,
      tenant,
      supersededById: decisionNode.canonicalId,
      reason: `Substituído pela decisão "${title}"`,
      kbDir,
      repoRoot: root,
      store,
      catalogPath,
      autoCommit: false,
      recordLedger: false,
      syncAfter: false,
    });
    supersededNodes.push(sup);
    filesTouched.push(sup.filePath);
  }

  if (syncAfter) {
    syncMarkdownToStore({ kbDir, repoRoot: root, store, catalogPath });
  }

  let ledgerEntry = null;
  if (recordLedger) {
    const allNodeIds = [decisionNode.canonicalId, ...supersededNodes.map(s => s.supersededId)];
    ledgerEntry = store.upsertLedgerEntry({
      tenant,
      kind: 'decision',
      source_type: sourceType || 'manual',
      source_id: ledgerSourceId || `decision:${decisionNode.canonicalId}`,
      source_url: sourceRef || null,
      actor: Array.isArray(decidedBy) ? decidedBy.join(', ') : (decidedBy || 'system'),
      summary: `Decisão: ${title}${supersededNodes.length ? ` (substituiu ${supersededNodes.map(s => s.supersededId).join(', ')})` : ''}`,
      content_hash: sha256(`${title}\n${decision}\n${context}`),
      node_ids: allNodeIds,
      payload: {
        decision_id: decisionNode.canonicalId,
        anchors: decisionNode.anchors,
        supersedes: supersededNodes.map(s => s.supersededId),
        conflicts_with: conflictsList,
      },
    });
    filesTouched.push(appendLedgerJsonl(kbDir, tenant, ledgerEntry));
  }

  let commit = null;
  if (autoCommit) {
    commit = atomicCommit({
      repoRoot: root,
      files: filesTouched,
      message: `brain(${tenant}): decision ${decisionNode.slug}`,
    });
  }

  return { decisionNode, supersededNodes, ledgerEntry, commit };
}

function recordObservation({
  tenant: rawTenant,
  summary,
  detail = '',
  actor = 'system',
  sourceType = 'manual',
  sourceId = null,
  sourceUrl = null,
  relatedNodes = [],
  anchors = [],
  kbDir,
  repoRoot,
  store,
  autoCommit = false,
}) {
  const tenant = sanitizeTenantSlug(rawTenant || 'default');
  const root = repoRoot || path.resolve(kbDir, '..');
  ensureTenantReady(kbDir, tenant);

  const resolvedIds = [];
  for (const ref of asStringArray(relatedNodes)) {
    const r = store.resolveNodeId(ref, tenant);
    resolvedIds.push(r.id || ref);
  }

  const normAnchors = asStringArray(anchors).map(normalizeAnchor).filter(Boolean);
  const contentHash = sha256(`${tenant}\n${summary}\n${detail}`);

  const ledgerEntry = store.upsertLedgerEntry({
    tenant,
    kind: 'observation',
    source_type: sourceType || 'manual',
    source_id: sourceId || null,
    source_url: sourceUrl || null,
    actor,
    summary,
    content_hash: contentHash,
    node_ids: resolvedIds,
    payload: { detail, anchors: normAnchors },
  });

  const jsonlPath = appendLedgerJsonl(kbDir, tenant, ledgerEntry);
  let commit = null;
  if (autoCommit) {
    commit = atomicCommit({
      repoRoot: root,
      files: [jsonlPath],
      message: `brain(${tenant}): observe ${slugify(summary, 40)}`,
    });
  }

  return { ledgerEntry, ledgerFile: jsonlPath, commit };
}

function appendUpdateToNode({
  targetId,
  tenant = null,
  updateTitle = null,
  updateText,
  sourceType = 'manual',
  sourceRef = null,
  extraAnchors = [],
  kbDir,
  repoRoot,
  store,
  catalogPath,
  autoCommit = false,
  syncAfter = true,
}) {
  const root = repoRoot || path.resolve(kbDir, '..');
  const target = store.getNode(targetId, tenant);
  if (!target || target.ambiguous || !target.path) {
    throw new Error(`Nó alvo para atualização não encontrado ou ambíguo: "${targetId}"`);
  }

  const absPath = path.resolve(root, target.path);
  if (!fs.existsSync(absPath)) {
    throw new Error(`Arquivo não encontrado: ${absPath}`);
  }

  const raw = fs.readFileSync(absPath, 'utf8');
  const { frontmatter } = parseFrontmatter(raw);
  const mergedAnchors = Array.from(new Set([
    ...asStringArray(frontmatter.anchors).map(normalizeAnchor).filter(Boolean),
    ...asStringArray(extraAnchors).map(normalizeAnchor).filter(Boolean),
  ]));

  const today = new Date().toISOString().slice(0, 10);
  const updates = { updated_at: today };
  if (mergedAnchors.length > 0) updates.anchors = mergedAnchors;

  let next = updateFrontmatterField(raw, updates);
  const heading = updateTitle
    ? `## Atualização (${today} — ${sourceType}): ${updateTitle}`
    : `## Atualização (${today} — ${sourceType})`;
  next += `\n${heading}\n${String(updateText || '').trim()}\n`;
  if (sourceRef) {
    next += `\n- **Fonte:** ${sourceRef}\n`;
  }

  fs.writeFileSync(absPath, next, 'utf8');

  if (syncAfter) {
    syncMarkdownToStore({ kbDir, repoRoot: root, store, catalogPath });
  }

  let commit = null;
  if (autoCommit) {
    commit = atomicCommit({
      repoRoot: root,
      files: [absPath],
      message: `brain(${target.tenant}): update ${target.id}`,
    });
  }

  return { canonicalId: target.id, filePath: absPath, anchors: mergedAnchors, commit };
}

module.exports = {
  slugify,
  ensurePrefix,
  serializeFrontmatter,
  appendLedgerJsonl,
  writeNode,
  recordDecision,
  supersedeNode,
  recordObservation,
  appendUpdateToNode,
};
