'use strict';

const { DEPRECATED_STATUSES } = require('../ontology');
const { extractMetrics } = require('./extractor');

function tokenize(text) {
  const stop = new Set(['de', 'do', 'da', 'dos', 'das', 'em', 'no', 'na', 'para', 'com', 'que', 'por', 'uma', 'uns', 'ser', 'foi', 'vai']);
  return String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .split(/[^a-z0-9]+/)
    .filter(t => t.length >= 3 && !stop.has(t));
}

function jaccard(aTokens, bTokens) {
  const a = new Set(aTokens);
  const b = new Set(bTokens);
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}

function findMetricDivergences(existingBody, newMetrics) {
  const divergences = [];
  const oldMetrics = extractMetrics(existingBody);

  if (newMetrics.percents.length > 0 && oldMetrics.percents.length > 0) {
    for (const np of newMetrics.percents) {
      if (!oldMetrics.percents.some(op => Math.abs(op - np) < 0.001)) {
        divergences.push(`Percentual divergente: existente=${oldMetrics.percents.join('/')}%, novo=${np}%`);
      }
    }
  }

  if (newMetrics.durations.length > 0 && oldMetrics.durations.length > 0) {
    for (const nd of newMetrics.durations) {
      const sameUnit = oldMetrics.durations.filter(od => od.unit === nd.unit);
      if (sameUnit.length > 0 && !sameUnit.some(od => od.value === nd.value)) {
        divergences.push(`Prazo divergente (${nd.unit}): existente=${sameUnit.map(s => s.value).join('/')}, novo=${nd.value}`);
      }
    }
  }

  if (newMetrics.currencies.length > 0 && oldMetrics.currencies.length > 0) {
    for (const nc of newMetrics.currencies) {
      if (!oldMetrics.currencies.some(oc => Math.abs(oc - nc) < 0.01)) {
        divergences.push(`Valor divergente (R$): existente=${oldMetrics.currencies.join('/')}, novo=${nc}`);
      }
    }
  }

  return divergences;
}

function resolveExtractedItem(item, signal, store) {
  const candidates = new Map(); // id -> { node, matchScore, via }

  const isActive = (node) => {
    if (!node || node.ambiguous) return false;
    return !DEPRECATED_STATUSES.has(String(node.status || 'active').toLowerCase());
  };

  // 1. Match by explicit wikilinks
  for (const link of item.wikilinks || []) {
    const node = store.getNode(link, signal.tenant);
    if (isActive(node)) {
      candidates.set(node.id, { node, matchScore: 1.0, via: `wikilink:${link}` });
    }
  }

  // 2. Match by shared business/domain anchors (only normative nodes in same tenant)
  for (const anchor of item.anchors || []) {
    // Generic db:table/* anchors alone shouldn't imply two rules are the same rule unless text matches too
    const isSpecificAnchor = !anchor.startsWith('db:table/') && !anchor.startsWith('jira:');
    const rows = store.findByAnchor(anchor);
    for (const r of rows) {
      if (r.tenant !== signal.tenant) continue;
      if (r.type !== 'rule' && r.type !== 'decision') continue;
      const full = store.getNode(r.id);
      if (!isActive(full)) continue;
      if (isSpecificAnchor) {
        const existing = candidates.get(full.id);
        if (!existing || existing.matchScore < 0.9) {
          candidates.set(full.id, { node: full, matchScore: 0.9, via: `anchor:${anchor}` });
        }
      }
    }
  }

  // 3. Match by FTS5 similarity
  const itemTokens = tokenize(`${item.title} ${item.text}`);
  const ftsHits = store.search(item.title, { tenant: signal.tenant, limit: 5 });
  for (const hit of ftsHits) {
    if (hit.type !== 'rule' && hit.type !== 'decision') continue;
    const full = store.getNode(hit.id);
    if (!isActive(full)) continue;
    const score = jaccard(tokenize(full.title), tokenize(item.title));
    const bodyScore = jaccard(tokenize(`${full.title} ${full.body}`), itemTokens);
    const best = Math.max(score, bodyScore);
    if (best >= 0.35) {
      const existing = candidates.get(full.id);
      if (!existing || existing.matchScore < best) {
        candidates.set(full.id, { node: full, matchScore: best, via: `fts:${Math.round(best * 100)}%` });
      }
    }
  }

  if (candidates.size === 0) {
    return { action: 'NEW', targetNode: null, divergences: [], reason: 'Nenhum nó normativo ativo equivalente encontrado.' };
  }

  const best = Array.from(candidates.values()).sort((a, b) => b.matchScore - a.matchScore)[0];
  const targetNode = best.node;

  if (item.hasSupersedeCue) {
    return {
      action: 'SUPERSEDE',
      targetNode,
      divergences: [],
      reason: `Sinal indica substituição explícita de ${targetNode.id} (${best.via}).`,
    };
  }

  const divergences = findMetricDivergences(targetNode.body, item.metrics || { percents: [], durations: [], currencies: [] });
  if (divergences.length > 0) {
    return {
      action: 'DRIFT',
      targetNode,
      divergences,
      reason: `Divergência detectada contra ${targetNode.id} (${best.via}): ${divergences.join('; ')}`,
    };
  }

  return {
    action: 'UPDATE',
    targetNode,
    divergences: [],
    reason: `Compatível com nó existente ${targetNode.id} (${best.via}).`,
  };
}

module.exports = { resolveExtractedItem, findMetricDivergences };
