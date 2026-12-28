'use strict';

const fs = require('fs');
const path = require('path');
const { sanitizeTenantSlug } = require('./tenant');
const { atomicCommit } = require('./git-commit');

function getIsoWeekLabel(date = new Date()) {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil((((d - yearStart) / 86400000) + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

function generateDigest({
  tenant: rawTenant = null,
  days = 7,
  period = null,
  write = false,
  kbDir,
  repoRoot,
  store,
  autoCommit = false,
}) {
  const tenant = rawTenant ? sanitizeTenantSlug(rawTenant) : null;
  const numDays = Math.max(1, Number(days) || 7);
  const sinceIso = new Date(Date.now() - numDays * 86400000).toISOString();
  const label = period || getIsoWeekLabel(new Date());

  const ledgerRows = store.queryLedger({ tenant, since: sinceIso, limit: 200 });
  const conflicts = store.listConflicts({ tenant });

  const decisions = ledgerRows.filter(r => r.kind === 'decision' || r.kind === 'supersede');
  const ingestions = ledgerRows.filter(r => r.kind === 'ingestion');
  const observations = ledgerRows.filter(r => r.kind === 'observation');
  const otherEvents = ledgerRows.filter(r => !['decision', 'supersede', 'ingestion', 'observation'].includes(r.kind));

  const actorCounts = new Map();
  for (const row of ledgerRows) {
    const actors = String(row.actor || '').split(',').map(s => s.trim()).filter(Boolean);
    for (const a of actors) {
      if (a === 'system') continue;
      actorCounts.set(a, (actorCounts.get(a) || 0) + 1);
    }
  }
  const topActors = Array.from(actorCounts.entries()).sort((a, b) => b[1] - a[1]).slice(0, 10);

  const scopeTitle = tenant ? `Tenant \`${tenant}\`` : 'Company Brain (Todos os Tenants)';
  const lines = [
    `# 🗞️ Digest de Conhecimento — ${label} (${scopeTitle})`,
    '',
    `> **Período:** últimos ${numDays} dia(s) (desde \`${sinceIso.slice(0, 10)}\`) | **Gerado em:** \`${new Date().toISOString()}\``,
    '',
    '## 📊 Resumo',
    `- **Total de transações no Ledger:** ${ledgerRows.length}`,
    `- **Decisões / Substituições:** ${decisions.length}`,
    `- **Ingestões (Reuniões / Threads / Conectores):** ${ingestions.length}`,
    `- **Observações rápidas:** ${observations.length}`,
    `- **Conflitos / Drifts ativos:** ${conflicts.length}`,
    '',
  ];

  lines.push('## ✅ Decisões e Mudanças de Regra');
  if (decisions.length === 0) {
    lines.push('*Nenhuma decisão formal registrada no período.*');
  } else {
    for (const d of decisions) {
      const dateStr = d.updated_at.slice(0, 10);
      const src = d.source_url ? ` ([fonte](${d.source_url}))` : '';
      lines.push(`- **${dateStr}** [${d.source_type}] ${d.summary} — *${d.actor}*${src}`);
    }
  }
  lines.push('');

  lines.push('## 📥 Ingestões de Conhecimento');
  if (ingestions.length === 0) {
    lines.push('*Nenhuma ingestão automática no período.*');
  } else {
    for (const ing of ingestions) {
      const nodesStr = ing.node_ids.length ? ` → \`${ing.node_ids.join('`, `')}\`` : '';
      lines.push(`- **${ing.updated_at.slice(0, 10)}** [${ing.source_type}] ${ing.summary}${nodesStr} — *${ing.actor}*`);
    }
  }
  lines.push('');

  lines.push('## 📝 Observações & Eventos');
  const obsAndOther = [...observations, ...otherEvents];
  if (obsAndOther.length === 0) {
    lines.push('*Nenhuma observação registrada no período.*');
  } else {
    for (const o of obsAndOther) {
      lines.push(`- **${o.updated_at.slice(0, 10)}** [${o.kind}/${o.source_type}] ${o.summary} — *${o.actor}*`);
    }
  }
  lines.push('');

  lines.push('## ⚠️ Conflitos / Drifts Ativos');
  if (conflicts.length === 0) {
    lines.push('*Nenhum conflito ou drift semântico ativo.*');
  } else {
    for (const c of conflicts) {
      lines.push(`- **[${c.kind}]** ${c.reason}`);
      for (const n of c.nodes) {
        lines.push(`  - \`${n.id}\` (${n.source_type}): ${n.title}`);
      }
    }
  }
  lines.push('');

  if (topActors.length > 0) {
    lines.push('## 👥 Pessoas Mais Ativas');
    for (const [actor, count] of topActors) {
      lines.push(`- **${actor}**: ${count} registro(s)`);
    }
    lines.push('');
  }

  const markdown = lines.join('\n');
  let filePath = null;
  let commit = null;

  if (write) {
    const root = repoRoot || path.resolve(kbDir, '..');
    const dir = tenant
      ? path.join(kbDir, 'tenants', tenant, 'digests')
      : path.join(kbDir, 'shared', 'digests');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    filePath = path.join(dir, `digest-${label}.md`);
    fs.writeFileSync(filePath, markdown, 'utf8');

    if (autoCommit) {
      commit = atomicCommit({
        repoRoot: root,
        files: [filePath],
        message: `brain(${tenant || 'all'}): digest ${label}`,
      });
    }
  }

  return {
    tenant: tenant || 'all',
    period: label,
    since: sinceIso,
    stats: {
      total_transactions: ledgerRows.length,
      decisions: decisions.length,
      ingestions: ingestions.length,
      observations: observations.length,
      active_conflicts: conflicts.length,
    },
    markdown,
    filePath,
    commit,
  };
}

module.exports = { generateDigest, getIsoWeekLabel };
