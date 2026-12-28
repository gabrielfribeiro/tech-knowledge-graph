'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

function isGitRepo(repoRoot) {
  try {
    const out = execFileSync('git', ['rev-parse', '--is-inside-work-tree'], {
      cwd: repoRoot,
      stdio: ['pipe', 'pipe', 'pipe'],
    }).toString().trim();
    return out === 'true';
  } catch (_) {
    return false;
  }
}

/**
 * Stages ONLY the specified files and creates a single atomic git commit.
 * Never runs `git add .` and never touches unrelated files.
 */
function atomicCommit({ repoRoot, files = [], message }) {
  if (!repoRoot || !fs.existsSync(repoRoot)) {
    return { committed: false, reason: 'invalid_repo_root' };
  }
  if (!isGitRepo(repoRoot)) {
    return { committed: false, reason: 'not_a_git_repo' };
  }

  const rootAbs = path.resolve(repoRoot);
  const relPaths = [];
  const seen = new Set();

  for (const f of files) {
    if (!f) continue;
    const abs = path.isAbsolute(f) ? path.resolve(f) : path.resolve(rootAbs, f);
    if (!abs.startsWith(rootAbs + path.sep) && abs !== rootAbs) continue;
    const rel = path.relative(rootAbs, abs).replace(/\\/g, '/');
    if (!rel || seen.has(rel)) continue;
    if (fs.existsSync(abs)) {
      seen.add(rel);
      relPaths.push(rel);
    }
  }

  if (relPaths.length === 0) {
    return { committed: false, reason: 'no_files' };
  }

  const commitMsg = String(message || 'chore(brain): update knowledge graph').trim();

  execFileSync('git', ['add', '--', ...relPaths], {
    cwd: rootAbs,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const staged = execFileSync('git', ['diff', '--cached', '--name-only', '--', ...relPaths], {
    cwd: rootAbs,
    stdio: ['pipe', 'pipe', 'pipe'],
  }).toString().trim();

  if (!staged) {
    return { committed: false, reason: 'nothing_to_commit', files: relPaths };
  }

  execFileSync('git', ['commit', '-m', commitMsg, '--', ...relPaths], {
    cwd: rootAbs,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const commitHash = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
    cwd: rootAbs,
    stdio: ['pipe', 'pipe', 'pipe'],
  }).toString().trim();

  return {
    committed: true,
    commitHash,
    files: staged.split(/\r?\n/).filter(Boolean),
    message: commitMsg,
  };
}

module.exports = { isGitRepo, atomicCommit };
