'use strict';

const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { GraphStore } = require('./graph-store');
const { normalizeAnchor, parseNodeRef, DEPRECATED_STATUSES } = require('../ontology');

function plain(row) {
  return row ? { ...row } : null;
}

function parseJsonSafe(raw, fallback) {
  if (!raw || typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw);
  } catch (_) {
    return fallback;
  }
}

function normalizeNodeRow(row) {
  if (!row) return null;
  const r = plain(row);
  return {
    id: r.id,
    slug: r.slug,
    tenant: r.tenant,
    type: r.type,
    title: r.title,
    path: r.path || null,
    status: r.status || 'active',
    source_type: r.source_type || 'manual',
    source_ref: r.source_ref || null,
    decided_by: r.decided_by || null,
    valid_from: r.valid_from || null,
    updated_at: r.updated_at || null,
    content_hash: r.content_hash,
    origin_kind: r.origin_kind || 'markdown',
    tags: parseJsonSafe(r.tags_json, []),
    metadata: parseJsonSafe(r.metadata_json, {}),
    body: r.body || '',
  };
}

class SqliteGraphStore extends GraphStore {
  constructor(dbPath) {
    super();
    this.dbPath = dbPath;
    this.db = null;
    this._inTx = false;
  }

  init() {
    if (this.dbPath !== ':memory:') {
      const dir = path.dirname(this.dbPath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
    }

    this.db = new DatabaseSync(this.dbPath);
    if (this.dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;');
      this.db.exec('PRAGMA synchronous = NORMAL;');
    }

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS tenants (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT DEFAULT '',
        config_json TEXT DEFAULT '{}',
        updated_at TEXT
      );

      CREATE TABLE IF NOT EXISTS nodes (
        id TEXT PRIMARY KEY,
        slug TEXT NOT NULL,
        tenant TEXT NOT NULL,
        type TEXT NOT NULL,
        title TEXT NOT NULL,
        path TEXT,
        status TEXT DEFAULT 'active',
        source_type TEXT DEFAULT 'manual',
        source_ref TEXT,
        decided_by TEXT,
        valid_from TEXT,
        updated_at TEXT,
        content_hash TEXT NOT NULL,
        origin_kind TEXT NOT NULL DEFAULT 'markdown',
        tags_json TEXT DEFAULT '[]',
        metadata_json TEXT DEFAULT '{}',
        body TEXT NOT NULL DEFAULT ''
      );

      CREATE INDEX IF NOT EXISTS idx_nodes_tenant ON nodes(tenant);
      CREATE INDEX IF NOT EXISTS idx_nodes_slug ON nodes(slug);
      CREATE INDEX IF NOT EXISTS idx_nodes_type ON nodes(type);
      CREATE INDEX IF NOT EXISTS idx_nodes_status ON nodes(status);

      CREATE TABLE IF NOT EXISTS edges (
        source_id TEXT NOT NULL,
        target_id TEXT NOT NULL,
        relation TEXT NOT NULL,
        origin TEXT NOT NULL DEFAULT 'explicit',
        anchor_key TEXT,
        PRIMARY KEY (source_id, target_id, relation)
      );

      CREATE INDEX IF NOT EXISTS idx_edges_source ON edges(source_id, relation);
      CREATE INDEX IF NOT EXISTS idx_edges_target ON edges(target_id, relation);
      CREATE INDEX IF NOT EXISTS idx_edges_origin ON edges(origin);

      CREATE TABLE IF NOT EXISTS node_anchors (
        node_id TEXT NOT NULL,
        anchor TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'ref',
        PRIMARY KEY (node_id, anchor)
      );

      CREATE INDEX IF NOT EXISTS idx_node_anchors_anchor ON node_anchors(anchor);

      CREATE VIRTUAL TABLE IF NOT EXISTS nodes_fts USING fts5(
        id UNINDEXED,
        slug UNINDEXED,
        tenant UNINDEXED,
        type UNINDEXED,
        title,
        tags,
        anchors,
        body,
        tokenize='unicode61 remove_diacritics 2'
      );

      CREATE TABLE IF NOT EXISTS connector_checkpoints (
        connector_id TEXT NOT NULL,
        tenant TEXT NOT NULL,
        cursor_value TEXT,
        last_sync_at TEXT NOT NULL,
        stats_json TEXT DEFAULT '{}',
        PRIMARY KEY (connector_id, tenant)
      );

      CREATE TABLE IF NOT EXISTS ledger_entries (
        entry_id TEXT PRIMARY KEY,
        tenant TEXT NOT NULL,
        kind TEXT NOT NULL,
        source_type TEXT DEFAULT 'manual',
        source_id TEXT,
        source_url TEXT,
        actor TEXT DEFAULT 'system',
        summary TEXT NOT NULL,
        content_hash TEXT,
        node_ids_json TEXT DEFAULT '[]',
        payload_json TEXT DEFAULT '{}',
        history_json TEXT DEFAULT '[]',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_ledger_tenant_time ON ledger_entries(tenant, updated_at DESC);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_ledger_tenant_source ON ledger_entries(tenant, source_id) WHERE source_id IS NOT NULL;
    `);

    this._prepareStatements();
    return this;
  }

  _prepareStatements() {
    this._stmts = {
      upsertTenant: this.db.prepare(`
        INSERT INTO tenants (id, name, description, config_json, updated_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          description = excluded.description,
          config_json = excluded.config_json,
          updated_at = excluded.updated_at
      `),
      upsertNode: this.db.prepare(`
        INSERT INTO nodes (
          id, slug, tenant, type, title, path, status, source_type, source_ref,
          decided_by, valid_from, updated_at, content_hash, origin_kind,
          tags_json, metadata_json, body
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          slug = excluded.slug,
          tenant = excluded.tenant,
          type = excluded.type,
          title = excluded.title,
          path = excluded.path,
          status = excluded.status,
          source_type = excluded.source_type,
          source_ref = excluded.source_ref,
          decided_by = excluded.decided_by,
          valid_from = excluded.valid_from,
          updated_at = excluded.updated_at,
          content_hash = excluded.content_hash,
          origin_kind = excluded.origin_kind,
          tags_json = excluded.tags_json,
          metadata_json = excluded.metadata_json,
          body = excluded.body
      `),
      deleteFts: this.db.prepare('DELETE FROM nodes_fts WHERE id = ?'),
      insertFts: this.db.prepare(`
        INSERT INTO nodes_fts (id, slug, tenant, type, title, tags, anchors, body)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `),
      deleteNode: this.db.prepare('DELETE FROM nodes WHERE id = ?'),
      deleteAnchorsByNode: this.db.prepare('DELETE FROM node_anchors WHERE node_id = ?'),
      insertAnchor: this.db.prepare(`
        INSERT OR REPLACE INTO node_anchors (node_id, anchor, role)
        VALUES (?, ?, ?)
      `),
      deleteExplicitEdgesBySource: this.db.prepare(`
        DELETE FROM edges WHERE source_id = ? AND origin = 'explicit'
      `),
      deleteAnchorEdgesByNode: this.db.prepare(`
        DELETE FROM edges WHERE origin = 'anchor' AND (source_id = ? OR target_id = ?)
      `),
      insertEdge: this.db.prepare(`
        INSERT OR REPLACE INTO edges (source_id, target_id, relation, origin, anchor_key)
        VALUES (?, ?, ?, ?, ?)
      `),
      insertAnchorEdge: this.db.prepare(`
        INSERT OR IGNORE INTO edges (source_id, target_id, relation, origin, anchor_key)
        VALUES (?, ?, 'shares_anchor', 'anchor', ?)
      `),
      getNodeById: this.db.prepare('SELECT * FROM nodes WHERE id = ?'),
      getNodesBySlug: this.db.prepare('SELECT id, slug, tenant, type, title, status FROM nodes WHERE slug = ?'),
      getAnchorsByNode: this.db.prepare('SELECT anchor, role FROM node_anchors WHERE node_id = ? ORDER BY anchor'),
      getEdgesOut: this.db.prepare('SELECT source_id, target_id, relation, origin, anchor_key FROM edges WHERE source_id = ?'),
      getEdgesIn: this.db.prepare('SELECT source_id, target_id, relation, origin, anchor_key FROM edges WHERE target_id = ?'),
      getCheckpoint: this.db.prepare('SELECT * FROM connector_checkpoints WHERE connector_id = ? AND tenant = ?'),
      setCheckpoint: this.db.prepare(`
        INSERT INTO connector_checkpoints (connector_id, tenant, cursor_value, last_sync_at, stats_json)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(connector_id, tenant) DO UPDATE SET
          cursor_value = excluded.cursor_value,
          last_sync_at = excluded.last_sync_at,
          stats_json = excluded.stats_json
      `),
      getLedgerBySource: this.db.prepare('SELECT * FROM ledger_entries WHERE tenant = ? AND source_id = ?'),
      insertLedger: this.db.prepare(`
        INSERT INTO ledger_entries (
          entry_id, tenant, kind, source_type, source_id, source_url, actor,
          summary, content_hash, node_ids_json, payload_json, history_json,
          created_at, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),
      updateLedger: this.db.prepare(`
        UPDATE ledger_entries SET
          kind = ?,
          source_type = ?,
          source_url = ?,
          actor = ?,
          summary = ?,
          content_hash = ?,
          node_ids_json = ?,
          payload_json = ?,
          history_json = ?,
          updated_at = ?
        WHERE entry_id = ?
      `),
    };
  }

  close() {
    if (this.db) {
      this.db.close();
      this.db = null;
    }
  }

  runInTransaction(fn) {
    if (this._inTx) {
      return fn();
    }
    this._inTx = true;
    this.db.exec('BEGIN;');
    try {
      const result = fn();
      this.db.exec('COMMIT;');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK;');
      } catch (_) {}
      throw err;
    } finally {
      this._inTx = false;
    }
  }

  upsertTenant(tenant) {
    const id = String(tenant.id || '').trim().toLowerCase();
    if (!id) throw new Error('Tenant id is required');
    this._stmts.upsertTenant.run(
      id,
      tenant.name || id,
      tenant.description || '',
      JSON.stringify(tenant.config || {}),
      tenant.updated_at || new Date().toISOString()
    );
  }

  listTenants() {
    const rows = this.db.prepare(`
      SELECT
        t.id, t.name, t.description, t.config_json, t.updated_at,
        (SELECT COUNT(*) FROM nodes n WHERE n.tenant = t.id) AS node_count
      FROM tenants t
      ORDER BY t.id
    `).all();
    return rows.map(r => {
      const row = plain(r);
      return {
        id: row.id,
        name: row.name,
        description: row.description,
        config: parseJsonSafe(row.config_json, {}),
        updated_at: row.updated_at,
        node_count: Number(row.node_count || 0),
      };
    });
  }

  getNodeHashes(originKind = null) {
    const rows = originKind
      ? this.db.prepare('SELECT id, content_hash FROM nodes WHERE origin_kind = ?').all(originKind)
      : this.db.prepare('SELECT id, content_hash FROM nodes').all();
    const map = new Map();
    for (const row of rows) {
      map.set(row.id, row.content_hash);
    }
    return map;
  }

  upsertNode(node) {
    const tags = Array.isArray(node.tags) ? node.tags : [];
    const metadata = node.metadata && typeof node.metadata === 'object' ? node.metadata : {};
    const anchorsText = Array.isArray(node.anchors)
      ? node.anchors.map(a => (typeof a === 'string' ? a : a.anchor)).filter(Boolean).join(' ')
      : '';
    const decidedByStr = Array.isArray(node.decided_by)
      ? node.decided_by.join(', ')
      : (node.decided_by || null);

    this.runInTransaction(() => {
      this._stmts.upsertNode.run(
        node.id,
        node.slug,
        node.tenant,
        node.type,
        node.title,
        node.path || null,
        node.status || 'active',
        node.source_type || 'manual',
        node.source_ref || null,
        decidedByStr,
        node.valid_from || null,
        node.updated_at || null,
        node.content_hash,
        node.origin_kind || 'markdown',
        JSON.stringify(tags),
        JSON.stringify(metadata),
        node.body || ''
      );

      this._stmts.deleteFts.run(node.id);
      this._stmts.insertFts.run(
        node.id,
        node.slug,
        node.tenant,
        node.type,
        node.title,
        tags.join(' '),
        anchorsText,
        node.body || ''
      );
    });
  }

  deleteNodesByIds(ids) {
    if (!Array.isArray(ids) || ids.length === 0) return 0;
    let removed = 0;
    this.runInTransaction(() => {
      for (const id of ids) {
        this._stmts.deleteNode.run(id);
        this._stmts.deleteFts.run(id);
        this._stmts.deleteAnchorsByNode.run(id);
        this._stmts.deleteExplicitEdgesBySource.run(id);
        this._stmts.deleteAnchorEdgesByNode.run(id, id);
        removed++;
      }
    });
    return removed;
  }

  replaceExplicitEdgesForSource(sourceId, edges) {
    this.runInTransaction(() => {
      this._stmts.deleteExplicitEdgesBySource.run(sourceId);
      for (const edge of edges || []) {
        if (!edge.target_id || !edge.relation || edge.target_id === sourceId) continue;
        this._stmts.insertEdge.run(
          sourceId,
          edge.target_id,
          edge.relation,
          'explicit',
          edge.anchor_key || null
        );
      }
    });
  }

  replaceAnchorsForNode(nodeId, anchors) {
    this.runInTransaction(() => {
      this._stmts.deleteAnchorsByNode.run(nodeId);
      for (const item of anchors || []) {
        const rawAnchor = typeof item === 'string' ? item : item.anchor;
        const role = typeof item === 'string' ? 'ref' : (item.role || 'ref');
        const anchor = normalizeAnchor(rawAnchor);
        if (!anchor) continue;
        this._stmts.insertAnchor.run(nodeId, anchor, role);
      }
    });
  }

  rebuildAnchorFederation() {
    let created = 0;
    this.runInTransaction(() => {
      this.db.exec("DELETE FROM edges WHERE origin = 'anchor';");

      const pairs = this.db.prepare(`
        SELECT a.node_id AS source_id, b.node_id AS target_id, a.anchor AS anchor_key
        FROM node_anchors a
        JOIN node_anchors b ON a.anchor = b.anchor AND a.node_id < b.node_id
        JOIN nodes na ON na.id = a.node_id
        JOIN nodes nb ON nb.id = b.node_id
      `).all();

      for (const p of pairs) {
        const res = this._stmts.insertAnchorEdge.run(p.source_id, p.target_id, p.anchor_key);
        if (res && res.changes) created += Number(res.changes);
      }
    });
    return created;
  }

  resolveNodeId(idOrSlug, preferredTenant = null) {
    if (!idOrSlug) return { id: null, ambiguous: false, candidates: [] };
    const clean = String(idOrSlug).trim();

    // 1. Exact ID match
    const exact = this._stmts.getNodeById.get(clean);
    if (exact) {
      return { id: exact.id, ambiguous: false, candidates: [exact.id] };
    }

    // 2. Parse optional tenant:slug reference
    const parsed = parseNodeRef(clean);
    if (parsed.tenant && parsed.slug) {
      const candidateId = parsed.tenant === 'shared' ? parsed.slug : `${parsed.tenant}:${parsed.slug}`;
      const row = this._stmts.getNodeById.get(candidateId);
      if (row) return { id: row.id, ambiguous: false, candidates: [row.id] };
    }

    const slug = parsed.slug || clean;

    // 3. Preferred tenant match
    if (preferredTenant) {
      const candidateId = preferredTenant === 'shared' ? slug : `${preferredTenant}:${slug}`;
      const row = this._stmts.getNodeById.get(candidateId);
      if (row) return { id: row.id, ambiguous: false, candidates: [row.id] };
    }

    // 4. Shared match
    const sharedRow = this._stmts.getNodeById.get(slug);
    if (sharedRow) {
      return { id: sharedRow.id, ambiguous: false, candidates: [sharedRow.id] };
    }

    // 5. Slug lookup across all tenants
    const matches = this._stmts.getNodesBySlug.all(slug).map(plain);
    if (matches.length === 1) {
      return { id: matches[0].id, ambiguous: false, candidates: [matches[0].id] };
    }
    if (matches.length > 1) {
      return { id: null, ambiguous: true, candidates: matches.map(m => m.id) };
    }

    return { id: null, ambiguous: false, candidates: [] };
  }

  getNode(idOrSlug, preferredTenant = null) {
    const resolved = this.resolveNodeId(idOrSlug, preferredTenant);
    if (resolved.ambiguous) {
      return { ambiguous: true, candidates: resolved.candidates };
    }
    if (!resolved.id) return null;

    const row = this._stmts.getNodeById.get(resolved.id);
    if (!row) return null;

    const node = normalizeNodeRow(row);
    node.anchors = this._stmts.getAnchorsByNode.all(node.id).map(r => r.anchor);
    node.edges_out = this._stmts.getEdgesOut.all(node.id).map(plain);
    node.edges_in = this._stmts.getEdgesIn.all(node.id).map(plain);
    return node;
  }

  _buildFtsQuery(rawQuery, operator = 'AND') {
    const tokens = String(rawQuery || '')
      .match(/[\p{L}\p{N}_]+/gu);
    if (!tokens || tokens.length === 0) return null;
    const unique = Array.from(new Set(tokens.slice(0, 12)));
    return unique.map(t => `"${t}"*`).join(` ${operator} `);
  }

  _getDeprecatedOutIds() {
    const rows = this.db.prepare("SELECT DISTINCT source_id FROM edges WHERE relation = 'deprecated_by'").all();
    return new Set(rows.map(r => r.source_id));
  }

  search(query, options = {}) {
    const {
      tenant = null,
      type = null,
      includeDeprecated = false,
      limit = 15,
    } = options;

    const maxLimit = Math.max(1, Math.min(Number(limit) || 15, 200));
    const deprecatedByEdge = includeDeprecated ? new Set() : this._getDeprecatedOutIds();

    const executeFts = (ftsExpr) => {
      if (!ftsExpr) return [];
      const whereClauses = ['nodes_fts MATCH ?'];
      const params = [ftsExpr];

      if (tenant) {
        whereClauses.push('n.tenant = ?');
        params.push(tenant);
      }
      if (type) {
        whereClauses.push('n.type = ?');
        params.push(type);
      }
      if (!includeDeprecated) {
        whereClauses.push("LOWER(COALESCE(n.status, 'active')) NOT IN ('deprecated', 'superseded', 'rejected', 'revoked')");
      }

      // Fetch extra rows to compensate if any are filtered by deprecated_by edge
      const sqlLimit = includeDeprecated ? maxLimit : maxLimit * 2;
      params.push(sqlLimit);

      const sql = `
        SELECT
          n.id, n.slug, n.tenant, n.type, n.title, n.status, n.source_type, n.path,
          snippet(nodes_fts, 7, '[', ']', '...', 18) AS snippet,
          bm25(nodes_fts, 0.0, 0.0, 0.0, 0.0, 10.0, 5.0, 6.0, 1.0) AS score
        FROM nodes_fts
        JOIN nodes n ON n.id = nodes_fts.id
        WHERE ${whereClauses.join(' AND ')}
        ORDER BY score ASC
        LIMIT ?
      `;
      try {
        return this.db.prepare(sql).all(...params).map(plain);
      } catch (_) {
        return [];
      }
    };

    let rows = [];
    const andExpr = this._buildFtsQuery(query, 'AND');
    if (andExpr) {
      rows = executeFts(andExpr);
      if (rows.length === 0 && andExpr.includes(' AND ')) {
        const orExpr = this._buildFtsQuery(query, 'OR');
        rows = executeFts(orExpr);
      }
    }

    // Fallback LIKE search for special characters (e.g. anchors like db:oracle/cob.tb_parcelas or slugs with hyphens)
    if (rows.length === 0 && String(query || '').trim()) {
      const pattern = `%${String(query).trim().toLowerCase()}%`;
      const whereClauses = [
        `(LOWER(n.id) LIKE ? OR LOWER(n.slug) LIKE ? OR LOWER(n.title) LIKE ? OR LOWER(n.body) LIKE ? OR EXISTS (SELECT 1 FROM node_anchors na WHERE na.node_id = n.id AND LOWER(na.anchor) LIKE ?))`,
      ];
      const params = [pattern, pattern, pattern, pattern, pattern];

      if (tenant) {
        whereClauses.push('n.tenant = ?');
        params.push(tenant);
      }
      if (type) {
        whereClauses.push('n.type = ?');
        params.push(type);
      }
      if (!includeDeprecated) {
        whereClauses.push("LOWER(COALESCE(n.status, 'active')) NOT IN ('deprecated', 'superseded', 'rejected', 'revoked')");
      }

      const sqlLimit = includeDeprecated ? maxLimit : maxLimit * 2;
      params.push(sqlLimit);

      rows = this.db.prepare(`
        SELECT
          n.id, n.slug, n.tenant, n.type, n.title, n.status, n.source_type, n.path,
          substr(n.body, 1, 160) AS snippet,
          0.0 AS score
        FROM nodes n
        WHERE ${whereClauses.join(' AND ')}
        ORDER BY n.updated_at DESC
        LIMIT ?
      `).all(...params).map(plain);
    }

    const filtered = includeDeprecated
      ? rows
      : rows.filter(r => !deprecatedByEdge.has(r.id));

    return filtered.slice(0, maxLimit).map(r => ({
      id: r.id,
      slug: r.slug,
      tenant: r.tenant,
      type: r.type,
      title: r.title,
      status: r.status,
      source_type: r.source_type,
      path: r.path,
      snippet: r.snippet || '',
      score: Number(r.score || 0),
    }));
  }

  getSubgraph(idOrSlug, options = {}) {
    const {
      tenant = null,
      depth = 2,
      direction = 'both',
      crossTenant = true,
      includeAnchorEdges = true,
    } = options;

    const resolved = this.resolveNodeId(idOrSlug, tenant);
    if (resolved.ambiguous) {
      return { root: null, ambiguous: true, candidates: resolved.candidates, nodes: [], edges: [], cross_tenant_connections: [] };
    }
    if (!resolved.id) {
      return { root: null, ambiguous: false, candidates: [], nodes: [], edges: [], cross_tenant_connections: [] };
    }

    const rootRow = this._stmts.getNodeById.get(resolved.id);
    const rootTenant = rootRow.tenant;
    const maxDepth = Math.max(1, Math.min(Number(depth) || 2, 5));

    const edgeFilter = includeAnchorEdges ? '' : "AND e.origin = 'explicit'";
    const tenantFilter = (nodeAlias) =>
      crossTenant ? '' : `AND (${nodeAlias}.tenant = '${rootTenant.replace(/'/g, "''")}' OR ${nodeAlias}.tenant = 'shared')`;

    let stepQuery;
    if (direction === 'outgoing') {
      stepQuery = `
        SELECT e.target_id AS id, w.depth + 1 AS depth
        FROM walk w
        JOIN edges e ON e.source_id = w.id
        JOIN nodes n ON n.id = e.target_id
        WHERE w.depth < ? ${edgeFilter} ${tenantFilter('n')}
      `;
    } else if (direction === 'incoming') {
      stepQuery = `
        SELECT e.source_id AS id, w.depth + 1 AS depth
        FROM walk w
        JOIN edges e ON e.target_id = w.id
        JOIN nodes n ON n.id = e.source_id
        WHERE w.depth < ? ${edgeFilter} ${tenantFilter('n')}
      `;
    } else {
      stepQuery = `
        SELECT e.target_id AS id, w.depth + 1 AS depth
        FROM walk w
        JOIN edges e ON e.source_id = w.id
        JOIN nodes n ON n.id = e.target_id
        WHERE w.depth < ? ${edgeFilter} ${tenantFilter('n')}
        UNION
        SELECT e.source_id AS id, w.depth + 1 AS depth
        FROM walk w
        JOIN edges e ON e.target_id = w.id
        JOIN nodes n ON n.id = e.source_id
        WHERE w.depth < ? ${edgeFilter} ${tenantFilter('n')}
      `;
    }

    const params = direction === 'both' ? [resolved.id, maxDepth, maxDepth] : [resolved.id, maxDepth];

    const walkedRows = this.db.prepare(`
      WITH RECURSIVE walk(id, depth) AS (
        SELECT ?, 0
        UNION
        ${stepQuery}
      )
      SELECT id, MIN(depth) AS depth
      FROM walk
      GROUP BY id
      ORDER BY depth ASC, id ASC
    `).all(...params).map(plain);

    const depthMap = new Map(walkedRows.map(r => [r.id, Number(r.depth)]));
    const nodeIds = Array.from(depthMap.keys());
    if (nodeIds.length === 0) {
      return { root: resolved.id, depth: maxDepth, nodes: [], edges: [], cross_tenant_connections: [] };
    }

    const placeholders = nodeIds.map(() => '?').join(',');
    const nodeRows = this.db.prepare(`
      SELECT id, slug, tenant, type, title, status, source_type, path, updated_at, tags_json
      FROM nodes
      WHERE id IN (${placeholders})
    `).all(...nodeIds).map(plain);

    const nodeMap = new Map();
    const nodes = nodeRows.map(r => {
      const obj = {
        id: r.id,
        slug: r.slug,
        tenant: r.tenant,
        type: r.type,
        title: r.title,
        status: r.status,
        source_type: r.source_type,
        path: r.path,
        updated_at: r.updated_at,
        tags: parseJsonSafe(r.tags_json, []),
        depth: depthMap.get(r.id),
      };
      nodeMap.set(r.id, obj);
      return obj;
    }).sort((a, b) => a.depth - b.depth || a.id.localeCompare(b.id));

    const edgeSqlFilter = includeAnchorEdges ? '' : "AND origin = 'explicit'";
    const edges = this.db.prepare(`
      SELECT source_id, target_id, relation, origin, anchor_key
      FROM edges
      WHERE source_id IN (${placeholders}) AND target_id IN (${placeholders}) ${edgeSqlFilter}
    `).all(...nodeIds, ...nodeIds).map(plain);

    const crossTenantConnections = edges.filter(e => {
      const s = nodeMap.get(e.source_id);
      const t = nodeMap.get(e.target_id);
      if (!s || !t) return false;
      return s.tenant !== t.tenant && s.tenant !== 'shared' && t.tenant !== 'shared';
    }).map(e => ({
      ...e,
      source_tenant: nodeMap.get(e.source_id).tenant,
      target_tenant: nodeMap.get(e.target_id).tenant,
    }));

    return {
      root: resolved.id,
      depth: maxDepth,
      nodes,
      edges,
      cross_tenant_connections: crossTenantConnections,
    };
  }

  findByAnchor(anchorOrPrefix) {
    const norm = normalizeAnchor(anchorOrPrefix);
    if (!norm) return [];

    const rows = this.db.prepare(`
      SELECT na.anchor, na.role, n.id, n.slug, n.tenant, n.type, n.title, n.status, n.source_type, n.path
      FROM node_anchors na
      JOIN nodes n ON n.id = na.node_id
      WHERE na.anchor = ? OR na.anchor LIKE ?
      ORDER BY na.anchor, n.tenant, n.id
    `).all(norm, `${norm}%`).map(plain);

    return rows;
  }

  whoKnows(topicOrId, options = {}) {
    const { tenant = null } = options;
    const resolved = this.resolveNodeId(topicOrId, tenant);
    let seedNodes = [];

    if (resolved.id) {
      const n = this._stmts.getNodeById.get(resolved.id);
      if (n) seedNodes = [normalizeNodeRow(n)];
    } else if (resolved.ambiguous) {
      seedNodes = resolved.candidates
        .map(id => normalizeNodeRow(this._stmts.getNodeById.get(id)))
        .filter(Boolean);
    } else {
      const hits = this.search(topicOrId, { tenant, limit: 5 });
      seedNodes = hits
        .map(h => normalizeNodeRow(this._stmts.getNodeById.get(h.id)))
        .filter(Boolean);
    }

    const peopleMap = new Map();
    const teamsMap = new Map();

    const addExpert = (map, key, label, reasonNode, relation, meta = {}) => {
      if (!key) return;
      if (!map.has(key)) {
        map.set(key, {
          id: meta.id || key,
          name: label || key,
          email: meta.email || null,
          role: meta.role || null,
          reasons: [],
        });
      }
      const entry = map.get(key);
      const exists = entry.reasons.some(r => r.node_id === reasonNode.id && r.relation === relation);
      if (!exists) {
        entry.reasons.push({ node_id: reasonNode.id, title: reasonNode.title, relation });
      }
    };

    const inspectNode = (node, depth = 0) => {
      // Incoming edges (e.g. person --expert_in--> node)
      const incoming = this._stmts.getEdgesIn.all(node.id).map(plain);
      for (const e of incoming) {
        if (e.relation === 'expert_in' || e.relation === 'decided_by') {
          const src = normalizeNodeRow(this._stmts.getNodeById.get(e.source_id));
          if (!src) continue;
          if (src.type === 'person') {
            addExpert(peopleMap, src.id, src.title, node, e.relation, {
              id: src.id,
              email: src.metadata.email || null,
              role: src.metadata.role || null,
            });
          } else if (src.type === 'team') {
            addExpert(teamsMap, src.id, src.title, node, e.relation, { id: src.id });
          }
        }
      }

      // Outgoing edges (e.g. node --owned_by_team--> team, node --decided_by--> person/team, node --belongs_to--> project)
      const outgoing = this._stmts.getEdgesOut.all(node.id).map(plain);
      for (const e of outgoing) {
        if (e.relation === 'owned_by_team' || e.relation === 'decided_by') {
          const tgt = normalizeNodeRow(this._stmts.getNodeById.get(e.target_id));
          if (!tgt) continue;
          if (tgt.type === 'person') {
            addExpert(peopleMap, tgt.id, tgt.title, node, e.relation, {
              id: tgt.id,
              email: tgt.metadata.email || null,
              role: tgt.metadata.role || null,
            });
          } else if (tgt.type === 'team') {
            addExpert(teamsMap, tgt.id, tgt.title, node, e.relation, { id: tgt.id });
          }
        } else if (e.relation === 'belongs_to' && depth === 0) {
          const parent = normalizeNodeRow(this._stmts.getNodeById.get(e.target_id));
          if (parent) inspectNode(parent, 1);
        }
      }

      // Fallback from frontmatter metadata fields
      if (node.metadata && node.metadata.responsavel) {
        addExpert(teamsMap, String(node.metadata.responsavel), String(node.metadata.responsavel), node, 'responsavel');
      }
      if (node.metadata && Array.isArray(node.metadata.deciders)) {
        for (const d of node.metadata.deciders) {
          const label = String(d).replace(/[\[\]]/g, '').trim();
          if (label) addExpert(peopleMap, label.toLowerCase(), label, node, 'decider');
        }
      }
      if (node.decided_by) {
        const items = String(node.decided_by).split(',').map(s => s.trim()).filter(Boolean);
        for (const item of items) {
          const parsed = parseNodeRef(item);
          const resolvedPerson = this.resolveNodeId(item, node.tenant);
          if (resolvedPerson.id) {
            const p = normalizeNodeRow(this._stmts.getNodeById.get(resolvedPerson.id));
            if (p && p.type === 'person') {
              addExpert(peopleMap, p.id, p.title, node, 'decided_by', {
                id: p.id,
                email: p.metadata.email || null,
                role: p.metadata.role || null,
              });
              continue;
            }
          }
          const label = parsed.slug || item;
          addExpert(peopleMap, label.toLowerCase(), label, node, 'decided_by');
        }
      }
    };

    for (const node of seedNodes) {
      inspectNode(node, 0);
    }

    const sortByReasons = (a, b) => b.reasons.length - a.reasons.length || a.name.localeCompare(b.name);

    return {
      query: topicOrId,
      matched_nodes: seedNodes.map(n => ({ id: n.id, tenant: n.tenant, type: n.type, title: n.title })),
      people: Array.from(peopleMap.values()).sort(sortByReasons),
      teams: Array.from(teamsMap.values()).sort(sortByReasons),
    };
  }

  listConflicts(options = {}) {
    const { tenant = null } = options;
    const deprecatedByEdge = this._getDeprecatedOutIds();

    const isNodeActive = (node) => {
      if (!node) return false;
      if (DEPRECATED_STATUSES.has(String(node.status || 'active').toLowerCase())) return false;
      if (deprecatedByEdge.has(node.id)) return false;
      return true;
    };

    const conflicts = [];

    // 1. Explicit conflicts_with edges between active nodes
    const explicitRows = this.db.prepare(`
      SELECT
        e.source_id, e.target_id, e.relation,
        ns.slug AS s_slug, ns.tenant AS s_tenant, ns.type AS s_type, ns.title AS s_title, ns.status AS s_status, ns.source_type AS s_source_type,
        nt.slug AS t_slug, nt.tenant AS t_tenant, nt.type AS t_type, nt.title AS t_title, nt.status AS t_status, nt.source_type AS t_source_type
      FROM edges e
      JOIN nodes ns ON ns.id = e.source_id
      JOIN nodes nt ON nt.id = e.target_id
      WHERE e.relation = 'conflicts_with'
    `).all().map(plain);

    for (const r of explicitRows) {
      const s = { id: r.source_id, slug: r.s_slug, tenant: r.s_tenant, type: r.s_type, title: r.s_title, status: r.s_status, source_type: r.s_source_type };
      const t = { id: r.target_id, slug: r.t_slug, tenant: r.t_tenant, type: r.t_type, title: r.t_title, status: r.t_status, source_type: r.t_source_type };
      if (!isNodeActive(s) || !isNodeActive(t)) continue;
      if (tenant && s.tenant !== tenant && t.tenant !== tenant) continue;

      conflicts.push({
        kind: 'explicit_conflict',
        anchor: null,
        reason: 'Relação explícita conflicts_with entre dois nós ativos',
        nodes: [s, t],
      });
    }

    // 2. Semantic conflicts: 2+ active normative nodes (rule | decision) sharing the exact same anchor
    // Note: Same slug across different tenants WITHOUT shared anchor is NOT a conflict!
    const anchorGroups = this.db.prepare(`
      SELECT
        na.anchor,
        n.id, n.slug, n.tenant, n.type, n.title, n.status, n.source_type
      FROM node_anchors na
      JOIN nodes n ON n.id = na.node_id
      WHERE n.type IN ('rule', 'decision')
      ORDER BY na.anchor, n.tenant, n.id
    `).all().map(plain);

    const byAnchor = new Map();
    for (const row of anchorGroups) {
      if (!isNodeActive(row)) continue;
      if (!byAnchor.has(row.anchor)) byAnchor.set(row.anchor, []);
      byAnchor.get(row.anchor).push({
        id: row.id,
        slug: row.slug,
        tenant: row.tenant,
        type: row.type,
        title: row.title,
        status: row.status,
        source_type: row.source_type,
      });
    }

    for (const [anchor, groupNodes] of byAnchor.entries()) {
      if (groupNodes.length < 2) continue;
      if (tenant && !groupNodes.some(n => n.tenant === tenant)) continue;

      const sourceTypes = Array.from(new Set(groupNodes.map(n => n.source_type)));
      const tenants = Array.from(new Set(groupNodes.map(n => n.tenant)));
      let reason = `Múltiplos nós normativos ativos (${groupNodes.length}) compartilhando a âncora "${anchor}"`;
      if (sourceTypes.length > 1) {
        reason += ` com origens distintas (${sourceTypes.join(' vs ')})`;
      } else if (tenants.length > 1) {
        reason += ` entre times distintos (${tenants.join(' vs ')})`;
      }

      conflicts.push({
        kind: 'shared_anchor_conflict',
        anchor,
        reason,
        nodes: groupNodes,
      });
    }

    return conflicts;
  }

  getStats(options = {}) {
    const { tenant = null } = options;
    const whereTenant = tenant ? 'WHERE tenant = ?' : '';
    const params = tenant ? [tenant] : [];

    const totalNodes = Number(this.db.prepare(`SELECT COUNT(*) AS c FROM nodes ${whereTenant}`).get(...params).c || 0);
    const byTypeRows = this.db.prepare(`SELECT type, COUNT(*) AS c FROM nodes ${whereTenant} GROUP BY type ORDER BY type`).all(...params);
    const byTenantRows = this.db.prepare('SELECT tenant, COUNT(*) AS c FROM nodes GROUP BY tenant ORDER BY tenant').all();
    const byStatusRows = this.db.prepare(`SELECT status, COUNT(*) AS c FROM nodes ${whereTenant} GROUP BY status ORDER BY status`).all(...params);

    const totalEdges = Number(this.db.prepare('SELECT COUNT(*) AS c FROM edges').get().c || 0);
    const explicitEdges = Number(this.db.prepare("SELECT COUNT(*) AS c FROM edges WHERE origin = 'explicit'").get().c || 0);
    const federatedEdges = Number(this.db.prepare("SELECT COUNT(*) AS c FROM edges WHERE origin = 'anchor'").get().c || 0);
    const totalAnchors = Number(this.db.prepare('SELECT COUNT(DISTINCT anchor) AS c FROM node_anchors').get().c || 0);

    const byType = {};
    for (const r of byTypeRows) byType[r.type] = Number(r.c);
    const byTenant = {};
    for (const r of byTenantRows) byTenant[r.tenant] = Number(r.c);
    const byStatus = {};
    for (const r of byStatusRows) byStatus[r.status] = Number(r.c);

    const activeConflicts = this.listConflicts({ tenant }).length;
    const ledgerCount = Number(
      this.db.prepare(`SELECT COUNT(*) AS c FROM ledger_entries ${whereTenant}`).get(...params).c || 0
    );

    return {
      db_path: this.dbPath,
      total_nodes: totalNodes,
      total_edges: totalEdges,
      explicit_edges: explicitEdges,
      federated_edges: federatedEdges,
      distinct_anchors: totalAnchors,
      active_conflicts: activeConflicts,
      ledger_entries: ledgerCount,
      counts_by_type: byType,
      counts_by_tenant: byTenant,
      counts_by_status: byStatus,
    };
  }

  getCheckpoint(connectorId, tenant) {
    const row = this._stmts.getCheckpoint.get(connectorId, tenant);
    if (!row) return null;
    const r = plain(row);
    return {
      connector_id: r.connector_id,
      tenant: r.tenant,
      cursor_value: r.cursor_value,
      last_sync_at: r.last_sync_at,
      stats: parseJsonSafe(r.stats_json, {}),
    };
  }

  setCheckpoint(connectorId, tenant, cursorValue, stats = {}) {
    this._stmts.setCheckpoint.run(
      connectorId,
      tenant,
      cursorValue == null ? null : String(cursorValue),
      new Date().toISOString(),
      JSON.stringify(stats)
    );
  }

  exportGraphSnapshot(options = {}) {
    const { tenant = null } = options;

    const nodeRows = tenant
      ? this.db.prepare('SELECT * FROM nodes WHERE tenant = ? ORDER BY id').all(tenant)
      : this.db.prepare('SELECT * FROM nodes ORDER BY id').all();

    const anchorRows = this.db.prepare('SELECT node_id, anchor FROM node_anchors ORDER BY node_id, anchor').all();
    const anchorsByNode = new Map();
    for (const r of anchorRows) {
      if (!anchorsByNode.has(r.node_id)) anchorsByNode.set(r.node_id, []);
      anchorsByNode.get(r.node_id).push(r.anchor);
    }

    const nodes = {};
    const nodeIds = new Set();
    const countsByType = {};
    const countsByTenant = {};

    for (const row of nodeRows) {
      const n = normalizeNodeRow(row);
      nodeIds.add(n.id);
      countsByType[n.type] = (countsByType[n.type] || 0) + 1;
      countsByTenant[n.tenant] = (countsByTenant[n.tenant] || 0) + 1;
      nodes[n.id] = {
        id: n.id,
        slug: n.slug,
        tenant: n.tenant,
        type: n.type,
        title: n.title,
        path: n.path,
        status: n.status,
        source_type: n.source_type,
        updated_at: n.updated_at,
        tags: n.tags,
        metadata: n.metadata,
        anchors: anchorsByNode.get(n.id) || [],
        body: n.body,
      };
    }

    const allEdges = this.db.prepare(
      'SELECT source_id, target_id, relation, origin, anchor_key FROM edges ORDER BY source_id, target_id, relation'
    ).all();

    const edges = [];
    const countsByRelation = {};
    for (const e of allEdges) {
      if (tenant && (!nodeIds.has(e.source_id) || !nodeIds.has(e.target_id))) continue;
      countsByRelation[e.relation] = (countsByRelation[e.relation] || 0) + 1;
      edges.push({
        source: e.source_id,
        target: e.target_id,
        relation: e.relation,
        origin: e.origin,
        anchor_key: e.anchor_key || null,
      });
    }

    return {
      metadata: {
        generated_at: new Date().toISOString(),
        total_nodes: Object.keys(nodes).length,
        total_edges: edges.length,
        counts_by_type: countsByType,
        counts_by_relation: countsByRelation,
        counts_by_tenant: countsByTenant,
      },
      nodes,
      edges,
    };
  }

  _normalizeLedgerRow(row) {
    if (!row) return null;
    const r = plain(row);
    return {
      entry_id: r.entry_id,
      tenant: r.tenant,
      kind: r.kind,
      source_type: r.source_type || 'manual',
      source_id: r.source_id || null,
      source_url: r.source_url || null,
      actor: r.actor || 'system',
      summary: r.summary,
      content_hash: r.content_hash || null,
      node_ids: parseJsonSafe(r.node_ids_json, []),
      payload: parseJsonSafe(r.payload_json, {}),
      history: parseJsonSafe(r.history_json, []),
      created_at: r.created_at,
      updated_at: r.updated_at,
    };
  }

  getLedgerBySourceId(tenant, sourceId) {
    if (!tenant || !sourceId) return null;
    const row = this._stmts.getLedgerBySource.get(String(tenant).toLowerCase(), String(sourceId));
    return this._normalizeLedgerRow(row);
  }

  upsertLedgerEntry(entry) {
    const now = entry.updated_at || new Date().toISOString();
    const tenant = String(entry.tenant || 'default').trim().toLowerCase();
    const kind = String(entry.kind || 'observation').trim().toLowerCase();
    const sourceType = String(entry.source_type || 'manual').trim().toLowerCase();
    const sourceId = entry.source_id ? String(entry.source_id).trim() : null;
    const sourceUrl = entry.source_url || null;
    const actor = Array.isArray(entry.actor) ? entry.actor.join(', ') : String(entry.actor || 'system');
    const summary = String(entry.summary || '').trim();
    const contentHash = entry.content_hash || null;
    const incomingNodeIds = Array.isArray(entry.node_ids) ? entry.node_ids.filter(Boolean) : [];
    const payload = entry.payload && typeof entry.payload === 'object' ? entry.payload : {};

    if (!summary) throw new Error('Ledger entry summary is required.');

    let result = null;
    this.runInTransaction(() => {
      const existing = sourceId ? this.getLedgerBySourceId(tenant, sourceId) : null;
      if (existing) {
        const mergedNodeIds = Array.from(new Set([...(existing.node_ids || []), ...incomingNodeIds]));
        const history = Array.isArray(existing.history) ? [...existing.history] : [];
        history.push({
          at: now,
          actor,
          summary,
          content_hash: contentHash,
          event: 'updated',
        });

        this._stmts.updateLedger.run(
          kind,
          sourceType,
          sourceUrl || existing.source_url,
          actor,
          summary,
          contentHash,
          JSON.stringify(mergedNodeIds),
          JSON.stringify(payload),
          JSON.stringify(history),
          now,
          existing.entry_id
        );

        result = {
          entry_id: existing.entry_id,
          tenant,
          kind,
          source_type: sourceType,
          source_id: sourceId,
          source_url: sourceUrl || existing.source_url,
          actor,
          summary,
          content_hash: contentHash,
          node_ids: mergedNodeIds,
          payload,
          history,
          created_at: existing.created_at,
          updated_at: now,
          created: false,
        };
      } else {
        const entryId = entry.entry_id || `tx-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const createdAt = entry.created_at || now;
        const history = [{
          at: createdAt,
          actor,
          summary,
          content_hash: contentHash,
          event: 'created',
        }];

        this._stmts.insertLedger.run(
          entryId,
          tenant,
          kind,
          sourceType,
          sourceId,
          sourceUrl,
          actor,
          summary,
          contentHash,
          JSON.stringify(Array.from(new Set(incomingNodeIds))),
          JSON.stringify(payload),
          JSON.stringify(history),
          createdAt,
          now
        );

        result = {
          entry_id: entryId,
          tenant,
          kind,
          source_type: sourceType,
          source_id: sourceId,
          source_url: sourceUrl,
          actor,
          summary,
          content_hash: contentHash,
          node_ids: Array.from(new Set(incomingNodeIds)),
          payload,
          history,
          created_at: createdAt,
          updated_at: now,
          created: true,
        };
      }
    });

    return result;
  }

  queryLedger(options = {}) {
    const {
      tenant = null,
      kind = null,
      sourceType = null,
      since = null,
      limit = 50,
    } = options;

    const where = [];
    const params = [];
    if (tenant) {
      where.push('tenant = ?');
      params.push(String(tenant).toLowerCase());
    }
    if (kind) {
      where.push('kind = ?');
      params.push(String(kind).toLowerCase());
    }
    if (sourceType) {
      where.push('source_type = ?');
      params.push(String(sourceType).toLowerCase());
    }
    if (since) {
      where.push('updated_at >= ?');
      params.push(String(since));
    }

    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const maxLimit = Math.max(1, Math.min(Number(limit) || 50, 500));
    params.push(maxLimit);

    const rows = this.db.prepare(`
      SELECT * FROM ledger_entries
      ${whereSql}
      ORDER BY updated_at DESC
      LIMIT ?
    `).all(...params);

    return rows.map(r => this._normalizeLedgerRow(r));
  }
}

module.exports = { SqliteGraphStore };
