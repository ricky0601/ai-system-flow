import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { after, test } from 'node:test';
import { promisify } from 'node:util';
import { ANALYSIS_VERSION } from '../src/analyze.js';
import { main } from '../src/cli.js';
import { checkForUpdate, updateNotice } from '../src/update.js';
import { tempDir } from './helpers.js';

const UPDATE_MODULE = JSON.stringify(new URL('../src/update.js', import.meta.url).href);

// A local HTTP server standing in for the registry; the check reaches it with
// http.request. `sockets` counts the connections the server saw open and close.
async function serve(handler) {
  const sockets = { opened: 0, closed: 0 };
  const server = http.createServer(handler);
  server.on('connection', (socket) => {
    sockets.opened += 1;
    socket.on('close', () => { sockets.closed += 1; });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return { url: `http://127.0.0.1:${server.address().port}/ai-system-flow/latest`, sockets };
}
const answer = (status, body, headers = {}) => (req, res) => {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
};
const stall = () => {};
const check = (url, options = {}) => checkForUpdate({ current: '0.4.0', env: {}, isTTY: true, request: http.request, url, ...options });
const runChild = (script, env = process.env) =>
  promisify(execFile)(process.execPath, ['--input-type=module', '-e', script], { env, timeout: 15000 });

async function until(condition) {
  for (let i = 0; i < 100 && !condition(); i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  return condition();
}

test('asks the npm registry with an agent of its own and reports only a newer x.y.z version', async () => {
  const asked = [];
  const request = (url, options) => {
    asked.push([url, options.agent]);
    throw new Error('no network in tests');
  };
  assert.equal(await checkForUpdate({ current: '0.4.0', env: {}, isTTY: true, request }), null);
  assert.deepEqual(asked, [['https://registry.npmjs.org/ai-system-flow/latest', false]]);

  let version;
  const { url } = await serve((req, res) => answer(200, { name: 'ai-system-flow', version })(req, res));
  version = '0.10.0';
  assert.equal(await check(url), '0.10.0', 'compared as numbers, not text');
  version = '1.0.0';
  assert.equal(await check(url), '1.0.0');
  version = '0.4.1';
  assert.equal(await check(url), '0.4.1', 'a patch release');
  const huge = '9'.repeat(20);
  for (version of ['0.4.0', '0.3.9', '0.4.1-beta.1', '0.4.1+build', 'v0.5.0', '00.5.0', '0.05.0', `${huge}.0.0`, `1.0.${'1'.repeat(70)}`, '9.9.9\n\u001b]0;x\u0007', 'latest', 4, undefined]) {
    assert.equal(await check(url), null, JSON.stringify(version));
  }

  // The installed version may be a prerelease or carry build metadata.
  version = '0.4.0';
  assert.equal(await check(url, { current: '0.4.0-beta.1' }), '0.4.0', 'a release is newer than its prerelease');
  assert.equal(await check(url, { current: '0.4.0+local' }), null, 'build metadata is not a newer version');
  assert.equal(await check(url, { current: '0.3.0+local' }), '0.4.0');
  for (const current of ['v0.3.0', '0.3', '01.0.0', '']) {
    assert.equal(await check(url, { current }), null, `installed ${JSON.stringify(current)}`);
  }
});

test('ignores every failure and follows no redirect', async () => {
  const target = await serve(answer(200, { version: '9.0.0' }));
  const redirect = await serve(answer(301, '', { location: target.url }));
  assert.equal(await check(redirect.url), null, 'redirect');
  assert.equal(target.sockets.opened, 0, 'the redirect target is never asked');
  assert.equal(await check((await serve(answer(503, { version: '9.0.0' }))).url), null, 'HTTP error');
  assert.equal(await check((await serve(answer(200, '{"version":'))).url), null, 'invalid JSON');
  assert.equal(await check((await serve(answer(200, { version: '9.0.0', pad: 'x'.repeat(2 * 1024 * 1024) }))).url), null, 'too large');
  // A server that accepts and drops the connection, held open so no other
  // process can take its port.
  const dropping = net.createServer((socket) => socket.destroy());
  await new Promise((resolve) => dropping.listen(0, '127.0.0.1', resolve));
  after(() => new Promise((resolve) => dropping.close(resolve)));
  assert.equal(await check(`http://127.0.0.1:${dropping.address().port}/`), null, 'connection dropped');
});

// A deadline far beyond the test's own timeout: these must settle without it.
test('settles at once, without waiting for the time limit, when the answer fails part-way', { timeout: 10000 }, async () => {
  const cutOff = (req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write('{"version":');
    setTimeout(() => res.socket.destroy(), 20);
  };
  const endless = (req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write(`{"version":"9.0.0","pad":"${'x'.repeat(2 * 1024 * 1024)}`);
  };
  const errorBody = (req, res) => {
    res.writeHead(503);
    res.write('unavailable');
  };
  for (const handler of [cutOff, endless, errorBody]) {
    const { url, sockets } = await serve(handler);
    assert.equal(await check(url, { timeoutMs: 60000 }), null, handler.name);
    assert.ok(await until(() => sockets.opened === 1 && sockets.closed === 1), `${handler.name}: the connection is closed`);
  }
});

test('gives up after the time limit, before or during the answer, and closes the connection', async () => {
  const before = stall;
  const during = (req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write('{"version":');
  };
  for (const handler of [before, during]) {
    const { url, sockets } = await serve(handler);
    let answered = false;
    // The deadline is long enough for a local answer to start arriving.
    const request = (target, options, callback) => http.request(target, options, (res) => {
      answered = true;
      callback(res);
    });
    assert.equal(await check(url, { request, timeoutMs: 300 }), null);
    assert.equal(answered, handler === during, 'the deadline came in the intended phase');
    assert.ok(await until(() => sockets.opened === 1 && sockets.closed === 1), 'the connection is closed');
  }

  // Still connecting: a name lookup that never answers.
  let pending = null;
  const request = (url, options, callback) => {
    pending = http.request(url, { ...options, lookup: () => {} }, callback);
    return pending;
  };
  assert.equal(await check('http://registry.invalid/', { request, timeoutMs: 50 }), null);
  assert.ok(pending.destroyed, 'the connecting request is ended');
});

test('a stalled registry does not keep the process alive after the time limit', async () => {
  const { url } = await serve(stall);
  const script = `
    import http from 'node:http';
    const { checkForUpdate } = await import(${UPDATE_MODULE});
    console.log(JSON.stringify(await checkForUpdate({ current: '0.4.0', env: {}, isTTY: true, request: http.request, url: ${JSON.stringify(url)}, timeoutMs: 300 })));
  `;
  // The stalled server never answers: only the time limit lets the child exit
  // before runChild's watchdog kills it.
  const { stdout } = await runChild(script);
  assert.equal(stdout.trim(), 'null');
});

test('an early answer cancels the time limit, so the process exits at once', async () => {
  const { url } = await serve(answer(200, { version: '9.0.0' }));
  const script = `
    import http from 'node:http';
    const { checkForUpdate } = await import(${UPDATE_MODULE});
    console.log(JSON.stringify(await checkForUpdate({ current: '0.4.0', env: {}, isTTY: true, request: http.request, url: ${JSON.stringify(url)}, timeoutMs: 60000 })));
  `;
  // A timer left running would hold the child past runChild's watchdog.
  assert.equal((await runChild(script)).stdout.trim(), '"9.0.0"');
});

test('never uses a proxy, even when Node is told to read proxy variables', async (t) => {
  // The check's own https.request, so the transport used against npm. The
  // target speaks no TLS: only the connection it sees matters.
  let reached = 0;
  const target = net.createServer((socket) => {
    reached += 1;
    socket.destroy();
  });
  await new Promise((resolve) => target.listen(0, '127.0.0.1', resolve));
  after(() => new Promise((resolve) => target.close(resolve)));
  const url = `https://127.0.0.1:${target.address().port}/ai-system-flow/latest`;
  let proxied = 0;
  const proxy = http.createServer((req, res) => {
    proxied += 1;
    res.destroy();
  });
  proxy.on('connect', (req, socket) => {
    proxied += 1;
    socket.destroy();
  });
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  after(() => {
    proxy.closeAllConnections();
    return new Promise((resolve) => proxy.close(resolve));
  });
  const proxyUrl = `http://127.0.0.1:${proxy.address().port}`;
  // The first request uses Node's default agent and shows whether this Node
  // reads proxy variables at all.
  const script = `
    import https from 'node:https';
    const { checkForUpdate } = await import(${UPDATE_MODULE});
    await new Promise((resolve) => https.get(${JSON.stringify(url)}, (res) => res.resume().on('end', resolve)).on('error', resolve));
    console.log(JSON.stringify(await checkForUpdate({ current: '0.4.0', env: {}, isTTY: true, url: ${JSON.stringify(url)} })));
  `;
  const env = { ...process.env, NODE_USE_ENV_PROXY: '1', HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl, http_proxy: proxyUrl, https_proxy: proxyUrl, NO_PROXY: '', no_proxy: '' };
  const { stdout } = await runChild(script, env);
  assert.equal(stdout.trim(), 'null');
  if (proxied === 0) {
    t.skip('this Node does not read proxy variables');
    return;
  }
  assert.equal(proxied, 1, 'only the default-agent request went through the proxy');
  assert.equal(reached, 1, 'the check connected to the registry directly');
});

test('sends no request when turned off, in CI, or without a terminal', async () => {
  let calls = 0;
  const request = () => {
    calls += 1;
    throw new Error('no request expected');
  };
  for (const options of [{ env: { NO_UPDATE_NOTIFIER: '1' } }, { env: { NO_UPDATE_NOTIFIER: '' } }, { env: { CI: 'true' } }, { env: { CI: '' } }, { isTTY: false }]) {
    assert.equal(await check('http://127.0.0.1:9/', { request, ...options }), null, JSON.stringify(options));
  }
  assert.equal(calls, 0);
  // By default the check looks at the real stdout, a pipe here.
  const script = `
    const { checkForUpdate } = await import(${UPDATE_MODULE});
    let calls = 0;
    const result = await checkForUpdate({ current: '0.4.0', env: {}, request: () => { calls += 1; throw new Error('no request expected'); } });
    console.log(JSON.stringify([result, calls]));
  `;
  assert.equal((await runChild(script)).stdout.trim(), '[null,0]');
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

  // An unknown option ends start before it begins: no check.
  lines.length = 0;
  assert.equal(await main(['start', '--bogus'], options), 1);
  assert.deepEqual(asked, [current, current]);
  assert.ok(!lines.some(([, line]) => line.startsWith('A newer')));
});

test('start (without --reuse) runs while the check is still pending', async () => {
  const lines = [];
  let release;
  const run = main(['start', '--no-open'], {
    cwd: await tempDir(),
    out: (line) => lines.push(['out', line]),
    err: (line) => lines.push(['err', line]),
    checkUpdate: () => new Promise((resolve) => { release = resolve; }),
  });
  assert.ok(await until(() => lines.length === 1 && release), 'start finished its work while the check was pending');
  assert.match(lines[0][1], /^Error: .*Run "ai-system-flow init" first/);
  release('99.0.0');
  assert.equal(await run, 1);
  assert.match(lines[1][1], /^A newer ai-system-flow is available: 99\.0\.0 /);
});

test('a successful start prints the notice after the web view address', async () => {
  const cwd = await tempDir();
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
  // The config needs a fixed port, which another process can take between
  // finding it free and the child binding it: try again with another.
  let lines = null;
  for (let attempt = 0; attempt < 3 && !lines; attempt += 1) {
    const port = await new Promise((resolve) => {
      const server = net.createServer().listen(0, '127.0.0.1', () => {
        const { port: free } = server.address();
        server.close(() => resolve(free));
      });
    });
    await writeFile(path.join(cwd, 'ai-system-flow.config.json'), JSON.stringify({ include: ['app.js'], port }));
    const { stdout, stderr } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script], { cwd, timeout: 15000 })
      .catch((error) => ({ stdout: '', stderr: error.stderr }));
    if (stdout) lines = JSON.parse(stdout);
    else if (!/EADDRINUSE|in use/i.test(stderr)) assert.fail(`start failed: ${stderr}`);
  }
  assert.ok(lines, 'start succeeded within three ports');
  assert.match(lines.at(-2), /^ai-system-flow is running at http:\/\/127\.0\.0\.1:\d+\/ /);
  assert.match(lines.at(-1), /^A newer ai-system-flow is available: 99\.0\.0 /);
});

test('the notice names the versions, how to update, and how to turn it off', () => {
  assert.equal(
    updateNotice('0.5.0', '0.4.0'),
    'A newer ai-system-flow is available: 0.5.0 (you have 0.4.0). Run "npm install -g ai-system-flow@latest", or use "npx ai-system-flow@latest". Set NO_UPDATE_NOTIFIER=1 to turn this notice off.',
  );
});
