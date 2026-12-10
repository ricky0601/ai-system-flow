// Runs on a Windows CI runner. Exercises the real spawn paths for Codex: the npm
// shim entry run with Node, the shell fallback for other .cmd shims, the
// attached sign-in, stopping a hung run, and the actual @openai/codex package when it is installed. Claude
// Code and the Antigravity CLI are checked for argument quoting, which
// executables are run, the attached sign-in, and stopping.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, symlink, writeFile, cp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { antigravityArgs, createAntigravityRunner, getAntigravityLoginStatus, loginAntigravity, resolveAntigravityCommand } from '../src/agents/antigravity.js';
import { claudeArgs, createClaudeRunner, getClaudeLoginStatus, loginClaude, resolveClaudeCommand } from '../src/agents/claude.js';
import { codexExecArgs, createCodexRunner, getCodexLoginStatus, loginCodex, resolveCodexCommand } from '../src/agents/codex.js';
import { main } from '../src/cli.js';

assert.equal(process.platform, 'win32', 'this smoke test is for Windows');
const fake = fileURLToPath(new URL('./fake-codex.mjs', import.meta.url));
const base = await mkdtemp(path.join(os.tmpdir(), 'asf smoke '));
const originalPath = process.env.PATH;
// Temp folders with spaces must survive quoting.
process.env.TEMP = process.env.TMP = path.join(base, 'temp dir');
await mkdir(process.env.TEMP);

async function shimDir(name, { withEntry }) {
  const dir = path.join(base, name);
  await mkdir(dir, { recursive: true });
  if (withEntry) {
    const entryDir = path.join(dir, 'node_modules', '@openai', 'codex', 'bin');
    await mkdir(entryDir, { recursive: true });
    await cp(fake, path.join(entryDir, 'codex.js'));
    await writeFile(path.join(dir, 'codex.cmd'), '@echo off\r\nexit /b 9\r\n');
  } else {
    await writeFile(path.join(dir, 'codex.cmd'), `@echo off\r\n"${process.execPath}" "${fake}" %*\r\n`);
  }
  return dir;
}

const prompt = 'Line one\n"quoted" & <tag> | 100% 한국어\nend';
for (const [name, withEntry, shell] of [['npm shim', true, false], ['plain shim', false, true]]) {
  process.env.PATH = `${await shimDir(name, { withEntry })};${originalPath}`;
  const resolved = resolveCodexCommand();
  assert.equal(resolved.shell, shell, `${name}: shell`);

  assert.deepEqual(await getCodexLoginStatus(), { loggedIn: true, method: 'chatgpt' }, `${name}: login status`);
  if (shell) {
    // Signing in through cmd.exe would attach the shell, not Codex.
    await assert.rejects(loginCodex({ deviceAuth: true }), /codex\.cmd wrapper, which "ai-system-flow agent login" does not start through a shell/, `${name}: sign-in refused`);
  } else {
    // The fake exits with 0 only for exactly "login --device-auth".
    await loginCodex({ deviceAuth: true });
  }
  const { output, usage } = await createCodexRunner()({ prompt, schema: { type: 'object' } });
  const expected = codexExecArgs({ workDir: 'W', schemaFile: 'S', outputFile: 'O' });
  assert.equal(output.args.length, expected.length, `${name}: argument count`);
  assert.ok(output.args.includes('web_search="disabled"'), `${name}: quoted config value`);
  assert.ok(output.args[output.args.indexOf('-C') + 1].includes('temp dir'), `${name}: path with a space`);
  assert.equal(output.input, prompt, `${name}: prompt on stdin`);
  assert.equal(output.schemaExists, true, `${name}: schema file`);
  assert.equal(usage.inputTokens, 7, `${name}: usage`);
  console.log(`ok - ${name}`);
}

// A hung run is stopped together with the process behind the shell.
const pidFile = path.join(base, 'hang.pid');
process.env.FAKE_CODEX_HANG = pidFile;
await assert.rejects(createCodexRunner({ timeoutMs: 3000 })({ prompt: 'x', schema: {} }), /did not finish/);
delete process.env.FAKE_CODEX_HANG;
await new Promise((resolve) => setTimeout(resolve, 1500));
const pid = Number(await readFile(pidFile, 'utf8'));
assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, 'hung codex process was stopped');
console.log('ok - timeout stops the process tree');

// Claude Code is started without a shell: its JSON and empty arguments must
// reach it unchanged through Windows argv quoting. A claude.cmd wrapper is refused.
const fakeClaude = fileURLToPath(new URL('./fake-claude.mjs', import.meta.url));
const claudeCommand = { command: process.execPath, prefixArgs: [fakeClaude], shell: false };
assert.deepEqual(await getClaudeLoginStatus({ command: claudeCommand }), { loggedIn: true, method: 'subscription' }, 'claude: login status');
const claudeSchema = { type: 'object', properties: { a: { type: 'string', description: 'say "hi" & <bye> 100% ^ |' } } };
const claudeRun = await createClaudeRunner({ command: claudeCommand })({ prompt, schema: claudeSchema });
assert.deepEqual(claudeRun.output.args, claudeArgs({ schema: claudeSchema, model: 'sonnet' }), 'claude: arguments survive quoting');
assert.equal(claudeRun.output.input, prompt, 'claude: prompt on stdin');
// The fake exits with 0 only for exactly "auth login --claudeai" in an empty folder.
await loginClaude({ command: claudeCommand });
console.log('ok - claude arguments');

const claudeDir = path.join(base, 'claude shim');
await mkdir(claudeDir);
await writeFile(path.join(claudeDir, 'claude.cmd'), '@echo off\r\nexit /b 9\r\n');
// Only the shim folder: a Claude Code installed on the machine would rightly be preferred.
process.env.PATH = claudeDir;
assert.equal(resolveClaudeCommand().shell, null, 'claude: plain shim is refused');
await assert.rejects(getClaudeLoginStatus(), /claude\.cmd wrapper/);
process.env.PATH = originalPath;
console.log('ok - claude shim refused');

const claudePidFile = path.join(base, 'claude-hang.pid');
process.env.FAKE_CLAUDE_HANG = claudePidFile;
await assert.rejects(createClaudeRunner({ command: claudeCommand, timeoutMs: 3000 })({ prompt: 'x', schema: {} }), /did not finish/);
delete process.env.FAKE_CLAUDE_HANG;
await new Promise((resolve) => setTimeout(resolve, 1500));
const claudePid = Number(await readFile(claudePidFile, 'utf8'));
assert.throws(() => process.kill(claudePid, 0), { code: 'ESRCH' }, 'hung claude process was stopped');
console.log('ok - claude timeout stops the process tree');

// Resolve and launch a native stand-in from a PATH entry containing spaces.
// The fake script is a test-only prefix for the copied Node executable.
const fakeAgy = fileURLToPath(new URL('./fake-agy.mjs', import.meta.url));
const agyDir = path.join(base, 'agy bin');
const decoyDir = path.join(base, 'agy decoy');
await mkdir(agyDir);
await mkdir(path.join(decoyDir, 'agy.exe'), { recursive: true });
await writeFile(path.join(agyDir, 'agy.cmd'), '@echo off\r\nexit /b 9\r\n');
process.env.PATH = [decoyDir, agyDir].join(path.delimiter);
assert.equal(resolveAntigravityCommand(), null, 'agy: wrappers and directories are not run');
const agyExe = path.join(agyDir, 'agy.exe');
await cp(process.execPath, agyExe);
const resolvedAgy = resolveAntigravityCommand();
assert.deepEqual({ ...resolvedAgy, env: undefined }, { command: agyExe, prefixArgs: [], shell: false, env: undefined });
const agyCommand = { ...resolvedAgy, prefixArgs: [fakeAgy] };
process.env.PATH = originalPath;
assert.deepEqual(await getAntigravityLoginStatus({ command: agyCommand }), { loggedIn: true, method: 'google' }, 'agy: login status');
const agySchema = { type: 'object', properties: { args: { type: 'array', items: { type: 'string', description: 'say "hi" & <bye> 100% ^ |' } }, input: { type: 'string' }, env: { type: 'object' } }, required: ['args', 'input', 'env'] };
const agyRun = await createAntigravityRunner({ command: agyCommand })({ prompt, schema: agySchema });
assert.deepEqual(agyRun.output.args, antigravityArgs({ schema: agySchema }), 'agy: arguments survive quoting');
assert.equal(JSON.parse(agyRun.output.input).message.content, prompt, 'agy: prompt on stdin');
console.log('ok - resolved agy executable runs with unchanged arguments and stdin');

const agyPidFile = path.join(base, 'agy-hang.pid');
process.env.FAKE_AGY_HANG = agyPidFile;
await assert.rejects(createAntigravityRunner({ command: agyCommand, timeoutMs: 3000 })({ prompt: 'x', schema: agySchema }), /did not finish/);
delete process.env.FAKE_AGY_HANG;
await new Promise((resolve) => setTimeout(resolve, 1500));
const agyPid = Number(await readFile(agyPidFile, 'utf8'));
assert.throws(() => process.kill(agyPid, 0), { code: 'ESRCH' }, 'hung agy process was stopped');
console.log('ok - agy timeout stops the hung process');

process.env.PATH = originalPath;

// The fake signs in only for exactly "acp --login", in an empty folder, without API keys.
const agySignIn = path.join(base, 'agy-sign-in');
process.env.FAKE_AGY_SIGN_IN_FILE = agySignIn;
process.env.GEMINI_API_KEY = 'not a key';
await loginAntigravity({ command: agyCommand });
delete process.env.FAKE_AGY_SIGN_IN_FILE;
delete process.env.GEMINI_API_KEY;
assert.ok(existsSync(agySignIn), 'agy: sign-in ran');
console.log('ok - attached sign-in for codex, claude, and agy');

// Agent CLIs inside the analyzed project are never run (#16), as npx puts its
// node_modules\.bin first on PATH; a junction from outside into it does not help.
const project = path.join(base, 'Project Dir');
const projectBin = path.join(project, 'node_modules', '.bin');
const plantedMarker = path.join(base, 'planted-started');
await mkdir(projectBin, { recursive: true });
await writeFile(path.join(projectBin, 'codex.cmd'), `@echo off\r\necho started> "${plantedMarker}"\r\necho Logged in using ChatGPT\r\n`);
await cp(process.execPath, path.join(projectBin, 'agy.exe'));
const outsideShim = await shimDir('outside npm', { withEntry: true });
const lines = [];
process.env.PATH = [projectBin, '.', outsideShim].join(path.delimiter);
assert.equal(await main(['agent', 'status'], { cwd: project, out: (line) => lines.push(line), err: (line) => lines.push(line) }), 0, lines.join('\n'));
assert.deepEqual(lines, ['Codex: logged in with ChatGPT.']);
lines.length = 0;
process.env.PATH = [projectBin, '.'].join(path.delimiter);
assert.equal(await main(['agent', 'login'], { cwd: project, out: (line) => lines.push(line), err: (line) => lines.push(line) }), 1);
assert.deepEqual(lines, [`Error: Refusing to run Codex from inside the analyzed project: ${path.join('node_modules', '.bin', 'codex.cmd')}. Install Codex outside the project and make sure it is on PATH.`]);
assert.ok(!existsSync(plantedMarker), 'the codex.cmd in the project never ran');
const junction = path.join(base, 'tools junction');
await symlink(projectBin, junction, 'junction');
assert.deepEqual(resolveAntigravityCommand({ env: { Path: junction }, projectRoot: project }), { insideProject: path.join('node_modules', '.bin', 'agy.exe') });
// Analyzing one package of a workspace: npx also adds the root's node_modules\.bin.
const workspace = path.join(base, 'Work Space');
const rootBin = path.join(workspace, 'node_modules', '.bin');
const workspacePackage = path.join(workspace, 'packages', 'web');
await mkdir(rootBin, { recursive: true });
await mkdir(workspacePackage, { recursive: true });
await writeFile(path.join(rootBin, 'codex.cmd'), `@echo off\r\necho started> "${plantedMarker}"\r\necho Logged in using ChatGPT\r\n`);
lines.length = 0;
process.env.PATH = rootBin;
assert.equal(await main(['agent', 'status'], { cwd: workspacePackage, out: (line) => lines.push(line), err: (line) => lines.push(line) }), 1);
assert.deepEqual(lines, [`Error: Refusing to run Codex from node_modules/.bin above the analyzed project: ${path.join(rootBin, 'codex.cmd')}. Install Codex outside the project (for example globally) and make sure it is on PATH.`]);
assert.ok(!existsSync(plantedMarker), 'the codex.cmd in the workspace root never ran');
process.env.PATH = originalPath;
console.log('ok - agents inside the project are not run');

// The real package, when CI installed it: found and runnable, but not logged in.
if (process.env.EXPECT_REAL_CODEX) {
  const resolved = resolveCodexCommand();
  assert.ok(resolved, 'real codex found on PATH');
  console.log('real codex resolves to', resolved);
  const status = await getCodexLoginStatus();
  console.log('real codex login status', status);
  assert.notEqual(status.method, 'chatgpt', 'CI is not signed in to ChatGPT');
  console.log('ok - real @openai/codex runs');
}
