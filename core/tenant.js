'use strict';

const fs = require('fs');
const path = require('path');
const { TENANT_FOLDERS, SHARED_FOLDERS, stripBom } = require('./ontology');

function sanitizeTenantSlug(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-|-$/g, '');
}

function ensureDir(dir) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function ensureGitkeep(dir) {
  ensureDir(dir);
  const gk = path.join(dir, '.gitkeep');
  if (!fs.existsSync(gk)) {
    fs.writeFileSync(gk, '', 'utf8');
  }
}

function initTenant(rawSlug, options = {}) {
  const slug = sanitizeTenantSlug(rawSlug);
  if (!slug || slug === 'shared' || slug === 'default') {
    throw new Error(`Slug de tenant inválido: "${rawSlug}". Use um identificador como "cobranca" ou "pagamentos".`);
  }

  const kbDir = options.kbDir || path.resolve(__dirname, '../knowledge-base');
  const tenantDir = path.join(kbDir, 'tenants', slug);
  const sharedDir = path.join(kbDir, 'shared');
  const today = new Date().toISOString().slice(0, 10);

  // Create tenant folders (+ ledger/ and digests/ operational folders)
  for (const folder of [...TENANT_FOLDERS, 'ledger', 'digests']) {
    ensureGitkeep(path.join(tenantDir, folder));
  }

  // Create shared folders
  for (const folder of SHARED_FOLDERS) {
    ensureGitkeep(path.join(sharedDir, folder));
  }

  // Create tenant.json manifest if absent
  const manifestPath = path.join(tenantDir, 'tenant.json');
  let manifestCreated = false;
  if (!fs.existsSync(manifestPath)) {
    const manifest = {
      id: slug,
      name: options.name || slug,
      description: options.description || `Domínio / Time ${options.name || slug}`,
      parent_group: options.parentGroup || null,
      created_at: today,
      connectors: {
        azure_devops: {
          enabled: false,
          organization: '',
          project: '',
          repositories: [],
        },
        jira: {
          enabled: false,
          base_url: '',
          project_keys: [],
        },
        teams: {
          enabled: false,
          channels: [],
        },
      },
    };
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
    manifestCreated = true;
  }

  // Create shared/teams/team-<slug>.md if absent
  const teamFilePath = path.join(sharedDir, 'teams', `team-${slug}.md`);
  let teamNodeCreated = false;
  if (!fs.existsSync(teamFilePath)) {
    const teamMd = [
      '---',
      `id: team-${slug}`,
      'type: team',
      `title: "Time ${options.name || slug}"`,
      `tenant: ${slug}`,
      `updated_at: ${today}`,
      'anchors:',
      `  - "team:${slug}"`,
      `tags: [team, ${slug}]`,
      '---',
      '',
      `# Time ${options.name || slug}`,
      '',
      '## Responsabilidades',
      options.description || `Time responsável pelo tenant \`${slug}\`.`,
      '',
    ].join('\n');
    fs.writeFileSync(teamFilePath, teamMd, 'utf8');
    teamNodeCreated = true;
  }

  return {
    slug,
    tenantDir,
    manifestPath,
    manifestCreated,
    teamFilePath,
    teamNodeCreated,
  };
}

function discoverTenants(kbDir) {
  const tenantsRoot = path.join(kbDir, 'tenants');
  if (!fs.existsSync(tenantsRoot)) return [];

  const entries = fs.readdirSync(tenantsRoot, { withFileTypes: true });
  const tenants = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const slug = entry.name;
    const manifestPath = path.join(tenantsRoot, slug, 'tenant.json');
    let manifest = { id: slug, name: slug, description: '', connectors: {} };

    if (fs.existsSync(manifestPath)) {
      try {
        manifest = JSON.parse(stripBom(fs.readFileSync(manifestPath, 'utf8')));
      } catch (err) {
        console.warn(`Aviso: tenant.json inválido em ${manifestPath}: ${err.message}`);
      }
    }

    tenants.push({
      id: manifest.id || slug,
      name: manifest.name || slug,
      description: manifest.description || '',
      config: manifest,
      dir: path.join(tenantsRoot, slug),
    });
  }

  return tenants;
}

module.exports = {
  sanitizeTenantSlug,
  initTenant,
  discoverTenants,
};
