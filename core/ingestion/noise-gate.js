'use strict';

function stripVttNoise(text) {
  return String(text || '')
    .replace(/^WEBVTT[^\r\n]*/i, '')
    .replace(/\d{1,2}:\d{2}:\d{2}\.\d{3}\s*-->\s*\d{1,2}:\d{2}:\d{2}\.\d{3}[^\r\n]*/g, '')
    .replace(/<v\s+[^>]+>/gi, '')
    .replace(/<\/v>/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const DECISION_CUES = [
  'decidimos', 'decisao', 'definido', 'combinado', 'aprovado',
  'vamos adotar', 'a partir de', 'substitui', 'revoga', 'agreed', 'decided',
];

const DOMAIN_CUES = [
  'regra', 'politica', 'limite', 'juros', 'taxa', 'prazo', 'multa', 'sla',
  'bloqueio', 'validacao', 'calculo', 'estorno', 'tabela', 'tb_', 'select ',
  'api', 'endpoint', 'incidente', 'causa raiz', 'rollback', 'erro', 'bug',
  'jira', 'deploy', 'timeout', 'fila', 'retry', 'idempotencia', 'lgpd',
];

const TRIVIAL_PHRASES = [
  'bom dia', 'boa tarde', 'boa noite', 'valeu', 'obrigado', 'obrigada',
  'almoco', 'ja volto', 'beleza', 'blz', 'tmj', 'show', 'combinado pessoal',
  'ate mais', 'bom final de semana', 'bom fds', 'kk', 'kkk', 'haha',
];

function normalizeForMatch(text) {
  return String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

function evaluateNoise(signal) {
  const plain = stripVttNoise(signal.raw_content);
  const words = plain.split(/\s+/).filter(w => w.length >= 2);

  if (plain.length < 25 || words.length < 5) {
    return {
      pass: false,
      score: 0,
      reason: 'Conteúdo muito curto para gerar conhecimento durável.',
      cues: [],
    };
  }

  const norm = normalizeForMatch(plain);
  const cues = [];
  let score = 0;

  for (const kw of DECISION_CUES) {
    if (norm.includes(kw)) {
      score += 3;
      cues.push(`decision:${kw}`);
    }
  }
  for (const kw of DOMAIN_CUES) {
    if (norm.includes(kw)) {
      score += 2;
      cues.push(`domain:${kw.trim()}`);
    }
  }

  // Concrete quantitative / structural signals
  if (/\d+(?:[.,]\d+)?\s*%/.test(plain)) { score += 2; cues.push('data:percent'); }
  if (/R\$\s*[\d.,]+/i.test(plain)) { score += 2; cues.push('data:currency'); }
  if (/\b\d+\s*(?:dias|horas|minutos|meses|anos|tentativas)\b/i.test(norm)) { score += 2; cues.push('data:duration'); }
  if (/(?:db|concept|repo|jira|api|person|team):[a-z0-9_.\-/]+/i.test(plain)) { score += 3; cues.push('data:anchor'); }
  if (/\[\[[a-zA-Z0-9_\-:]+\]\]/.test(plain)) { score += 3; cues.push('data:wikilink'); }
  if (/\b[A-Z]{2,10}-\d+\b/.test(plain)) { score += 2; cues.push('data:jira_key'); }

  if (score === 0) {
    const isTrivial = TRIVIAL_PHRASES.some(p => norm.includes(p)) || words.length < 15;
    if (isTrivial) {
      return {
        pass: false,
        score: 0,
        reason: 'Conversa trivial / sem conhecimento durável identificado.',
        cues: [],
      };
    }
  }

  return {
    pass: score > 0,
    score,
    reason: score > 0 ? 'Conhecimento durável detectado.' : 'Sem sinais de regra, decisão ou contexto técnico.',
    cues: Array.from(new Set(cues)),
  };
}

module.exports = { evaluateNoise, stripVttNoise };
