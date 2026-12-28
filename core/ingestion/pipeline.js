'use strict';

const path = require('path');
const { validateAndNormalizeSignal } = require('./signal-schema');
const { evaluateNoise } = require('./noise-gate');
const { extractKnowledgeFromSignal } = require('./extractor');
const { resolveExtractedItem } = require('./entity-resolver');
const {
  slugify,
  writeNode,
  recordDecision,
  supersedeNode,
  appendUpdateToNode,
  appendLedgerJsonl,
} = require('../writer');
const { syncMarkdownToStore } = require('../sync');
const { atomicCommit } = require('../git-commit');

function ingestSignal(rawSignal, options = {}) {
  const {
    kbDir,
    repoRoot,
    store,
    dryRun = false,
    autoCommit = false,
    customExtractor = null,
    catalogPath,
  } = options;

  if (!kbDir || !store) {
    throw new Error('ingestSignal requer kbDir e store.');
  }
  const root = repoRoot || path.resolve(kbDir, '..');

  // 1. Validate & normalize envelope
  const signal = validateAndNormalizeSignal(rawSignal);

  // 2. Idempotency check via Transaction Ledger
  const prevEntry = store.getLedgerBySourceId(signal.tenant, signal.source_id);
  if (prevEntry && prevEntry.content_hash === signal.content_hash) {
    return {
      status: 'SKIPPED_DUPLICATE',
      tenant: signal.tenant,
      source_id: signal.source_id,
      ledger_entry_id: prevEntry.entry_id,
      actions: [],
      affected_nodes: [],
    };
  }

  // 3. Noise gate
  const noise = evaluateNoise(signal);
  if (!noise.pass) {
    return {
      status: 'SKIPPED_NOISE',
      tenant: signal.tenant,
      source_id: signal.source_id,
      reason: noise.reason,
      actions: [],
      affected_nodes: [],
    };
  }

  // 4. Extract structured items
  const extracted = extractKnowledgeFromSignal(signal, { customExtractor });

  const actions = [];
  const affectedNodes = new Set();
  const filesTouched = [];
  const datePrefix = signal.timestamp.slice(0, 10);

  // 5. Resolve & apply each extracted item
  for (const item of extracted.items) {
    if (item.type === 'observation') {
      actions.push({
        action: 'OBSERVATION',
        type: 'observation',
        title: item.title,
        reason: 'Sinal registrado no Transaction Ledger sem criar arquivo Markdown redundante.',
      });
      continue;
    }

    const resolution = resolveExtractedItem(item, signal, store);
    const actors = item.authors && item.authors.length ? item.authors : signal.authors;

    if (dryRun) {
      actions.push({
        action: resolution.action,
        type: item.type,
        title: item.title,
        target_id: resolution.targetNode ? resolution.targetNode.id : null,
        anchors: item.anchors,
        divergences: resolution.divergences,
        reason: resolution.reason,
      });
      continue;
    }

    if (resolution.action === 'NEW') {
      if (item.type === 'decision') {
        const res = recordDecision({
          tenant: signal.tenant,
          title: item.title,
          decision: item.text,
          context: `Extraído de \`${signal.source_type}\` (${signal.source_id}).`,
          decidedBy: actors.length ? actors : null,
          sourceType: signal.source_type,
          sourceRef: signal.source_url || signal.source_id,
          validFrom: datePrefix,
          anchors: item.anchors,
          tags: item.tags,
          kbDir,
          repoRoot: root,
          store,
          catalogPath,
          autoCommit: false,
          recordLedger: false,
          syncAfter: true,
        });
        affectedNodes.add(res.decisionNode.canonicalId);
        filesTouched.push(res.decisionNode.filePath);
        actions.push({
          action: 'NEW',
          type: 'decision',
          node_id: res.decisionNode.canonicalId,
          title: item.title,
          reason: resolution.reason,
        });
      } else {
        const slug = `rule-${slugify(item.title, 48)}`;
        const res = writeNode({
          tenant: signal.tenant,
          type: 'rule',
          slug,
          title: item.title,
          body: `# ${item.title}\n\n${item.text}\n`,
          status: 'active',
          sourceType: signal.source_type,
          sourceRef: signal.source_url || signal.source_id,
          decidedBy: actors.length ? actors : null,
          validFrom: datePrefix,
          anchors: item.anchors,
          tags: item.tags,
          kbDir,
          repoRoot: root,
          store,
          catalogPath,
          autoCommit: false,
          recordLedger: false,
          syncAfter: true,
        });
        affectedNodes.add(res.canonicalId);
        filesTouched.push(res.filePath);
        actions.push({
          action: 'NEW',
          type: 'rule',
          node_id: res.canonicalId,
          title: item.title,
          reason: resolution.reason,
        });
      }
    } else if (resolution.action === 'UPDATE') {
      const res = appendUpdateToNode({
        targetId: resolution.targetNode.id,
        tenant: signal.tenant,
        updateTitle: signal.title,
        updateText: item.text,
        sourceType: signal.source_type,
        sourceRef: signal.source_url || signal.source_id,
        extraAnchors: item.anchors,
        kbDir,
        repoRoot: root,
        store,
        catalogPath,
        autoCommit: false,
        syncAfter: true,
      });
      affectedNodes.add(res.canonicalId);
      filesTouched.push(res.filePath);
      actions.push({
        action: 'UPDATE',
        type: resolution.targetNode.type,
        node_id: res.canonicalId,
        title: item.title,
        reason: resolution.reason,
      });
    } else if (resolution.action === 'SUPERSEDE') {
      const res = recordDecision({
        tenant: signal.tenant,
        title: item.title,
        decision: item.text,
        context: `Extraído de \`${signal.source_type}\` (${signal.source_id}). Substitui \`${resolution.targetNode.id}\`.`,
        decidedBy: actors.length ? actors : null,
        sourceType: signal.source_type,
        sourceRef: signal.source_url || signal.source_id,
        validFrom: datePrefix,
        anchors: item.anchors,
        tags: item.tags,
        supersedes: [resolution.targetNode.id],
        kbDir,
        repoRoot: root,
        store,
        catalogPath,
        autoCommit: false,
        recordLedger: false,
        syncAfter: true,
      });
      affectedNodes.add(res.decisionNode.canonicalId);
      affectedNodes.add(resolution.targetNode.id);
      filesTouched.push(res.decisionNode.filePath);
      for (const s of res.supersededNodes) filesTouched.push(s.filePath);
      actions.push({
        action: 'SUPERSEDE',
        type: 'decision',
        node_id: res.decisionNode.canonicalId,
        target_id: resolution.targetNode.id,
        title: item.title,
        reason: resolution.reason,
      });
    } else if (resolution.action === 'DRIFT') {
      const res = recordDecision({
        tenant: signal.tenant,
        title: item.title,
        decision: item.text,
        context: `⚠️ **DRIFT DETECTADO** contra \`${resolution.targetNode.id}\`: ${resolution.divergences.join('; ')}\n\nFonte: \`${signal.source_type}\` (${signal.source_id}).`,
        decidedBy: actors.length ? actors : null,
        sourceType: signal.source_type,
        sourceRef: signal.source_url || signal.source_id,
        validFrom: datePrefix,
        anchors: Array.from(new Set([...(item.anchors || []), ...(resolution.targetNode.anchors || [])])),
        tags: Array.from(new Set([...(item.tags || []), 'drift'])),
        conflictsWith: [resolution.targetNode.id],
        kbDir,
        repoRoot: root,
        store,
        catalogPath,
        autoCommit: false,
        recordLedger: false,
        syncAfter: true,
      });
      affectedNodes.add(res.decisionNode.canonicalId);
      affectedNodes.add(resolution.targetNode.id);
      filesTouched.push(res.decisionNode.filePath);
      actions.push({
        action: 'DRIFT',
        type: 'decision',
        node_id: res.decisionNode.canonicalId,
        target_id: resolution.targetNode.id,
        divergences: resolution.divergences,
        title: item.title,
        reason: resolution.reason,
      });
    }
  }

  if (dryRun) {
    return {
      status: 'DRY_RUN',
      tenant: signal.tenant,
      source_id: signal.source_id,
      title: signal.title,
      noise_score: noise.score,
      speakers: extracted.speakers,
      anchors: extracted.anchors,
      actions,
      affected_nodes: [],
    };
  }

  // 6. Write consolidated Transaction Ledger entry (1 row per source_id with embedded history)
  const hasDecisionOrRule = actions.some(a => a.action !== 'OBSERVATION');
  const ledgerEntry = store.upsertLedgerEntry({
    tenant: signal.tenant,
    kind: hasDecisionOrRule ? 'ingestion' : 'observation',
    source_type: signal.source_type,
    source_id: signal.source_id,
    source_url: signal.source_url,
    actor: extracted.speakers.length ? extracted.speakers.join(', ') : (signal.authors.join(', ') || 'system'),
    summary: extracted.summary,
    content_hash: signal.content_hash,
    node_ids: Array.from(affectedNodes),
    payload: {
      title: signal.title,
      actions,
      anchors: extracted.anchors,
      noise_score: noise.score,
    },
  });
  const jsonlPath = appendLedgerJsonl(kbDir, signal.tenant, ledgerEntry);
  filesTouched.push(jsonlPath);

  // 7. Ensure SQLite FTS5 & anchor federation are fully synced
  syncMarkdownToStore({ kbDir, repoRoot: root, store, catalogPath });

  // 8. Optional atomic Git commit
  let commit = null;
  if (autoCommit) {
    commit = atomicCommit({
      repoRoot: root,
      files: filesTouched,
      message: `brain(${signal.tenant}): ingest ${signal.source_id}`,
    });
  }

  return {
    status: 'INGESTED',
    tenant: signal.tenant,
    source_id: signal.source_id,
    title: signal.title,
    speakers: extracted.speakers,
    anchors: extracted.anchors,
    actions,
    affected_nodes: Array.from(affectedNodes),
    ledger_entry: ledgerEntry,
    commit,
  };
}

function ingestBatch(rawSignals, options = {}) {
  const results = [];
  let ingested = 0;
  let skippedDuplicate = 0;
  let skippedNoise = 0;
  let drifts = 0;
  const affected = new Set();

  for (const sig of rawSignals || []) {
    const res = ingestSignal(sig, options);
    results.push(res);
    if (res.status === 'INGESTED') ingested++;
    else if (res.status === 'SKIPPED_DUPLICATE') skippedDuplicate++;
    else if (res.status === 'SKIPPED_NOISE') skippedNoise++;
    for (const a of res.actions || []) {
      if (a.action === 'DRIFT') drifts++;
    }
    for (const id of res.affected_nodes || []) affected.add(id);
  }

  return {
    total: (rawSignals || []).length,
    ingested,
    skipped_duplicate: skippedDuplicate,
    skipped_noise: skippedNoise,
    drifts,
    affected_nodes: Array.from(affected),
    results,
  };
}

module.exports = { ingestSignal, ingestBatch };
