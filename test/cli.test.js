import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { tempDir } from './helpers.js';

const BIN = fileURLToPath(new URL('../bin/ai-system-flow.js', import.meta.url));
const run = (args, cwd) => promisify(execFile)(process.execPath, [BIN, ...args], { cwd }).then(
  (result) => ({ code: 0, ...result }),
  (error) => ({ code: error.code, stdout: error.stdout, stderr: error.stderr }),
);

test('prints help and rejects unknown commands or options', async () => {
  const cwd = await tempDir();
  assert.match((await run(['--help'], cwd)).stdout, /ai-system-flow <command>/);
  const unknown = await run(['scan'], cwd);
  assert.equal(unknown.code, 1);
  assert.match(unknown.stderr, /Unknown command "scan"/);
  const badFlag = await run(['init', '--force'], cwd);
  assert.equal(badFlag.code, 1);
  assert.match(badFlag.stderr, /Unknown option "--force"/);
});

test('init creates the config once', async () => {
  const cwd = await tempDir();
  const first = await run(['init'], cwd);
  assert.equal(first.code, 0, first.stderr);
  await access(path.join(cwd, 'ai-system-flow.config.json'));
  const second = await run(['init'], cwd);
  assert.equal(second.code, 1);
  assert.match(second.stderr, /already exists/);
});

test('start without a config or saved analysis explains what to do', async () => {
  const cwd = await tempDir();
  assert.match((await run(['start'], cwd)).stderr, /Run "ai-system-flow init" first/);
  await run(['init'], cwd);
  assert.match((await run(['start', '--reuse', '--no-open'], cwd)).stderr, /No saved analysis found/);
});
