import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { ANALYSIS_VERSION } from '../src/analyze.js';
import { main } from '../src/cli.js';
import { checkForUpdate, updateNotice } from '../src/update.js';
import { tempDir } from './helpers.js';

const json = (body, init) => async () => new Response(JSON.stringify(body), init);
const check = (fetch, options = {}) => checkForUpdate({ current: '0.4.0', env: {}, isTTY: true, fetch, ...options });
// A body that sends nothing until the request is aborted.
const stalledBody = (signal) => new ReadableStream({ start(controller) { signal.addEventListener('abort', () => controller.error(signal.reason)); } });

test('reports only a newer x.y.z version from the npm registry, without following redirects', async () => {
  const requests = [];
  const fetch = async (url, options) => {
    requests.push([url, options.redirect, options.signal instanceof AbortSignal]);
    return new Response(JSON.stringify({ name: 'ai-system-flow', version: '0.10.0' }));
  };
  assert.equal(await check(fetch), '0.10.0', 'compared as numbers, not text');
  assert.deepEqual(requests, [['https://registry.npmjs.org/ai-system-flow/latest', 'error', true]]);
  assert.equal(await check(json({ version: '1.0.0' })), '1.0.0');
  for (const version of ['0.4.0', '0.3.9', '0.4.1-beta.1', '9.9.9\n\u001b]0;x\u0007', 'latest', 4, undefined]) {
    assert.equal(await check(json({ version })), null, JSON.stringify(version));
  }
});

test('ignores every failure', async () => {
  assert.equal(await check(json({ version: '9.0.0' }, { status: 503 })), null, 'HTTP error');
  assert.equal(await check(async () => new Response('{"version":')), null, 'invalid JSON');
  assert.equal(await check(async () => { throw new TypeError('fetch failed'); }), null, 'network error');
  assert.equal(await check(async () => new Response(JSON.stringify({ version: '9.0.0', pad: 'x'.repeat(2 * 1024 * 1024) }))), null, 'too large');
});

test('gives up after the time limit, before or during the answer', async () => {
  const before = (url, { signal }) => new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
  const during = async (url, { signal }) => new Response(stalledBody(signal));
  let errorBodyEnded = false;
  const errorBody = async (url, { signal }) => {
    signal.addEventListener('abort', () => { errorBodyEnded = true; });
    return new Response(stalledBody(signal), { status: 503 });
  };
  for (const fetch of [before, during, errorBody]) {
    const started = Date.now();
    assert.equal(await check(fetch, { timeoutMs: 50 }), null);
    assert.ok(Date.now() - started < 1000);
  }
  assert.ok(errorBodyEnded, 'an unread error response is ended');
});

test('sends no request when turned off, in CI, or without a terminal', async () => {
  let calls = 0;
  const fetch = async () => {
    calls += 1;
    return new Response(JSON.stringify({ version: '9.0.0' }));
  };
  for (const options of [{ env: { NO_UPDATE_NOTIFIER: '1' } }, { env: { NO_UPDATE_NOTIFIER: '' } }, { env: { CI: 'true' } }, { env: { CI: '' } }, { isTTY: false }, { isTTY: undefined }]) {
    assert.equal(await check(fetch, options), null, JSON.stringify(options));
  }
  assert.equal(calls, 0);
});

test('start prints the notice last, also after an error; other commands do not check', async () => {
  const cwd = await tempDir();
  const current = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version;
  const lines = [];
  const asked = [];
  const options = {
    cwd,
    out: (line) => lines.push(['out', line]),
    err: (line) => lines.push(['err', line]),
    checkUpdate: async ({ current: version }) => {
      asked.push(version);
      return '99.0.0';
    },
  };

  for (const argv of [['init'], ['--version'], ['--help'], ['init', '--force']]) await main(argv, options);
  assert.deepEqual(asked, [], 'only start checks');
  assert.ok(!lines.some(([, line]) => line.startsWith('A newer')));

  // A missing config ends start at once; the check was already started.
  lines.length = 0;
  assert.equal(await main(['start', '--reuse', '--no-open'], { ...options, cwd: await tempDir() }), 1);
  assert.equal(lines.length, 2);
  assert.match(lines[0][1], /^Error: .*Run "ai-system-flow init" first/);
  assert.match(lines[1][1], /^A newer ai-system-flow is available/);

  lines.length = 0;
  assert.equal(await main(['start', '--reuse', '--no-open'], options), 1);
  assert.deepEqual(asked, [current, current]);
  assert.deepEqual(lines, [
    ['err', 'Error: No saved analysis found. Run "ai-system-flow start" without --reuse first.'],
    ['out', updateNotice('99.0.0', current)],
  ]);

  for (const checkUpdate of [async () => null, async () => { throw new Error('boom'); }]) {
    lines.length = 0;
    assert.equal(await main(['start', '--reuse', '--no-open'], { ...options, checkUpdate }), 1);
    assert.deepEqual(lines, [['err', 'Error: No saved analysis found. Run "ai-system-flow start" without --reuse first.']]);
  }
});

test('a successful start prints the notice after the web view address', async () => {
  const cwd = await tempDir();
  const port = await new Promise((resolve) => {
    const server = net.createServer().listen(0, '127.0.0.1', () => {
      const { port: free } = server.address();
      server.close(() => resolve(free));
    });
  });
  await writeFile(path.join(cwd, 'ai-system-flow.config.json'), JSON.stringify({ include: ['app.js'], port }));
  await mkdir(path.join(cwd, '.ai-system-flow'));
  await writeFile(path.join(cwd, '.ai-system-flow', 'analysis.json'), JSON.stringify({ version: ANALYSIS_VERSION, language: 'en' }));
  // In a child process, which exits once main returns and the server would keep running.
  const script = `
    const { main } = await import(${JSON.stringify(new URL('../src/cli.js', import.meta.url).href)});
    const { writeSync } = await import('node:fs');
    const lines = [];
    const code = await main(['start', '--reuse', '--no-open'], { out: (line) => lines.push(line), checkUpdate: async () => '99.0.0' });
    // Written at once: process.exit does not wait for a pipe.
    writeSync(1, JSON.stringify(lines));
    process.exit(code);
  `;
  const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script], { cwd });
  const lines = JSON.parse(stdout);
  assert.match(lines.at(-2), /^ai-system-flow is running at http:\/\/127\.0\.0\.1:\d+\/ /);
  assert.match(lines.at(-1), /^A newer ai-system-flow is available: 99\.0\.0 /);
});

test('the notice names the versions, how to update, and how to turn it off', () => {
  assert.equal(
    updateNotice('0.5.0', '0.4.0'),
    'A newer ai-system-flow is available: 0.5.0 (you have 0.4.0). Run "npm install -g ai-system-flow@latest", or use "npx ai-system-flow@latest". Set NO_UPDATE_NOTIFIER=1 to turn this notice off.',
  );
});
