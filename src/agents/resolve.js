import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import path from 'node:path';

/**
 * Finding an agent CLI on PATH without running one from the analyzed project.
 * npx and "npm exec" put node_modules/.bin of the current folder and of every
 * folder above it in front of PATH, so a codex, claude, or agy installed in the
 * project, or by one of its dependencies, would otherwise come first. Relative
 * PATH entries are never used: they resolve against whichever folder a command
 * runs in.
 */

/** A regular file this process may execute (POSIX). */
export function isExecutableFile(file) {
  try {
    if (!statSync(file).isFile()) return false;
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function realpathOrSelf(file) {
  try {
    return realpathSync.native(file);
  } catch {
    return file;
  }
}

/** Whether a PATH entry names one folder regardless of the current folder or drive. */
function isFullyQualified(dir, platform) {
  if (platform !== 'win32') return path.posix.isAbsolute(dir);
  // Windows treats \tools as absolute, but it depends on the current drive.
  return path.win32.isAbsolute(dir) && path.win32.parse(dir).root.length > 1;
}

/**
 * Searches PATH for an agent CLI. candidate(dir, pathApi) returns null or
 * { resolved, files, final }: files are every file the launch would run, and a
 * non-final match is used only when nothing better comes later. A match with a
 * file inside projectRoot, by its path or by where its links point, is skipped.
 * Returns { command, prefixArgs, shell, env } with env.PATH limited to the safe
 * entries, null when no candidate exists, or { insideProject: file } when every
 * candidate is in the project.
 */
export function resolveOnPath({ platform = process.platform, env = process.env, projectRoot, realpath = realpathOrSelf, candidate }) {
  const p = platform === 'win32' ? path.win32 : path.posix;
  // POSIX programs read only PATH; Windows matches the name in any case. The
  // process runner replaces every spelling with the one checked here.
  const pathKey = platform === 'win32' ? Object.keys(env).find((key) => key.toUpperCase() === 'PATH') : 'PATH';
  const entries = String((pathKey && env[pathKey]) ?? '').split(platform === 'win32' ? ';' : ':');
  const roots = projectRoot ? [...new Set([p.resolve(projectRoot), p.resolve(realpath(projectRoot))])] : [];
  const contains = (root, file) => {
    const rel = p.relative(root, file);
    // A folder named like "..tools" is inside; only a ".." component leads out.
    return rel === '' || !(rel === '..' || rel.startsWith(`..${p.sep}`) || p.isAbsolute(rel));
  };
  const inside = (file) => roots.some((root) => contains(root, p.resolve(file)) || contains(root, p.resolve(realpath(file))));

  const dirs = [];
  for (const entry of entries) {
    const dir = platform === 'win32' ? entry.trim().replace(/^"(.*)"$/, '$1') : entry;
    if (isFullyQualified(dir, platform) && !inside(dir)) dirs.push(dir);
  }
  const withPath = (resolved) => ({ ...resolved, env: { [pathKey ?? 'PATH']: dirs.join(platform === 'win32' ? ';' : ':') } });

  let blocked = null;
  let fallback = null;
  for (const entry of entries) {
    const dir = platform === 'win32' ? entry.trim().replace(/^"(.*)"$/, '$1') : entry;
    if (!isFullyQualified(dir, platform)) continue;
    const found = candidate(dir, p);
    if (!found) continue;
    if (inside(dir) || found.files.some(inside)) {
      blocked ??= found.files.find(inside) ?? found.files[0];
      continue;
    }
    if (found.final === false) {
      fallback ??= found.resolved;
      continue;
    }
    return withPath(found.resolved);
  }
  if (fallback) return withPath(fallback);
  if (blocked) {
    // Named relative to the project when it is there by path or by where it points.
    for (const file of [p.resolve(blocked), p.resolve(realpath(blocked))]) {
      const root = roots.find((r) => contains(r, file));
      if (root) return { insideProject: p.relative(root, file) };
    }
    return { insideProject: blocked };
  }
  return null;
}

/**
 * A program in Windows' System32 folder by its full path. spawn() would search
 * the current folder and PATH, where npx puts the project's node_modules/.bin.
 */
export function windowsSystemProgram(name, env = process.env) {
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'SYSTEMROOT');
  const root = key && isFullyQualified(env[key], 'win32') ? env[key] : 'C:\\Windows';
  return path.win32.join(root, 'System32', name);
}

export function insideProjectMessage(label, file) {
  return `Refusing to run ${label} from inside the analyzed project: ${file}. Install ${label} outside the project and make sure it is on PATH.`;
}
