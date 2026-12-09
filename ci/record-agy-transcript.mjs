// Records one real Antigravity CLI extraction run with the exact arguments,
// environment, and stdin that ai-system-flow uses, and saves its stream-json
// output to test/fixtures/agy-transcript.json. The project file is synthetic.
// Needs a signed-in agy; uses one model call. Not part of the published package.
//
//   node ci/record-agy-transcript.mjs [path to agy]
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { antigravityArgs, antigravityEnv, antigravityInput, SESSION_SETTINGS } from '../src/agents/antigravity.js';
import { buildBatches } from '../src/batches.js';
import { extractionPrompt } from '../src/prompts.js';
import { EXTRACTION_SCHEMA } from '../src/schemas.js';

const OUT = fileURLToPath(new URL('../test/fixtures/agy-transcript.json', import.meta.url));
const agy = process.argv[2] ?? 'agy';
const source = [
  "import express from 'express';",
  "import { db } from './db.js';",
  '',
  'const app = express();',
  "app.post('/orders', async (req, res) => {",
  "  await db.insert('orders', req.body);",
  '  res.status(201).end();',
  '});',
  'app.listen(3000);',
];
const [batch] = buildBatches([{ path: 'src/server.js', lines: source }]);
const schema = EXTRACTION_SCHEMA;

const dir = await mkdtemp(path.join(os.tmpdir(), 'ai-system-flow-record-'));
try {
  const cwd = path.join(dir, 'empty');
  await mkdir(cwd);
  const child = spawn(agy, antigravityArgs({ schema }), { cwd, env: antigravityEnv(), stdio: ['pipe', 'pipe', 'inherit'] });
  let stdout = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
  child.stdin.end(antigravityInput(extractionPrompt(batch)));
  const code = await new Promise((resolve, reject) => child.on('error', reject).on('close', resolve));
  if (code !== 0) throw new Error(`agy exited with ${code}`);

  // Session ids and the temp folder change on every run; nothing else is altered.
  const events = stdout.split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line));
  for (const event of events) {
    for (const value of [event, event.step_update, event.result]) {
      if (value?.conversation_id) value.conversation_id = '00000000-0000-0000-0000-000000000000';
    }
    if (event.init?.cwd) event.init.cwd = '<empty temp folder>';
  }
  const versionRun = spawn(agy, ['--version'], { env: antigravityEnv() });
  let version = '';
  versionRun.stdout.setEncoding('utf8').on('data', (chunk) => { version += chunk; });
  await new Promise((resolve) => versionRun.on('close', resolve));

  await writeFile(OUT, `${JSON.stringify({ agyVersion: version.trim(), sent: { settings: SESSION_SETTINGS, schema }, events }, null, 2)}\n`);
  console.log(`Saved ${events.length} events from agy ${version.trim()} to ${path.relative(process.cwd(), OUT)}`);
} finally {
  await rm(dir, { recursive: true, force: true });
}
