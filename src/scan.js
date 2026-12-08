import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { CONFIG_FILE, OUTPUT_DIR } from './config.js';
import { isGitignored, parseGitignore } from './gitignore.js';

export class ScanError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ScanError';
  }
}

const ENV_TEMPLATE = /^\.env\.(example|sample|template|dist)$/i;
const SECRET_FILES = [
  /^\.env(\..*)?$/i,
  /\.(pem|key|p12|pfx|jks|keystore)$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/i,
  /^\.(npmrc|netrc|pypirc)$/i,
];
const PRIVATE_KEY_BLOCK = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const TOKEN_PATTERNS = [
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{36,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bsk-[A-Za-z0-9_-]{20,}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bAIza[0-9A-Za-z_-]{35}\b/g,
];

// Markers code generators put at the top of their output.
const GENERATED_MARKER = /@generated\b|\bauto-?generated\b|\bautomatically generated\b/i;
const GENERATED_SHOUT = /\bDO NOT EDIT\b/;
const MINIFIED_MIN_BYTES = 4000;
const MINIFIED_AVG_LINE = 500;
const MAX_GITIGNORE_BYTES = 256 * 1024;

export function looksGenerated(text) {
  const head = text.slice(0, 1500).split('\n').slice(0, 5).join('\n');
  return GENERATED_MARKER.test(head) || GENERATED_SHOUT.test(head);
}

export function looksMinified(bytes, lineCount) {
  return bytes >= MINIFIED_MIN_BYTES && bytes / Math.max(1, lineCount) > MINIFIED_AVG_LINE;
}

export function isSecretFileName(name) {
  if (ENV_TEMPLATE.test(name)) return false;
  return SECRET_FILES.some((pattern) => pattern.test(name));
}

/** Replaces secret-like values while keeping the line count unchanged. */
export function redactSecrets(text) {
  let count = 0;
  let result = text.replace(PRIVATE_KEY_BLOCK, (block) => {
    count += 1;
    return block.split('\n').map((_, index) => (index === 0 ? '[REDACTED PRIVATE KEY]' : '')).join('\n');
  });
  for (const pattern of TOKEN_PATTERNS) {
    result = result.replace(pattern, () => {
      count += 1;
      return '[REDACTED]';
    });
  }
  return { text: result, count };
}

export function splitLines(text) {
  const lines = text.split(/\r?\n/);
  if (lines.length > 1 && lines.at(-1) === '') lines.pop();
  return lines;
}

export function createExcludeMatcher(patterns) {
  const matchers = patterns.map((pattern) => {
    if (pattern.includes('/')) return (rel) => rel === pattern || rel.startsWith(`${pattern}/`);
    const source = [...pattern]
      .map((ch) => (ch === '*' ? '[^/]*' : ch === '?' ? '[^/]' : ch.replace(/[.+^${}()|[\]\\]/g, '\\$&')))
      .join('');
    const regex = new RegExp(`^${source}$`);
    return (rel) => rel.split('/').some((segment) => regex.test(segment));
  });
  return (rel) => matchers.some((match) => match(rel));
}

/**
 * Reads text files under the configured include paths. Never follows symlinks,
 * never reads .git, and never leaves the project folder.
 */
export async function scanProject(root, config) {
  const realRoot = await realpath(root);
  const isExcluded = createExcludeMatcher(config.exclude);
  const files = new Map();
  const skipped = new Map();
  let totalBytes = 0;
  let redactions = 0;

  const skip = (rel, reason) => {
    if (!files.has(rel) && !skipped.has(rel)) skipped.set(rel, reason);
  };

  async function readGitignore(relDir, absDir) {
    if (!config.respectGitignore) return null;
    let handle;
    try {
      handle = await open(path.join(absDir, '.gitignore'), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    } catch {
      return null;
    }
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > MAX_GITIGNORE_BYTES) return null;
      return { base: relDir, rules: parseGitignore(await handle.readFile('utf8')) };
    } finally {
      await handle.close();
    }
  }

  // .gitignore files of the folders above an include path; walk() reads the
  // include folder's own file.
  async function gitignoreChain(includeRel) {
    if (!config.respectGitignore || includeRel === '.') return [];
    const chain = [];
    const segments = includeRel.split('/').slice(0, -1);
    for (let depth = 0; depth <= segments.length; depth += 1) {
      const rel = segments.slice(0, depth).join('/');
      const entry = await readGitignore(rel, rel ? path.join(realRoot, ...segments.slice(0, depth)) : realRoot);
      if (entry) chain.push(entry);
    }
    return chain;
  }

  async function readTextFile(rel, abs, name) {
    if (files.has(rel) || skipped.has(rel)) return;
    if (isSecretFileName(name)) return skip(rel, 'possible secret file');
    let handle;
    try {
      handle = await open(abs, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    } catch (error) {
      return skip(rel, error.code === 'ELOOP' ? 'symlink not followed' : `unreadable (${error.code ?? 'error'})`);
    }
    try {
      const info = await handle.stat();
      if (!info.isFile()) return skip(rel, 'not a regular file');
      if (info.size === 0) return skip(rel, 'empty file');
      if (info.size > config.limits.maxFileBytes) return skip(rel, 'larger than limits.maxFileBytes');
      if (totalBytes + info.size > config.limits.maxTotalBytes) return skip(rel, 'limits.maxTotalBytes reached');
      const buffer = await handle.readFile();
      if (buffer.length > config.limits.maxFileBytes) return skip(rel, 'larger than limits.maxFileBytes');
      if (buffer.subarray(0, 8000).includes(0)) return skip(rel, 'binary file');
      let text;
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
      } catch {
        return skip(rel, 'not UTF-8 text');
      }
      if (looksGenerated(text)) return skip(rel, 'generated file');
      const redacted = redactSecrets(text);
      const lines = splitLines(redacted.text);
      if (looksMinified(buffer.length, lines.length)) return skip(rel, 'minified or bundled');
      redactions += redacted.count;
      totalBytes += buffer.length;
      files.set(rel, { path: rel, bytes: buffer.length, lines });
    } finally {
      await handle.close();
    }
  }

  async function walk(relDir, absDir, parentIgnores) {
    const own = await readGitignore(relDir, absDir);
    const ignores = own ? [...parentIgnores, own] : parentIgnores;
    let entries;
    try {
      entries = await readdir(absDir, { withFileTypes: true });
    } catch (error) {
      return skip(relDir || '.', `unreadable folder (${error.code ?? 'error'})`);
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      const abs = path.join(absDir, entry.name);
      if (entry.name === '.git') skip(rel, 'Git metadata');
      else if (rel === OUTPUT_DIR || rel === CONFIG_FILE) skip(rel, 'ai-system-flow file');
      else if (isExcluded(rel)) skip(rel, 'excluded by config');
      else if (entry.isSymbolicLink()) skip(rel, 'symlink not followed');
      else if (isGitignored(ignores, rel, entry.isDirectory())) skip(rel, 'ignored by .gitignore');
      else if (entry.isDirectory()) await walk(rel, abs, ignores);
      else if (entry.isFile()) await readTextFile(rel, abs, entry.name);
      else skip(rel, 'not a regular file');
    }
  }

  for (const include of config.include) {
    if (include.split('/').includes('.git')) throw new ScanError(`Include path "${include}" points into Git metadata, which ai-system-flow never reads.`);
    const abs = include === '.' ? realRoot : path.join(realRoot, ...include.split('/'));
    let real;
    try {
      real = await realpath(abs);
    } catch (error) {
      if (error.code === 'ENOENT') {
        skip(include, 'include path not found');
        continue;
      }
      throw error;
    }
    if (real !== abs) {
      throw new ScanError(`Include path "${include}" resolves through a symlink. ai-system-flow only reads real paths inside the project folder.`);
    }
    if (include !== '.' && isExcluded(include)) {
      skip(include, 'excluded by config');
      continue;
    }
    const info = await lstat(real);
    const ignores = await gitignoreChain(include);
    if (include !== '.' && isGitignored(ignores, include, info.isDirectory())) skip(include, 'ignored by .gitignore');
    else if (info.isDirectory()) await walk(include === '.' ? '' : include, real, ignores);
    else if (info.isFile()) await readTextFile(include, real, path.basename(real));
    else skip(include, 'not a regular file');
  }

  const byPath = (a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const fileList = [...files.values()].sort(byPath);
  const skippedList = [...skipped].map(([rel, reason]) => ({ path: rel, reason })).sort(byPath);
  return {
    root: realRoot,
    files: fileList,
    skipped: skippedList,
    totals: { files: fileList.length, bytes: totalBytes, skipped: skippedList.length },
    redactions,
  };
}
