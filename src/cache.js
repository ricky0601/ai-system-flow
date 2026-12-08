import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

const KEY = /^[a-f0-9]{64}$/;

/**
 * Agent results stored as one JSON file per prompt hash. Entries not touched by
 * a completed run are pruned so the folder only holds what the current
 * project state can reuse.
 */
export function createFileCache(dir, { read = true } = {}) {
  const used = new Set();
  const fileFor = (key) => {
    if (!KEY.test(key)) throw new Error(`Invalid cache key: ${key}`);
    return path.join(dir, `${key}.json`);
  };
  return {
    async get(key) {
      used.add(key);
      if (!read) return undefined;
      try {
        return JSON.parse(await readFile(fileFor(key), 'utf8'));
      } catch {
        return undefined;
      }
    },
    async set(key, value) {
      used.add(key);
      await mkdir(dir, { recursive: true });
      const file = fileFor(key);
      const temp = `${file}.${process.pid}.tmp`;
      await writeFile(temp, JSON.stringify(value));
      await rename(temp, file);
    },
    async prune() {
      let names;
      try {
        names = await readdir(dir);
      } catch {
        return 0;
      }
      let removed = 0;
      for (const name of names) {
        if (used.has(name.replace(/\.json$/, ''))) continue;
        await rm(path.join(dir, name), { force: true });
        removed += 1;
      }
      return removed;
    },
  };
}
