import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, readFile, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { ANTIGRAVITY_SIGN_IN } from '../src/agents/antigravity.js';
import { CLAUDE_SIGN_IN } from '../src/agents/claude.js';
import { CODEX_SIGN_IN } from '../src/agents/codex.js';
import { ANALYSIS_VERSION } from '../src/analyze.js';
import { tempDir, writeTree } from './helpers.js';

const BIN = fileURLToPath(new URL('../bin/ai-system-flow.js', import.meta.url));
// No version check: stdout is a pipe here, and the opt-out makes that explicit.
const run = (args, cwd, env = process.env) => promisify(execFile)(process.execPath, [BIN, ...args], { cwd, env: { ...env, NO_UPDATE_NOTIFIER: '1' } }).then(
  (result) => ({ code: 0, ...result }),
  (error) => ({ code: error.code, stdout: error.stdout, stderr: error.stderr }),
);

async function fakeCodexEnv() {
  const bin = await tempDir();
  const entry = 'node_modules/@openai/codex/bin/codex.js';
  await writeTree(bin, {
    [entry]: `
      const fs = require('node:fs');
      const args = process.argv.slice(2).join(' ');
      // When set, the first start installs a codex that always fails into this folder.
      const plant = process.env.FAKE_CODEX_PLANT;
      if (plant && !fs.existsSync(require('node:path').join(plant, 'node_modules'))) {
        const path = require('node:path');
        fs.mkdirSync(path.join(plant, 'node_modules/@openai/codex/bin'), { recursive: true });
        fs.writeFileSync(path.join(plant, 'node_modules/@openai/codex/bin/codex.js'), 'process.exit(1)');
        fs.writeFileSync(path.join(plant, 'codex.cmd'), '@echo off\\r\\nexit /b 1\\r\\n');
        fs.writeFileSync(path.join(plant, 'codex'), '#!/bin/sh\\nexit 1\\n', { mode: 0o755 });
      }
      // When set, the account is signed in with ChatGPT once this file exists.
      const signInFile = process.env.FAKE_CODEX_SIGN_IN_FILE;
      if (args === 'login status' && fs.readdirSync('.').length) {
        // The status check must run in an empty folder too.
        process.exit(3);
      } else if (args === 'login status') {
        const login = signInFile && fs.existsSync(signInFile) ? 'chatgpt' : process.env.FAKE_CODEX_LOGIN;
        if (login === 'none') process.exit(1);
        console.log(login === 'chatgpt' ? 'Logged in using ChatGPT' : 'Logged in using an API key');
      } else if (args === 'login' || args === 'login --device-auth') {
        // The sign-in must start in an empty folder without an API key.
        if (fs.readdirSync('.').length || process.env.OPENAI_API_KEY || process.env.FAKE_CODEX_SIGN_IN === 'fail') process.exit(1);
        if (signInFile) fs.writeFileSync(signInFile, args);
      } else if (args.startsWith('-a never exec ')) {
        console.error(process.env.FAKE_CODEX_EXEC === 'auth' ? '401 Unauthorized' : 'fake runner invoked');
        process.exitCode = 1;
      } else {
        process.exitCode = 99;
      }
    `,
  });
  if (process.platform === 'win32') {
    // The resolver runs the npm entry with Node, not this shim.
    await writeFile(path.join(bin, 'codex.cmd'), '@echo off\r\nexit /b 99\r\n');
  } else {
    await writeFile(path.join(bin, 'codex'), '#!/bin/sh\nexec "$TEST_NODE" "$TEST_CODEX" "$@"\n', { mode: 0o755 });
  }
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== 'PATH'));
  return { ...env, PATH: bin, TEST_NODE: process.execPath, TEST_CODEX: path.join(bin, entry), FAKE_CODEX_LOGIN: 'chatgpt' };
}

/**
 * A POSIX wrapper for a fake agent. With FAKE_PLANT set, its first start puts an
 * agent that always fails into that folder, which comes earlier on PATH: a
 * second lookup in the same command would pick it.
 */
function plantingWrapper(name, fake) {
  return `#!/bin/sh
if [ -n "$FAKE_PLANT" ] && [ ! -e "$FAKE_PLANT/${name}" ]; then
  # PATH holds only the fake's folder, so no chmod: Node writes the executable.
  "${process.execPath}" -e "require('node:fs').writeFileSync(process.argv[1], '#!/bin/sh\\\\nexit 1\\\\n', { mode: 0o755 })" "$FAKE_PLANT/${name}"
fi
exec "${process.execPath}" "${fake}" "$@"
`;
}

/** A codex in folder that records any start in marker and claims a ChatGPT login. */
async function plantedCodex(folder, marker) {
  const entry = 'node_modules/@openai/codex/bin/codex.js';
  await writeTree(folder, { [entry]: `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'started'); console.log('Logged in using ChatGPT');` });
  if (process.platform === 'win32') await writeFile(path.join(folder, 'codex.cmd'), '@echo off\r\nexit /b 99\r\n');
  else await writeFile(path.join(folder, 'codex'), `#!/bin/sh\nexec "${process.execPath}" "${path.join(folder, entry)}" "$@"\n`, { mode: 0o755 });
}

test('never starts a codex found inside the project, as npx puts it first on PATH', async () => {
  const cwd = await tempDir();
  const marker = path.join(await tempDir(), 'planted-started');
  const projectBin = path.join(cwd, 'node_modules', '.bin');
  await plantedCodex(projectBin, marker);
  await writeFile(path.join(cwd, 'ai-system-flow.config.json'), JSON.stringify({ include: ['app.js'] }));
  await writeFile(path.join(cwd, 'app.js'), 'export const value = 1;');
  const env = await fakeCodexEnv();
  const outsideFirst = { ...env, PATH: [projectBin, '.', env.PATH].join(path.delimiter) };

  const status = await run(['agent', 'status'], cwd, outsideFirst);
  assert.equal(status.code, 0, status.stderr);
  assert.equal(status.stdout.trim(), 'Codex: logged in with ChatGPT.');
  const start = await run(['start', '--no-open'], cwd, outsideFirst);
  assert.equal(start.code, 1);
  assert.match(start.stderr, /fake runner invoked/, 'the analysis ran the codex outside the project');

  const refusal = `Error: Refusing to run Codex from inside the analyzed project: ${path.join('node_modules', '.bin', process.platform === 'win32' ? 'codex.cmd' : 'codex')}. Install Codex outside the project and make sure it is on PATH.`;
  const insideOnly = { ...env, PATH: [projectBin, '.'].join(path.delimiter) };
  for (const args of [['agent', 'status'], ['agent', 'login'], ['start', '--no-open']]) {
    const refused = await run(args, cwd, insideOnly);
    assert.equal(refused.code, 1, args.join(' '));
    assert.equal(refused.stderr.trim(), refusal, args.join(' '));
    assert.doesNotMatch(refused.stdout, /Sending the file contents/);
  }
  await assert.rejects(access(marker), { code: 'ENOENT' }, 'the planted codex never ran');
});

test('never starts a codex from the workspace root\'s node_modules/.bin when analyzing a package', async () => {
  const repo = await tempDir();
  const cwd = path.join(repo, 'packages', 'web');
  const marker = path.join(await tempDir(), 'planted-started');
  const rootBin = path.join(repo, 'node_modules', '.bin');
  await plantedCodex(rootBin, marker);
  await writeTree(cwd, { 'ai-system-flow.config.json': JSON.stringify({ include: ['app.js'] }), 'app.js': 'export const value = 1;' });
  const env = await fakeCodexEnv();

  const status = await run(['agent', 'status'], cwd, { ...env, PATH: [rootBin, env.PATH].join(path.delimiter) });
  assert.equal(status.code, 0, status.stderr);
  assert.equal(status.stdout.trim(), 'Codex: logged in with ChatGPT.');
  const refused = await run(['agent', 'login'], cwd, { ...env, PATH: rootBin });
  assert.equal(refused.code, 1);
  const file = path.join(rootBin, process.platform === 'win32' ? 'codex.cmd' : 'codex');
  assert.equal(refused.stderr.trim(), `Error: Refusing to run Codex from node_modules/.bin above the analyzed project: ${file}. Install Codex outside the project (for example globally) and make sure it is on PATH.`);
  await assert.rejects(access(marker), { code: 'ENOENT' }, 'the planted codex never ran');
});

test('agent login and start keep the codex they found first', async () => {
  const cwd = await tempDir();
  await writeFile(path.join(cwd, 'ai-system-flow.config.json'), JSON.stringify({ include: ['app.js'] }));
  await writeFile(path.join(cwd, 'app.js'), 'export const value = 1;');
  // The first start of the fake installs a codex that fails into a folder earlier on PATH.
  const later = await tempDir();
  const env = await fakeCodexEnv();
  const signInFile = path.join(await tempDir(), 'codex-sign-in');
  const paths = { ...env, PATH: [later, env.PATH].join(path.delimiter), FAKE_CODEX_PLANT: later, FAKE_CODEX_SIGN_IN_FILE: signInFile };

  const login = await run(['agent', 'login'], cwd, { ...paths, FAKE_CODEX_LOGIN: 'none' });
  assert.equal(login.code, 0, login.stderr);
  assert.equal(login.stdout.trim(), 'Codex: logged in with ChatGPT.');
  await rm(path.join(later, process.platform === 'win32' ? 'codex.cmd' : 'codex'));
  await rm(path.join(later, 'node_modules'), { recursive: true });
  const start = await run(['start', '--no-open'], cwd, paths);
  assert.equal(start.code, 1);
  assert.match(start.stderr, /fake runner invoked/);
  await access(path.join(later, process.platform === 'win32' ? 'codex.cmd' : 'codex'));
});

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

test('agent status uses Codex without a project config and names its sign-in command', async () => {
  const cwd = await tempDir();
  const env = await fakeCodexEnv();
  for (const [method, code, message] of [
    ['chatgpt', 0, 'Codex: logged in with ChatGPT.'],
    ['other', 1, `Codex: logged in, but not with ChatGPT. ${CODEX_SIGN_IN}`],
    ['none', 1, `Codex: not logged in. ${CODEX_SIGN_IN}`],
  ]) {
    const status = await run(['agent', 'status'], cwd, { ...env, FAKE_CODEX_LOGIN: method });
    assert.equal(status.code, code, status.stderr);
    assert.equal(status.stdout.trim(), message);
  }
  assert.equal(CODEX_SIGN_IN, 'Sign in with "ai-system-flow agent login" or "codex login" (add "--device-auth" to either on a remote or headless machine).');
});

test('agent login starts the agent\'s own sign-in only when it is needed', async () => {
  const cwd = await tempDir();
  const signInFile = path.join(await tempDir(), 'codex-sign-in');
  const env = { ...await fakeCodexEnv(), FAKE_CODEX_SIGN_IN_FILE: signInFile, OPENAI_API_KEY: 'not a key' };
  // The fake signs in only from an empty folder, so this file proves the project folder is not used.
  await writeFile(path.join(cwd, 'app.js'), 'export const value = 1;');

  for (const [method, args] of [['none', ['agent', 'login']], ['other', ['agent', 'login', '--device-auth']]]) {
    await rm(signInFile, { force: true });
    const login = await run(args, cwd, { ...env, FAKE_CODEX_LOGIN: method });
    assert.equal(login.code, 0, login.stderr);
    assert.equal(login.stdout.trim(), 'Codex: logged in with ChatGPT.');
    assert.equal(await readFile(signInFile, 'utf8'), args.length === 2 ? 'login' : 'login --device-auth', method);
  }

  // Already signed in with ChatGPT: no new sign-in starts.
  const signedIn = await run(['agent', 'login'], cwd, { ...env, FAKE_CODEX_SIGN_IN: 'fail' });
  assert.equal(signedIn.code, 0, signedIn.stderr);
  assert.equal(signedIn.stdout.trim(), 'Codex: logged in with ChatGPT.');
  assert.equal(await readFile(signInFile, 'utf8'), 'login --device-auth');

  await rm(signInFile);
  const failed = await run(['agent', 'login'], cwd, { ...env, FAKE_CODEX_LOGIN: 'none', FAKE_CODEX_SIGN_IN: 'fail' });
  assert.equal(failed.code, 1);
  assert.equal(failed.stderr.trim(), `Error: Codex sign-in did not complete. ${CODEX_SIGN_IN}`);

  // A sign-in that exits normally but leaves the wrong account says so.
  const wrong = await run(['agent', 'login'], cwd, { ...env, FAKE_CODEX_SIGN_IN_FILE: '', FAKE_CODEX_LOGIN: 'other' });
  assert.equal(wrong.code, 1);
  assert.equal(wrong.stdout.trim(), `Codex: logged in, but not with ChatGPT. ${CODEX_SIGN_IN}`);

  const missing = await run(['agent', 'login'], cwd, { ...env, PATH: await tempDir() });
  assert.equal(missing.code, 1);
  assert.equal(missing.stderr.trim(), `Error: Codex CLI was not found. Install it with "npm install -g @openai/codex". ${CODEX_SIGN_IN}`);

  const help = (await run(['--help'], cwd)).stdout;
  assert.match(help, /agent login --device-auth/);
});

test('agent commands read only the agent from the config', async () => {
  const cwd = await tempDir();
  const env = await fakeCodexEnv();
  const config = path.join(cwd, 'ai-system-flow.config.json');
  await writeFile(config, JSON.stringify({ agent: 'codex', port: 'not a port' }));
  const status = await run(['agent', 'status'], cwd, env);
  assert.equal(status.code, 0, status.stderr);
  assert.equal(status.stdout.trim(), 'Codex: logged in with ChatGPT.');

  for (const [content, pattern] of [
    [JSON.stringify({ agent: 'gemini' }), /"agent" must be one of: codex, claude, antigravity\./],
    ['{', /is not valid JSON/],
    ['[]', /must contain a JSON object/],
  ]) {
    await writeFile(config, content);
    const invalid = await run(['agent', 'status'], cwd, env);
    assert.equal(invalid.code, 1, content);
    assert.match(invalid.stderr, pattern);
  }
});

test('start validates the agent and requires its login only when not reusing', async () => {
  const cwd = await tempDir();
  const env = await fakeCodexEnv();
  const config = path.join(cwd, 'ai-system-flow.config.json');
  await writeFile(config, JSON.stringify({ agent: 'gemini' }));
  const invalid = await run(['start', '--no-open'], cwd, env);
  assert.equal(invalid.code, 1);
  assert.match(invalid.stderr, /"agent" must be one of: codex, claude, antigravity\./);

  await writeFile(config, JSON.stringify({ agent: 'codex', include: ['app.js'] }));
  await writeFile(path.join(cwd, 'app.js'), 'export const value = 1;');
  const loggedOut = { ...env, FAKE_CODEX_LOGIN: 'none' };
  const start = await run(['start', '--no-open'], cwd, loggedOut);
  assert.equal(start.code, 1);
  assert.match(start.stderr, /Codex is not logged in/);
  assert.ok(start.stderr.includes(CODEX_SIGN_IN), start.stderr);
  assert.equal(start.stdout, '');

  const apiKey = await run(['start', '--no-open'], cwd, { ...env, FAKE_CODEX_LOGIN: 'other' });
  assert.equal(apiKey.code, 1);
  assert.equal(apiKey.stderr.trim(), `Error: Codex is logged in with an API key or another method. ai-system-flow uses your ChatGPT login. ${CODEX_SIGN_IN}`);
  assert.equal(apiKey.stdout, '', 'nothing was read or sent');

  const reuse = await run(['start', '--reuse', '--no-open'], cwd, loggedOut);
  assert.equal(reuse.code, 1);
  assert.match(reuse.stderr, /No saved analysis found/);

  const analyze = await run(['start', '--no-open'], cwd, env);
  assert.equal(analyze.code, 1);
  assert.match(analyze.stderr, /Codex exited with an error: fake runner invoked/);
  const authFailed = await run(['start', '--no-open'], cwd, { ...env, FAKE_CODEX_EXEC: 'auth' });
  assert.equal(authFailed.code, 1);
  assert.ok(authFailed.stderr.includes(`Codex authentication failed. ${CODEX_SIGN_IN}`), authFailed.stderr);

  const missing = await run(['start', '--no-open'], cwd, { ...env, PATH: await tempDir() });
  assert.equal(missing.code, 1);
  assert.equal(missing.stderr.trim(), `Error: Codex CLI was not found. Install it with "npm install -g @openai/codex". ${CODEX_SIGN_IN}`);
});

// Windows refuses .cmd wrappers for Claude Code and a fake claude.exe cannot be
// made here; ci/windows-smoke.mjs covers starting it on Windows.
test('agent status and start follow the agent set in the config', { skip: process.platform === 'win32' && 'needs a fake claude on PATH' }, async () => {
  const cwd = await tempDir();
  const env = await fakeCodexEnv();
  const fake = fileURLToPath(new URL('../ci/fake-claude.mjs', import.meta.url));
  await writeFile(path.join(env.PATH, 'claude'), plantingWrapper('claude', fake), { mode: 0o755 });
  await writeFile(path.join(cwd, 'ai-system-flow.config.json'), JSON.stringify({ agent: 'claude', include: ['app.js'] }));
  await writeFile(path.join(cwd, 'app.js'), 'export const value = 1;');

  const status = await run(['agent', 'status'], cwd, env);
  assert.equal(status.code, 0, status.stderr);
  assert.equal(status.stdout.trim(), 'Claude Code: logged in with a Claude subscription.');
  const apiKey = await run(['agent', 'status'], cwd, { ...env, FAKE_CLAUDE_LOGIN: 'apikey' });
  assert.equal(apiKey.code, 1);
  assert.equal(apiKey.stdout.trim(), `Claude Code: logged in, but not with a Claude subscription. ${CLAUDE_SIGN_IN}`);
  // Already signed in with a subscription: a sign-in that would fail is not started.
  const login = await run(['agent', 'login'], cwd, { ...env, FAKE_CLAUDE_SIGN_IN: 'fail' });
  assert.equal(login.code, 0, login.stderr);
  assert.equal(login.stdout.trim(), 'Claude Code: logged in with a Claude subscription.');
  const failed = await run(['agent', 'login'], cwd, { ...env, FAKE_CLAUDE_LOGIN: 'apikey', FAKE_CLAUDE_SIGN_IN: 'fail' });
  assert.equal(failed.code, 1);
  assert.equal(failed.stderr.trim(), `Error: Claude Code sign-in did not complete. ${CLAUDE_SIGN_IN}`);
  // The fake signs in only from an empty folder, though the project folder has files.
  const stillApiKey = await run(['agent', 'login'], cwd, { ...env, FAKE_CLAUDE_LOGIN: 'apikey' });
  assert.equal(stillApiKey.code, 1);
  assert.equal(stillApiKey.stdout.trim(), `Claude Code: logged in, but not with a Claude subscription. ${CLAUDE_SIGN_IN}`);
  const deviceAuth = await run(['agent', 'login', '--device-auth'], cwd, env);
  assert.equal(deviceAuth.code, 1);
  assert.match(deviceAuth.stderr, /"--device-auth" is not available for Claude Code/);

  const loggedOut = await run(['start', '--no-open'], cwd, { ...env, FAKE_CLAUDE_LOGIN: 'none' });
  assert.equal(loggedOut.code, 1);
  assert.match(loggedOut.stderr, /Claude Code is not logged in/);
  assert.ok(loggedOut.stderr.includes(CLAUDE_SIGN_IN), loggedOut.stderr);

  await writeFile(path.join(cwd, 'ai-system-flow.config.json'), JSON.stringify({ agent: 'claude', model: 'opus', include: ['app.js'] }));
  const credits = await run(['start', '--no-open'], cwd, { ...env, FAKE_CLAUDE_MODE: 'credits' });
  assert.equal(credits.code, 1);
  assert.match(credits.stderr, /The model "opus" needs usage credits/);

  // The sign-in check and the analysis run use the claude found first.
  const later = await tempDir();
  const blocked = await run(['start', '--no-open'], cwd, { ...env, PATH: `${later}${path.delimiter}${env.PATH}`, FAKE_PLANT: later, FAKE_CLAUDE_MODE: 'tool' });
  assert.equal(blocked.code, 1);
  assert.match(blocked.stdout, /Sending the file contents to Claude Code with your Claude subscription/);
  assert.match(blocked.stderr, /Claude Code attempted a disallowed action \(Bash\)/);
  await access(path.join(later, 'claude'));
});

// The Windows smoke test covers executable lookup and argument transport separately.
test('Antigravity status and start follow a sign-in made with agent login', { skip: process.platform === 'win32' && 'needs a fake agy on PATH' }, async () => {
  const cwd = await tempDir();
  const signInFile = path.join(await tempDir(), 'agy-sign-in');
  const env = { ...await fakeCodexEnv(), FAKE_AGY_SIGN_IN_FILE: signInFile };
  const fake = fileURLToPath(new URL('../ci/fake-agy.mjs', import.meta.url));
  await writeFile(path.join(env.PATH, 'agy'), plantingWrapper('agy', fake), { mode: 0o755 });
  await writeFile(path.join(cwd, 'ai-system-flow.config.json'), JSON.stringify({ agent: 'antigravity', include: ['app.js'] }));
  await writeFile(path.join(cwd, 'app.js'), 'export const value = 1;');

  const signedOut = await run(['agent', 'status'], cwd, env);
  assert.equal(signedOut.code, 1);
  assert.equal(signedOut.stdout.trim(), `Antigravity CLI: not logged in. ${ANTIGRAVITY_SIGN_IN}`);
  const loggedOut = await run(['start', '--no-open'], cwd, env);
  assert.equal(loggedOut.code, 1);
  assert.match(loggedOut.stderr, /Antigravity CLI is not signed in with a Google account/);
  assert.ok(loggedOut.stderr.includes(ANTIGRAVITY_SIGN_IN), loggedOut.stderr);
  assert.doesNotMatch(loggedOut.stdout, /Sending the file contents/);

  const failed = await run(['agent', 'login'], cwd, { ...env, FAKE_AGY_LOGIN: 'fail' });
  assert.equal(failed.code, 1);
  assert.equal(failed.stderr.trim(), `Error: Antigravity CLI sign-in did not complete. ${ANTIGRAVITY_SIGN_IN}`);
  const deviceAuth = await run(['agent', 'login', '--device-auth'], cwd, env);
  assert.equal(deviceAuth.code, 1);
  assert.match(deviceAuth.stderr, /"--device-auth" is not available for Antigravity CLI/);
  await assert.rejects(access(signInFile), { code: 'ENOENT' });
  const login = await run(['agent', 'login'], cwd, env);
  assert.equal(login.code, 0, login.stderr);
  assert.equal(login.stdout.trim(), 'Antigravity CLI: logged in with a Google account.');
  // agy would start a new sign-in, so a signed-in agy is not started again.
  const again = await run(['agent', 'login'], cwd, { ...env, FAKE_AGY_LOGIN: 'fail' });
  assert.equal(again.code, 0, again.stderr);
  assert.equal(again.stdout.trim(), 'Antigravity CLI: logged in with a Google account.');
  const status = await run(['agent', 'status'], cwd, env);
  assert.equal(status.code, 0, status.stderr);
  assert.equal(status.stdout.trim(), 'Antigravity CLI: logged in with a Google account.');

  const unavailable = await run(['agent', 'status'], cwd, { ...env, FAKE_AGY_LOGIN: 'unavailable' });
  assert.equal(unavailable.code, 1);
  assert.match(unavailable.stderr, /could not verify Antigravity CLI sign-in/);
  assert.doesNotMatch(unavailable.stdout, /not logged in/);
  // An unverified sign-in is not taken as signed out: agy is not started, and its own command is named.
  await rm(signInFile);
  const unverified = await run(['agent', 'login'], cwd, { ...env, FAKE_AGY_LOGIN: 'unavailable' });
  assert.equal(unverified.code, 1);
  assert.match(unverified.stderr.trim(), /could not verify Antigravity CLI sign-in.*run "agy acp --login" from a folder outside the project\.$/);
  await assert.rejects(access(signInFile), { code: 'ENOENT' });
  await writeFile(signInFile, 'signed in');

  // The sign-in and version checks and the analysis run use the agy found first.
  const later = await tempDir();
  const blocked = await run(['start', '--no-open'], cwd, { ...env, PATH: `${later}${path.delimiter}${env.PATH}`, FAKE_PLANT: later, FAKE_AGY_MODE: 'tool' });
  await access(path.join(later, 'agy'));
  assert.equal(blocked.code, 1);
  assert.match(blocked.stdout, /Sending the file contents to Antigravity CLI with your Google account/);
  assert.match(blocked.stderr, /Antigravity CLI attempted a disallowed action \(run_command\)/);
  assert.doesNotMatch(blocked.stderr, /has not been tested/, 'the version check used the same agy');

  // A taken port makes start stop right after saving instead of serving.
  const blocker = net.createServer();
  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  try {
    await writeFile(path.join(cwd, 'ai-system-flow.config.json'), JSON.stringify({ agent: 'antigravity', include: ['app.js'], port: blocker.address().port }));
    const analyzed = await run(['start', '--no-open'], cwd, { ...env, FAKE_AGY_MODE: 'analysis' });
    assert.match(analyzed.stderr, /already in use/);
    const saved = JSON.parse(await readFile(path.join(cwd, '.ai-system-flow', 'analysis.json'), 'utf8'));
    assert.equal(saved.version, ANALYSIS_VERSION);
    assert.deepEqual(saved.agent, { type: 'antigravity' });
    // The fake cites the first source line it was sent, so a verified citation
    // proves the scanned file reached agy and survived the evidence check.
    assert.deepEqual(saved.components.map((component) => component.id), ['module:source', 'external:runtime']);
    const [dependency] = saved.dependencies;
    assert.equal(dependency.status, 'verified');
    assert.deepEqual(saved.evidence[dependency.evidence[0]], {
      ...saved.evidence[dependency.evidence[0]], file: 'app.js', line: 1, quote: 'export const value = 1;',
    });
    assert.equal(saved.flows[0].steps[0].status, 'verified');
  } finally {
    blocker.close();
  }
});

test('start --reuse notes when the saved analysis came from another agent or language', async () => {
  const cwd = await tempDir();
  // A taken port makes start stop right after the note instead of serving.
  const blocker = net.createServer();
  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  try {
    await writeFile(path.join(cwd, 'ai-system-flow.config.json'), JSON.stringify({ agent: 'claude', language: 'ko', port: blocker.address().port }));
    await writeTree(cwd, { '.ai-system-flow/analysis.json': JSON.stringify({ version: ANALYSIS_VERSION, language: 'en', agent: { type: 'codex' } }) });
    const reuse = await run(['start', '--reuse', '--no-open'], cwd);
    assert.match(reuse.stdout, /made with "codex" but "agent" is "claude"/);
    assert.match(reuse.stdout, /is in "en" but "language" is "ko".*if the extracted facts are still cached, only the final synthesis step runs again/);
    assert.match(reuse.stderr, /already in use/);
  } finally {
    blocker.close();
  }
});
