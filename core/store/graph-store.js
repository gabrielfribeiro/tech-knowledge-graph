'use strict';

class NotImplementedError extends Error {
  constructor(methodName) {
    super(`GraphStore.${methodName}() must be implemented by concrete store adapter.`);
    this.name = 'NotImplementedError';
  }
}

/**
 * Storage-agnostic interface for the Knowledge Graph Engine.
 * Today implemented by SqliteGraphStore (zero-infra local engine using node:sqlite).
 * Ready to be swapped for PostgresGraphStore when scaling to live multi-team API/MCP.
 */
class GraphStore {
  init() {
    throw new NotImplementedError('init');
  }

  close() {
    throw new NotImplementedError('close');
  }

  runInTransaction(_fn) {
    throw new NotImplementedError('runInTransaction');
  }

  upsertTenant(_tenant) {
    throw new NotImplementedError('upsertTenant');
  }

  listTenants() {
    throw new NotImplementedError('listTenants');
  }

  getNodeHashes(_originKind) {
    throw new NotImplementedError('getNodeHashes');
  }

  upsertNode(_node) {
    throw new NotImplementedError('upsertNode');
  }

  deleteNodesByIds(_ids) {
    throw new NotImplementedError('deleteNodesByIds');
  }

  replaceExplicitEdgesForSource(_sourceId, _edges) {
    throw new NotImplementedError('replaceExplicitEdgesForSource');
  }

  replaceAnchorsForNode(_nodeId, _anchors) {
    throw new NotImplementedError('replaceAnchorsForNode');
  }

  rebuildAnchorFederation() {
    throw new NotImplementedError('rebuildAnchorFederation');
  }

  resolveNodeId(_idOrSlug, _preferredTenant) {
    throw new NotImplementedError('resolveNodeId');
  }

  getNode(_idOrSlug, _preferredTenant) {
    throw new NotImplementedError('getNode');
  }

  search(_query, _options) {
    throw new NotImplementedError('search');
  }

  getSubgraph(_idOrSlug, _options) {
    throw new NotImplementedError('getSubgraph');
  }

  findByAnchor(_anchorOrPrefix) {
    throw new NotImplementedError('findByAnchor');
  }

  whoKnows(_topicOrId, _options) {
    throw new NotImplementedError('whoKnows');
  }

  listConflicts(_options) {
    throw new NotImplementedError('listConflicts');
  }

  getStats(_options) {
    throw new NotImplementedError('getStats');
  }

  getCheckpoint(_connectorId, _tenant) {
    throw new NotImplementedError('getCheckpoint');
  }

  setCheckpoint(_connectorId, _tenant, _cursorValue, _stats) {
    throw new NotImplementedError('setCheckpoint');
  }

  exportGraphSnapshot(_options) {
    throw new NotImplementedError('exportGraphSnapshot');
  }

  upsertLedgerEntry(_entry) {
    throw new NotImplementedError('upsertLedgerEntry');
  }

  getLedgerBySourceId(_tenant, _sourceId) {
    throw new NotImplementedError('getLedgerBySourceId');
  }

  queryLedger(_options) {
    throw new NotImplementedError('queryLedger');
  }
}

module.exports = { GraphStore, NotImplementedError };
