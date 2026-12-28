'use strict';

const { ingestBatch } = require('../ingestion/pipeline');

/**
 * Base contract for every inbound connector (transcript-drop, Azure DevOps, Jira, Teams).
 * Concrete connectors only need to implement fetchSignals({ tenant, cursor, config })
 * and return { signals, nextCursor }.
 */
class BaseConnector {
  constructor(id) {
    this.id = id;
  }

  fetchSignals(_context) {
    throw new Error(`Connector "${this.id}" must implement fetchSignals().`);
  }

  run({ tenant, store, kbDir, repoRoot, dryRun = false, autoCommit = false, config = {}, customExtractor = null, catalogPath }) {
    const checkpoint = store.getCheckpoint(this.id, tenant);
    const cursor = checkpoint ? checkpoint.cursor_value : null;

    const fetched = this.fetchSignals({ tenant, cursor, config }) || { signals: [], nextCursor: cursor };
    const signals = Array.isArray(fetched.signals) ? fetched.signals : [];
    const nextCursor = fetched.nextCursor !== undefined ? fetched.nextCursor : new Date().toISOString();

    const batch = ingestBatch(signals, {
      kbDir,
      repoRoot,
      store,
      dryRun,
      autoCommit,
      customExtractor,
      catalogPath,
    });

    const summary = {
      connector_id: this.id,
      tenant,
      dry_run: dryRun,
      fetched: signals.length,
      ingested: batch.ingested,
      skipped_duplicate: batch.skipped_duplicate,
      skipped_noise: batch.skipped_noise,
      drifts: batch.drifts,
      affected_nodes: batch.affected_nodes,
      results: batch.results,
    };

    if (!dryRun) {
      store.setCheckpoint(this.id, tenant, nextCursor, {
        fetched: summary.fetched,
        ingested: summary.ingested,
        skipped_duplicate: summary.skipped_duplicate,
        skipped_noise: summary.skipped_noise,
        drifts: summary.drifts,
      });
    }

    return summary;
  }
}

module.exports = { BaseConnector };
