'use strict';

const fs = require('fs');
const path = require('path');

const NODE_TYPES = {
  'proj-': { folder: 'projects', type: 'project', scope: 'tenant' },
  'rule-': { folder: 'rules', type: 'rule', scope: 'tenant' },
  'qry-': { folder: 'queries', type: 'query', scope: 'tenant' },
  'proc-': { folder: 'processes', type: 'process', scope: 'tenant' },
  'adr-': { folder: 'adrs', type: 'adr', scope: 'tenant' },
  'table-': { folder: 'tables', type: 'table', scope: 'tenant' },
  'dec-': { folder: 'decisions', type: 'decision', scope: 'tenant' },
  'team-': { folder: 'teams', type: 'team', scope: 'shared' },
  'person-': { folder: 'people', type: 'person', scope: 'shared' },
};

const TYPE_TO_FOLDER = Object.values(NODE_TYPES).reduce((acc, cfg) => {
  acc[cfg.type] = cfg.folder;
  return acc;
}, {});

const TENANT_FOLDERS = ['projects', 'rules', 'queries', 'processes', 'adrs', 'tables', 'decisions'];
const SHARED_FOLDERS = ['teams', 'people'];

const DEFAULT_CATALOG_PATH = path.resolve(__dirname, '../spec/relations-catalog.json');

const DEPRECATED_STATUSES = new Set(['deprecated', 'superseded', 'rejected', 'revoked']);

function stripBom(str) {
  return String(str || '').replace(/^\uFEFF/, '');
}

function detectTypeFromSlug(slug) {
  if (!slug || typeof slug !== 'string') return null;
  const clean = slug.trim();
  for (const [prefix, cfg] of Object.entries(NODE_TYPES)) {
    if (clean.startsWith(prefix)) {
      return { prefix, ...cfg };
    }
  }
  return null;
}

function makeCanonicalId(tenant, slug) {
  const cleanSlug = String(slug || '').trim();
  if (!cleanSlug) return '';
  if (cleanSlug.includes(':')) return cleanSlug;
  const cleanTenant = String(tenant || 'default').trim() || 'default';
  if (cleanTenant === 'shared') {
    return cleanSlug;
  }
  return `${cleanTenant}:${cleanSlug}`;
}

function parseNodeRef(raw) {
  if (!raw || typeof raw !== 'string') return { tenant: null, slug: '' };
  let cleaned = raw.trim().replace(/^['"]|['"]$/g, '');
  const wikilinkMatch = cleaned.match(/\[\[([a-zA-Z0-9_\-:]+)(?:\|[^\]]+)?\]\]/);
  if (wikilinkMatch) {
    cleaned = wikilinkMatch[1];
  } else {
    cleaned = cleaned.replace(/[\[\]]/g, '').trim();
  }
  const colonIdx = cleaned.indexOf(':');
  if (colonIdx !== -1) {
    return {
      tenant: cleaned.slice(0, colonIdx).trim().toLowerCase() || null,
      slug: cleaned.slice(colonIdx + 1).trim(),
    };
  }
  return { tenant: null, slug: cleaned };
}

function normalizeAnchor(raw) {
  if (!raw || typeof raw !== 'string') return null;
  let val = raw.trim().replace(/^['"]|['"]$/g, '').toLowerCase();
  if (!val) return null;
  val = val.replace(/\s*:\s*/g, ':').replace(/\s*\/\s*/g, '/');
  val = val.replace(/\/{2,}/g, '/');
  val = val.replace(/\/$/, '');
  return val || null;
}

function loadRelationSynonymMap(catalogPath = DEFAULT_CATALOG_PATH) {
  const map = {};
  if (!fs.existsSync(catalogPath)) return map;
  try {
    const raw = stripBom(fs.readFileSync(catalogPath, 'utf8'));
    const catalog = JSON.parse(raw);
    for (const [canonical, data] of Object.entries(catalog.relations || {})) {
      const key = canonical.toLowerCase();
      map[key] = canonical;
      if (Array.isArray(data.synonyms)) {
        for (const syn of data.synonyms) {
          map[String(syn).toLowerCase().trim().replace(/[\s\-]+/g, '_')] = canonical;
        }
      }
    }
  } catch (e) {
    console.warn(`Aviso: Não foi possível carregar o catálogo de relações (${catalogPath}): ${e.message}`);
  }
  return map;
}

function normalizeRelation(rel, synonymMap) {
  if (!rel) return 'references';
  const clean = String(rel).toLowerCase().trim().replace(/[\s\-]+/g, '_');
  if (!clean) return 'references';
  if (synonymMap && synonymMap[clean]) return synonymMap[clean];
  return clean;
}

function stripInlineComment(value) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (ch === '#' && !inSingle && !inDouble) {
      if (i > 0 && /\s/.test(value[i - 1])) {
        return value.slice(0, i).trim();
      }
    }
  }
  return value.trim();
}

function unquote(val) {
  const v = val.trim();
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
    return v.slice(1, -1);
  }
  return v;
}

function parseFrontmatter(content) {
  const clean = stripBom(content).trimStart();
  const match = clean.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) {
    return { hasFrontmatter: false, frontmatter: {}, body: clean };
  }

  const rawYaml = match[1];
  const body = clean.slice(match[0].length).trim();
  const data = {};
  const structuredLinks = [];
  const foreignKeys = [];

  const lines = rawYaml.split(/\r?\n/);
  let currentKey = null;
  let currentObj = null;

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const indent = rawLine.length - rawLine.trimStart().length;

    // Nested property inside a list of objects (e.g. links: / foreign_keys:)
    if (indent >= 2 && currentObj && !trimmed.startsWith('- ')) {
      const colonIdx = trimmed.indexOf(':');
      if (colonIdx !== -1) {
        const k = trimmed.slice(0, colonIdx).trim();
        const v = unquote(stripInlineComment(trimmed.slice(colonIdx + 1)));
        currentObj[k] = v;
        continue;
      }
    }

    // List item
    if (trimmed.startsWith('- ') && currentKey) {
      const itemRaw = stripInlineComment(trimmed.slice(2));
      // Check if it's the start of a YAML object item like "- rel: depends_on"
      const objColonIdx = itemRaw.indexOf(':');
      const isObjectItem =
        (currentKey === 'links' || currentKey === 'foreign_keys') &&
        objColonIdx !== -1 &&
        /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(itemRaw.slice(0, objColonIdx).trim());

      if (isObjectItem) {
        const k = itemRaw.slice(0, objColonIdx).trim();
        const v = unquote(itemRaw.slice(objColonIdx + 1).trim());
        currentObj = { [k]: v };
        if (currentKey === 'links') structuredLinks.push(currentObj);
        else if (currentKey === 'foreign_keys') foreignKeys.push(currentObj);
      } else {
        currentObj = null;
        if (!Array.isArray(data[currentKey])) data[currentKey] = [];
        const val = unquote(itemRaw);
        if (val !== '') data[currentKey].push(val);
      }
      continue;
    }

    // Top-level key: value
    if (indent === 0) {
      const colonIdx = rawLine.indexOf(':');
      if (colonIdx !== -1) {
        currentObj = null;
        currentKey = rawLine.slice(0, colonIdx).trim();
        const rawVal = stripInlineComment(rawLine.slice(colonIdx + 1));

        if (rawVal === '') {
          data[currentKey] = [];
        } else if (rawVal.startsWith('[') && rawVal.endsWith(']')) {
          const inner = rawVal.slice(1, -1).trim();
          if (!inner) {
            data[currentKey] = [];
          } else {
            data[currentKey] = inner
              .split(',')
              .map(s => unquote(s.trim()))
              .filter(s => s !== '');
          }
        } else {
          data[currentKey] = unquote(rawVal);
        }
      }
    }
  }

  if (structuredLinks.length > 0) {
    data._links = structuredLinks;
  }
  if (foreignKeys.length > 0) {
    data.foreign_keys = foreignKeys;
  }

  return { hasFrontmatter: true, frontmatter: data, body };
}

function extractWikilinks(text) {
  if (!text || typeof text !== 'string') return [];
  const links = [];
  const regex = /\[\[([a-zA-Z0-9_\-:]+)(?:\|[^\]]+)?\]\]/g;
  let match;
  while ((match = regex.exec(text)) !== null) {
    links.push(match[1]);
  }
  return links;
}

function normalizeRepoUrlForAnchor(url) {
  if (!url || typeof url !== 'string') return null;
  let val = url.trim().toLowerCase();
  if (!val) return null;
  val = val.replace(/^https?:\/\//, '').replace(/^ssh:\/\//, '').replace(/^git@/, '');
  val = val.replace(/\.git$/, '').replace(/\/$/, '');
  return normalizeAnchor(`repo:${val}`);
}

function inferAutoAnchors(slug, type, frontmatter = {}, metadata = {}) {
  const anchors = new Set();

  const add = (raw) => {
    const norm = normalizeAnchor(raw);
    if (norm) anchors.add(norm);
  };

  // Explicit anchors from frontmatter
  if (Array.isArray(frontmatter.anchors)) {
    for (const a of frontmatter.anchors) add(a);
  } else if (typeof frontmatter.anchors === 'string' && frontmatter.anchors.trim()) {
    add(frontmatter.anchors);
  }

  // High-confidence automatic anchors
  const repo = frontmatter.repositorio || frontmatter.repository || metadata.repositorio || metadata.repository;
  if (type === 'project' && repo) {
    add(normalizeRepoUrlForAnchor(repo));
  }

  const db = frontmatter.database || metadata.database;
  const schema = frontmatter.schema || metadata.schema;
  if (type === 'table' && db) {
    const tableName = String(slug || '').replace(/^table-/, '');
    const dbNorm = String(db).trim().toLowerCase().replace(/\s+/g, '-');
    if (schema) {
      add(`db:${dbNorm}/${String(schema).trim().toLowerCase()}.${tableName}`);
    } else {
      add(`db:${dbNorm}/${tableName}`);
    }
  }

  const email = frontmatter.email || metadata.email;
  if (type === 'person' && email) {
    add(`person:${email}`);
  }

  const teamTenant = frontmatter.tenant || metadata.tenant;
  if (type === 'team' && teamTenant) {
    add(`team:${teamTenant}`);
  }

  return Array.from(anchors);
}

function asStringArray(value) {
  if (!value) return [];
  if (Array.isArray(value)) return value.map(v => String(v).trim()).filter(Boolean);
  if (typeof value === 'string') {
    const t = value.trim();
    return t ? [t] : [];
  }
  return [];
}

module.exports = {
  NODE_TYPES,
  TYPE_TO_FOLDER,
  TENANT_FOLDERS,
  SHARED_FOLDERS,
  DEFAULT_CATALOG_PATH,
  DEPRECATED_STATUSES,
  stripBom,
  detectTypeFromSlug,
  makeCanonicalId,
  parseNodeRef,
  normalizeAnchor,
  loadRelationSynonymMap,
  normalizeRelation,
  parseFrontmatter,
  extractWikilinks,
  inferAutoAnchors,
  asStringArray,
};
