'use strict';

const crypto = require('crypto');
const { sanitizeTenantSlug } = require('../tenant');
const { normalizeAnchor, asStringArray } = require('../ontology');

const VALID_SOURCE_TYPES = new Set([
  'meeting',
  'teams',
  'jira',
  'azdo_pr',
  'azdo_wiki',
  'code',
  'manual',
]);

function sha256(str) {
  return crypto.createHash('sha256').update(str, 'utf8').digest('hex');
}

function validateAndNormalizeSignal(raw) {
  if (!raw || typeof raw !== 'object') {
    throw new Error('KnowledgeSignal deve ser um objeto.');
  }

  const tenant = sanitizeTenantSlug(raw.tenant);
  if (!tenant) {
    throw new Error('KnowledgeSignal.tenant é obrigatório.');
  }

  const sourceId = String(raw.source_id || '').trim();
  if (!sourceId) {
    throw new Error('KnowledgeSignal.source_id é obrigatório.');
  }

  const rawContent = String(raw.raw_content || '').replace(/^\uFEFF/, '');
  if (!rawContent.trim()) {
    throw new Error('KnowledgeSignal.raw_content não pode estar vazio.');
  }

  const requestedType = String(raw.source_type || 'manual').trim().toLowerCase();
  const sourceType = VALID_SOURCE_TYPES.has(requestedType) ? requestedType : 'manual';

  let timestamp = new Date().toISOString();
  if (raw.timestamp) {
    const parsed = new Date(raw.timestamp);
    if (!Number.isNaN(parsed.getTime())) timestamp = parsed.toISOString();
  }

  const authors = Array.from(new Set(asStringArray(raw.authors)));
  const hintsIn = raw.hints && typeof raw.hints === 'object' ? raw.hints : {};
  const hints = {
    anchors: Array.from(new Set(asStringArray(hintsIn.anchors).map(normalizeAnchor).filter(Boolean))),
    tags: Array.from(new Set(asStringArray(hintsIn.tags))),
    project_key: hintsIn.project_key ? String(hintsIn.project_key).trim() : null,
    repo: hintsIn.repo ? String(hintsIn.repo).trim() : null,
    channel: hintsIn.channel ? String(hintsIn.channel).trim() : null,
  };

  const title = raw.title ? String(raw.title).trim() : sourceId;
  const sourceUrl = raw.source_url ? String(raw.source_url).trim() : null;
  const contentHash = sha256(`${tenant}\n${sourceId}\n${rawContent}`);

  return {
    tenant,
    source_type: sourceType,
    source_id: sourceId,
    source_url: sourceUrl,
    timestamp,
    authors,
    title,
    raw_content: rawContent,
    hints,
    content_hash: contentHash,
  };
}

module.exports = { VALID_SOURCE_TYPES, validateAndNormalizeSignal };
