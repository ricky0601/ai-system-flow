import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { test } from 'node:test';
import { main } from '../src/cli.js';
import { checkForUpdate, updateNotice } from '../src/update.js';
import { tempDir } from './helpers.js';

const respond = (body, { ok = true } = {}) => async () => ({ ok, json: async () => body });
const check = (fetch, options = {}) => checkForUpdate({ current: '0.4.0', env: {}, isTTY: true, fetch, ...options });

test('reports only a newer x.y.z version from the npm registry', async () => {
  const requests = [];
  const fetch = async (url, options) => {
    requests.push([url, options.signal instanceof AbortSignal]);
    return { ok: true, json: async () => ({ version: '0.10.0' }) };
  };
  assert.equal(await check(fetch), '0.10.0', 'compared as numbers, not text');
  assert.deepEqual(requests, [['https://registry.npmjs.org/ai-system-flow/latest', true]]);
  assert.equal(await check(respond({ version: '1.0.0' })), '1.0.0');
  for (const version of ['0.4.0', '0.3.9', '0.4.1-beta.1', 'latest', 4, undefined]) {
    assert.equal(await check(respond({ version })), null, String(version));
  }
});

test('ignores every failure', async () => {
  assert.equal(await check(respond({ version: '9.0.0' }, { ok: false })), null, 'HTTP error');
  assert.equal(await check(async () => ({ ok: true, json: async () => { throw new SyntaxError('bad'); } })), null, 'invalid JSON');
  assert.equal(await check(async () => { throw new TypeError('fetch failed'); }), null, 'network error');
  // A registry that never answers is given up on after the timeout.
  const hanging = (url, { signal }) => new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
  const started = Date.now();
  assert.equal(await check(hanging, { timeoutMs: 50 }), null);
  assert.ok(Date.now() - started < 1000);
});

test('sends no request when turned off, in CI, or without a terminal', async () => {
  let calls = 0;
  const fetch = async () => {
    calls += 1;
    return { ok: true, json: async () => ({ version: '9.0.0' }) };
  };
  assert.equal(await check(fetch, { env: { NO_UPDATE_NOTIFIER: '1' } }), null);
  assert.equal(await check(fetch, { env: { CI: 'true' } }), null);
  assert.equal(await check(fetch, { isTTY: false }), null);
  assert.equal(await check(fetch, { isTTY: undefined }), null);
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

  assert.equal(await main(['init'], options), 0);
  assert.equal(await main(['--version'], options), 0);
  assert.deepEqual(asked, [], 'only start checks');

  lines.length = 0;
  await writeFile(`${cwd}/ai-system-flow.config.json`, JSON.stringify({ include: ['app.js'] }));
  assert.equal(await main(['start', '--reuse', '--no-open'], options), 1);
  assert.deepEqual(asked, [current]);
  assert.deepEqual(lines, [
    ['err', 'Error: No saved analysis found. Run "ai-system-flow start" without --reuse first.'],
    ['out', updateNotice('99.0.0', current)],
  ]);

  lines.length = 0;
  assert.equal(await main(['start', '--reuse', '--no-open'], { ...options, checkUpdate: async () => null }), 1);
  assert.equal(lines.length, 1, 'no notice when there is no newer version');
  assert.equal(await main(['start', '--reuse', '--no-open'], { ...options, checkUpdate: async () => { throw new Error('boom'); } }), 1);
});

test('the notice names the versions, how to update, and how to turn it off', () => {
  assert.equal(
    updateNotice('0.5.0', '0.4.0'),
    'A newer ai-system-flow is available: 0.5.0 (you have 0.4.0). Run "npm install -g ai-system-flow@latest", or use "npx ai-system-flow@latest". Set NO_UPDATE_NOTIFIER=1 to turn this notice off.',
  );
});
