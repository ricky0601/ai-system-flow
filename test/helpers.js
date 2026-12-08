import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after } from 'node:test';

export async function tempDir() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ai-system-flow-test-'));
  after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

export async function writeTree(root, tree) {
  for (const [rel, content] of Object.entries(tree)) {
    const file = path.join(root, rel);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content);
  }
}
