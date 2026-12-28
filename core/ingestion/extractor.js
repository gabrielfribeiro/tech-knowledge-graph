'use strict';

const { normalizeAnchor, extractWikilinks, asStringArray } = require('../ontology');

const DECISION_PATTERN = /\b(decidimos|decisao\s*:|ficou\s+definido|combinado\s+(?:que|em)|aprovado\s+(?:que|o|a|para)|vamos\s+adotar|a\s+partir\s+de\s+agora|substituindo|decided|agreed\s+to)\b/i;
const RULE_EXPLICIT_PATTERN = /\b(regra\s*:|politica\s*:)\b/i;
const NORMATIVE_CONTENT_PATTERN = /(\d+(?:[.,]\d+)?\s*%|R\$\s*[\d.,]+|\b\d+\s*(?:dias?|horas?|mes(?:es)?|anos?|tentativas?)\b|\b(?:deve|devem|nao pode|proibido|obrigatori[ao]|maximo|minimo|aplica|cobra|calcula|bloqueia|permite)\b)/i;
const SUPERSEDE_PATTERN = /\b(substitui(?:r|u|ndo|mos)?|revoga(?:r|u|ndo|mos)?|no\s+lugar\s+d[aoe]|supersedes|replaces)\b/i;

function normalizeNoAccent(str) {
  return String(str || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

function parseWebVtt(rawContent) {
  const clean = String(rawContent || '').replace(/^\uFEFF/, '');
  const isVtt = /^\s*WEBVTT/i.test(clean) || /\d{1,2}:\d{2}:\d{2}\.\d{3}\s*-->\s*\d{1,2}:\d{2}:\d{2}\.\d{3}/.test(clean);

  if (!isVtt) {
    return { isVtt: false, speakers: [], cleanText: clean.trim(), turns: [] };
  }

  const lines = clean.split(/\r?\n/);
  const speakers = new Set();
  const turns = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^WEBVTT/i.test(line)) continue;
    if (/^NOTE\b/i.test(line)) continue;
    if (/^\d+$/.test(line)) continue;
    if (/^[a-f0-9-]{8,}\/\d+-\d+$/i.test(line)) continue;
    if (/\d{1,2}:\d{2}:\d{2}\.\d{3}\s*-->\s*\d{1,2}:\d{2}:\d{2}\.\d{3}/.test(line)) continue;

    let speaker = null;
    let text = line;

    const vTagMatch = line.match(/^<v\s+([^>]+)>(.*?)(?:<\/v>)?$/i);
    if (vTagMatch) {
      speaker = vTagMatch[1].trim();
      text = vTagMatch[2].replace(/<\/?[^>]+>/g, '').trim();
    } else {
      const colonMatch = line.match(/^([A-Za-zÀ-ÿ][A-Za-zÀ-ÿ\s.]{1,40}):\s+(.+)$/);
      if (colonMatch) {
        speaker = colonMatch[1].trim();
        text = colonMatch[2].trim();
      }
    }

    if (!text) continue;
    if (speaker) speakers.add(speaker);

    const prev = turns[turns.length - 1];
    if (prev && prev.speaker === speaker) {
      prev.text += ` ${text}`;
    } else {
      turns.push({ speaker, text });
    }
  }

  const cleanText = turns
    .map(t => (t.speaker ? `${t.speaker}: ${t.text}` : t.text))
    .join('\n');

  return {
    isVtt: true,
    speakers: Array.from(speakers),
    cleanText,
    turns,
  };
}

function extractAnchorsFromText(text, hintAnchors = []) {
  const anchors = new Set();
  for (const a of asStringArray(hintAnchors)) {
    const norm = normalizeAnchor(a);
    if (norm) anchors.add(norm);
  }

  const str = String(text || '');

  // Explicit canonical anchors (e.g. concept:cartao/juros-rotativo, db:oracle/cob.tb_parcelas)
  const explicitRegex = /\b(?:db|concept|repo|jira|api|person|team):[a-zA-Z0-9_.\-/]+/gi;
  let m;
  while ((m = explicitRegex.exec(str)) !== null) {
    const norm = normalizeAnchor(m[0].replace(/[.,;)\]]+$/, ''));
    if (norm) anchors.add(norm);
  }

  // Jira keys (e.g. COB-123)
  const jiraRegex = /\b([A-Z]{2,10}-\d+)\b/g;
  while ((m = jiraRegex.exec(str)) !== null) {
    const norm = normalizeAnchor(`jira:${m[1]}`);
    if (norm) anchors.add(norm);
  }

  // Table references (e.g. TB_PARCELAS)
  const tableRegex = /\b(TB_[A-Z0-9_]+)\b/gi;
  while ((m = tableRegex.exec(str)) !== null) {
    const norm = normalizeAnchor(`db:table/${m[1]}`);
    if (norm) anchors.add(norm);
  }

  return Array.from(anchors);
}

function extractMetrics(text) {
  const str = String(text || '');
  const percents = [];
  const durations = [];
  const currencies = [];

  let m;
  const pctRe = /(\d+(?:[.,]\d+)?)\s*%/g;
  while ((m = pctRe.exec(str)) !== null) {
    percents.push(parseFloat(m[1].replace(',', '.')));
  }

  const durRe = /(\d+(?:[.,]\d+)?)\s*(dias?|horas?|mes(?:es)?|anos?|minutos?|tentativas?)/gi;
  while ((m = durRe.exec(str)) !== null) {
    const val = parseFloat(m[1].replace(',', '.'));
    let unit = normalizeNoAccent(m[2]);
    if (unit.startsWith('dia')) unit = 'dia';
    else if (unit.startsWith('hora')) unit = 'hora';
    else if (unit.startsWith('mes')) unit = 'mes';
    else if (unit.startsWith('ano')) unit = 'ano';
    else if (unit.startsWith('minuto')) unit = 'minuto';
    else if (unit.startsWith('tentativa')) unit = 'tentativa';
    durations.push({ value: val, unit });
  }

  const curRe = /R\$\s*([\d.]+(?:,\d{1,2})?)/gi;
  while ((m = curRe.exec(str)) !== null) {
    const normalized = parseFloat(m[1].replace(/\./g, '').replace(',', '.'));
    if (!Number.isNaN(normalized)) currencies.push(normalized);
  }

  return { percents, durations, currencies };
}

function buildShortTitle(prefix, text, fallback) {
  const clean = String(text || '')
    .replace(/^[A-Za-zÀ-ÿ\s.]{1,35}:\s+/, '')
    .replace(/\[\[|\]\]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return fallback || prefix;
  const short = clean.length > 72 ? `${clean.slice(0, 69).trim()}...` : clean;
  return short;
}

function extractKnowledgeFromSignal(signal, options = {}) {
  if (typeof options.customExtractor === 'function') {
    return options.customExtractor(signal);
  }

  const vtt = parseWebVtt(signal.raw_content);
  const speakers = Array.from(new Set([...(signal.authors || []), ...vtt.speakers]));
  const globalAnchors = extractAnchorsFromText(vtt.cleanText, signal.hints?.anchors || []);
  const globalWikilinks = Array.from(new Set(extractWikilinks(vtt.cleanText)));

  const segments = vtt.isVtt
    ? vtt.turns.map(t => ({ speaker: t.speaker, text: t.text }))
    : vtt.cleanText
        .split(/\r?\n\s*\r?\n|\r?\n/)
        .map(s => s.trim())
        .filter(Boolean)
        .map(s => {
          const cm = s.match(/^([A-Za-zÀ-ÿ][A-Za-zÀ-ÿ\s.]{1,35}):\s+(.+)$/);
          if (cm && !/^(decis[aã]o|regra|pol[ií]tica|contexto|nota|resumo)$/i.test(cm[1].trim())) {
            return { speaker: cm[1].trim(), text: cm[2].trim() };
          }
          return { speaker: null, text: s };
        });

  const items = [];
  for (const seg of segments) {
    const norm = normalizeNoAccent(seg.text);
    const segAnchors = extractAnchorsFromText(seg.text, globalAnchors);
    const segLinks = Array.from(new Set(extractWikilinks(seg.text)));
    const isDecision = DECISION_PATTERN.test(norm);
    const isRule = !isDecision && (
      RULE_EXPLICIT_PATTERN.test(norm) ||
      (/\b(regra\s+de\b|taxa\s+de\b|juros\s+(?:de|do|da|em)\b|limite\s+(?:de|diario|noturno|maximo)\b|prazo\s+(?:de|maximo)\b|multa\s+de\b|estorno\s+de\b)\b/i.test(norm) &&
        NORMATIVE_CONTENT_PATTERN.test(seg.text))
    );

    if (isDecision || isRule) {
      const itemType = isDecision ? 'decision' : 'rule';
      const hasSupersedeCue = SUPERSEDE_PATTERN.test(norm);
      const metrics = extractMetrics(seg.text);
      const itemSpeakers = seg.speaker ? [seg.speaker] : speakers;

      items.push({
        type: itemType,
        title: buildShortTitle(
          itemType === 'decision' ? 'Decisão' : 'Regra',
          signal.title && segments.length === 1 ? signal.title : seg.text,
          signal.title
        ),
        text: seg.text,
        authors: itemSpeakers,
        anchors: segAnchors,
        wikilinks: segLinks.length ? segLinks : globalWikilinks,
        hasSupersedeCue,
        metrics,
        tags: Array.from(new Set([signal.source_type, ...(signal.hints?.tags || [])])),
      });
    }
  }

  // Fallback: if passed noise gate without formal decision/rule wording, record ledger observation only
  if (items.length === 0) {
    const snippet = vtt.cleanText.replace(/\s+/g, ' ').trim().slice(0, 260);
    items.push({
      type: 'observation',
      title: signal.title,
      text: snippet,
      authors: speakers,
      anchors: globalAnchors,
      wikilinks: globalWikilinks,
      hasSupersedeCue: false,
      metrics: extractMetrics(vtt.cleanText),
      tags: Array.from(new Set([signal.source_type, ...(signal.hints?.tags || [])])),
    });
  }

  const summary = `${signal.title}: ${items.length} item(ns) extraído(s) (${items.map(i => i.type).join(', ')})`;

  return {
    is_vtt: vtt.isVtt,
    speakers,
    anchors: globalAnchors,
    wikilinks: globalWikilinks,
    items,
    summary,
  };
}

module.exports = {
  parseWebVtt,
  extractAnchorsFromText,
  extractMetrics,
  extractKnowledgeFromSignal,
};
