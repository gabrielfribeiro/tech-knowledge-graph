'use strict';

const fs = require('fs');
const path = require('path');
const { BaseConnector } = require('./base-connector');

const ALLOWED_EXTS = new Set(['.vtt', '.txt', '.md']);

function collectDropFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectDropFiles(full, out);
    } else if (entry.isFile() && ALLOWED_EXTS.has(path.extname(entry.name).toLowerCase())) {
      out.push(full);
    }
  }
  return out.sort();
}

function titleFromFile(filePath, rawContent) {
  const headingMatch = String(rawContent || '').match(/^\s*#\s+(.+)$/m);
  if (headingMatch) return headingMatch[1].trim();
  const base = path.basename(filePath, path.extname(filePath));
  return base.replace(/[-_]+/g, ' ').trim();
}

/**
 * Zero-burocracy inbound connector: reads Teams transcripts (.vtt) and copied threads (.txt/.md)
 * dropped inside inbox/<tenant>/ (or a single file passed via config.filePath).
 */
class TranscriptDropConnector extends BaseConnector {
  constructor() {
    super('transcript-drop');
  }

  fetchSignals({ tenant, config = {} }) {
    const inboxDir = config.inboxDir || null;
    const singleFile = config.filePath || null;

    let files = [];
    let baseDir = inboxDir;

    if (singleFile) {
      const abs = path.resolve(singleFile);
      if (!fs.existsSync(abs)) {
        throw new Error(`Arquivo não encontrado para ingestão: ${abs}`);
      }
      files = [abs];
      baseDir = path.dirname(abs);
    } else if (inboxDir) {
      files = collectDropFiles(path.resolve(inboxDir));
      baseDir = path.resolve(inboxDir);
    }

    const signals = [];
    for (const file of files) {
      const rawContent = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
      if (!rawContent.trim()) continue;
      const stat = fs.statSync(file);
      const ext = path.extname(file).toLowerCase();
      const rel = path.relative(baseDir, file).replace(/\\/g, '/');
      const isVtt = ext === '.vtt' || /^\s*WEBVTT/i.test(rawContent);

      signals.push({
        tenant,
        source_type: isVtt ? 'meeting' : 'teams',
        source_id: `drop:${rel}`,
        source_url: null,
        timestamp: stat.mtime.toISOString(),
        authors: [],
        title: titleFromFile(file, rawContent),
        raw_content: rawContent,
        hints: {
          tags: [isVtt ? 'reuniao' : 'thread'],
        },
      });
    }

    return {
      signals,
      nextCursor: new Date().toISOString(),
    };
  }
}

module.exports = { TranscriptDropConnector };
