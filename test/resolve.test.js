import assert from 'node:assert/strict';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { resolveAntigravityCommand } from '../src/agents/antigravity.js';
import { AGENTS } from '../src/agents/index.js';
import { resolveClaudeCommand } from '../src/agents/claude.js';
import { resolveCodexCommand } from '../src/agents/codex.js';
import { agentEnv, runAgentProcess, runAttachedProcess } from '../src/agents/process.js';
import { getClaudeLoginStatus } from '../src/agents/claude.js';
import { windowsSystemProgram } from '../src/agents/resolve.js';
import { browserCommand } from '../src/cli.js';
import { tempDir } from './helpers.js';

const only = (...files) => (file) => files.includes(file);

test('skips PATH entries inside the project, as npx puts node_modules/.bin first', () => {
  const env = { PATH: '/work/app/node_modules/.bin:/work/node_modules/.bin:/usr/local/bin' };
  const exists = only('/work/app/node_modules/.bin/codex', '/usr/local/bin/codex');
  const resolved = resolveCodexCommand({ platform: 'linux', env, exists, projectRoot: '/work/app' });
  assert.equal(resolved.command, '/usr/local/bin/codex');
  // The agent sees only checked entries; the .bin above the project is skipped too.
  assert.deepEqual(resolved.env, { PATH: '/usr/local/bin' });
});

test('skips node_modules/.bin of the folders above the project, as npx adds them, but not others', () => {
  const projectRoot = '/repo/packages/web';
  const mise = '/home/me/.local/share/mise/installs/npm-openai-codex/0.145.0/node_modules/.bin';
  const npxCache = '/home/me/.npm/_npx/1a2b/node_modules/.bin';
  const env = { PATH: ['/repo/packages/web/node_modules/.bin', '/repo/packages/node_modules/.bin', '/repo/node_modules/.bin', '/node_modules/.bin', npxCache, mise].join(':') };
  const resolved = resolveCodexCommand({ platform: 'linux', env, exists: () => true, projectRoot });
  assert.equal(resolved.command, `${npxCache}/codex`);
  assert.deepEqual(resolved.env, { PATH: `${npxCache}:${mise}` });
  assert.equal(resolveCodexCommand({ platform: 'linux', env: { PATH: `/repo/node_modules/.bin:${mise}` }, exists: () => true, projectRoot }).command, `${mise}/codex`, 'a version manager install is used');

  // Folders that only look similar are used; anything in those node_modules is not.
  for (const dir of ['/repo/node_modules2/.bin', '/repo/.bin', '/repo/packages/node_modules_old/.bin']) {
    assert.equal(resolveCodexCommand({ platform: 'linux', env: { PATH: dir }, exists: () => true, projectRoot }).command, `${dir}/codex`, dir);
  }
  for (const dir of ['/repo/node_modules/.binx', '/repo/node_modules/.bin/sub']) {
    assert.deepEqual(resolveCodexCommand({ platform: 'linux', env: { PATH: dir }, exists: () => true, projectRoot }), { aboveProject: `${dir}/codex` }, dir);
  }
  // A link to the workspace root's bin folder is skipped too.
  const linked = resolveCodexCommand({
    platform: 'linux', env: { PATH: '/opt/tools' }, exists: () => true, projectRoot,
    realpath: (file) => (file === '/opt/tools' ? '/repo/node_modules/.bin' : file),
  });
  assert.deepEqual(linked, { aboveProject: '/opt/tools/codex' });
  // Also when the workspace's node_modules itself is a link to another folder.
  const aliased = resolveCodexCommand({
    platform: 'linux', env: { PATH: '/opt/alias' }, exists: () => true, projectRoot,
    realpath: (file) => ({ '/opt/alias': '/ext/nm/.bin', '/repo/node_modules/.bin': '/ext/nm/.bin' })[file] ?? file,
  });
  assert.deepEqual(aliased, { aboveProject: '/opt/alias/codex' });
  // And a codex in an allowed folder that links to one in the workspace root's bin folder.
  const fileLink = resolveCodexCommand({
    platform: 'linux', env: { PATH: '/usr/local/bin' }, exists: () => true, projectRoot,
    realpath: (file) => (file === '/usr/local/bin/codex' ? '/repo/node_modules/.bin/codex' : file),
  });
  assert.deepEqual(fileLink, { aboveProject: '/usr/local/bin/codex' });
  // Through the npm .bin link, which leads on to the package's own file.
  const throughBin = resolveCodexCommand({
    platform: 'linux', env: { PATH: '/usr/local/bin' }, exists: () => true, projectRoot,
    realpath: (file) => (file === '/usr/local/bin/codex' ? '/repo/node_modules/@openai/codex/bin/codex.js' : file),
  });
  assert.deepEqual(throughBin, { aboveProject: '/usr/local/bin/codex' });
  // Into the workspace root's bin folder when that folder is itself a link elsewhere.
  const relocated = resolveCodexCommand({
    platform: 'linux', env: { PATH: '/usr/local/bin' }, exists: () => true, projectRoot,
    realpath: (file) => ({ '/usr/local/bin/codex': '/ext/bin/codex', '/repo/node_modules/.bin': '/ext/bin' })[file] ?? file,
  });
  assert.deepEqual(relocated, { aboveProject: '/usr/local/bin/codex' });
  // An npm global install links into its own node_modules, which is not above the project.
  const global = resolveCodexCommand({
    platform: 'linux', env: { PATH: '/usr/local/bin' }, exists: () => true, projectRoot,
    realpath: (file) => (file === '/usr/local/bin/codex' ? '/usr/local/lib/node_modules/@openai/codex/bin/codex.js' : file),
  });
  assert.equal(global.command, '/usr/local/bin/codex');

  assert.deepEqual(resolveCodexCommand({ platform: 'linux', env: { PATH: '/repo/node_modules/.bin' }, exists: () => true, projectRoot }), { aboveProject: '/repo/node_modules/.bin/codex' });
  assert.deepEqual(
    resolveCodexCommand({ platform: 'linux', env: { PATH: '/repo/node_modules/.bin:/repo/packages/web/bin' }, exists: () => true, projectRoot }),
    { insideProject: 'bin/codex' },
    'a candidate inside the project is named first',
  );
  const win = resolveAntigravityCommand({ platform: 'win32', env: { Path: 'C:\\Repo\\NODE_MODULES\\.Bin;C:\\agy' }, exists: () => true, projectRoot: 'c:\\repo\\packages\\web' });
  assert.deepEqual([win.command, win.env], ['C:\\agy\\agy.exe', { Path: 'C:\\agy' }]);
});

test('the agent\'s PATH leaves out every folder that is skipped or holds a refused candidate', () => {
  const projectRoot = '/repo/packages/web';
  const env = { PATH: '/usr/local/bin:/repo/node_modules/tool/bin:/opt/codex:/opt/later:/repo/packages/node_modules/x/bin:/home/me/bin' };
  const resolved = resolveCodexCommand({
    platform: 'linux', env, exists: (file) => !['/repo/node_modules/tool/bin/codex', '/home/me/bin/codex'].includes(file), projectRoot,
    // /usr/local/bin/codex and /opt/later/codex link into the workspace root's dependencies.
    realpath: (file) => (['/usr/local/bin/codex', '/opt/later/codex'].includes(file) ? '/repo/node_modules/evil/codex.js' : file),
  });
  assert.equal(resolved.command, '/opt/codex/codex');
  assert.deepEqual(resolved.env, { PATH: '/opt/codex:/home/me/bin' }, 'folders after the selected one are checked too');
});

test('skips relative and empty PATH entries and never sends them to the agent', () => {
  const env = { PATH: ':.:bin:./node_modules/.bin:/opt/bin' };
  const resolved = resolveClaudeCommand({ platform: 'linux', env, exists: () => true, projectRoot: '/work/app' });
  assert.equal(resolved.command, '/opt/bin/claude');
  assert.deepEqual(resolved.env, { PATH: '/opt/bin' });
});

test('a sibling folder with the same prefix is not inside the project', () => {
  const resolved = resolveAntigravityCommand({ platform: 'linux', env: { PATH: '/work/app-tools' }, exists: () => true, projectRoot: '/work/app' });
  assert.equal(resolved.command, '/work/app-tools/agy');
});

test('a project folder whose name starts with two dots is inside the project', () => {
  const posix = resolveCodexCommand({ platform: 'linux', env: { PATH: '/work/app/..tools:/opt/bin' }, exists: () => true, projectRoot: '/work/app' });
  assert.equal(posix.command, '/opt/bin/codex');
  assert.deepEqual(posix.env, { PATH: '/opt/bin' });
  assert.deepEqual(resolveCodexCommand({ platform: 'linux', env: { PATH: '/work/app/..tools' }, exists: () => true, projectRoot: '/work/app' }), { insideProject: '..tools/codex' });
  assert.deepEqual(resolveAntigravityCommand({ platform: 'win32', env: { Path: 'C:\\app\\..tools' }, exists: () => true, projectRoot: 'C:\\app' }), { insideProject: '..tools\\agy.exe' });
});

test('outside Windows, only PATH is read and replaced, not Path', () => {
  const resolved = resolveCodexCommand({ platform: 'linux', env: { Path: '/opt/bin', PATH: '/work/app/bin:/usr/bin' }, exists: () => true, projectRoot: '/work/app' });
  assert.equal(resolved.command, '/usr/bin/codex');
  assert.deepEqual(resolved.env, { PATH: '/usr/bin' });
});

test('the agent receives only the checked PATH, in a single spelling', async () => {
  const unchecked = { PATH: '/project/node_modules/.bin', Path: 'C:\\project\\bin', path: '.', OTHER: 'kept' };
  const env = agentEnv(unchecked, { env: { PATH: 'checked' } });
  assert.deepEqual(env, process.platform === 'win32' ? { OTHER: 'kept', PATH: 'checked' } : { Path: 'C:\\project\\bin', path: '.', OTHER: 'kept', PATH: 'checked' });
  const resolved = { command: process.execPath, prefixArgs: ['-e', 'process.stdout.write(process.env.PATH)'], shell: false, env: { PATH: 'checked' } };
  const { stdout } = await runAgentProcess({ resolved, args: [], env: unchecked, label: 'Test', notInstalled: 'not installed' });
  assert.equal(stdout, 'checked');
  // The attached sign-in too.
  const out = path.join(await tempDir(), 'path.txt');
  const attached = { ...resolved, prefixArgs: ['-e', 'require("node:fs").writeFileSync(process.argv[1], process.env.PATH)', out] };
  assert.equal(await runAttachedProcess({ resolved: attached, args: [], env: unchecked, label: 'Test', notInstalled: 'not installed', shellRefused: 'refused' }), 0);
  assert.equal(await readFile(out, 'utf8'), 'checked');
});

test('refuses when every candidate is inside the project, by path or where links point', () => {
  const projectRoot = '/work/app';
  const inside = resolveCodexCommand({ platform: 'linux', env: { PATH: '/work/app/node_modules/.bin' }, exists: () => true, projectRoot });
  assert.deepEqual(inside, { insideProject: 'node_modules/.bin/codex' });
  // An outside folder whose codex links into the project.
  const linked = resolveCodexCommand({
    platform: 'linux', env: { PATH: '/usr/local/bin' }, exists: () => true, projectRoot,
    realpath: (file) => (file === '/usr/local/bin/codex' ? '/work/app/tools/codex' : file),
  });
  assert.deepEqual(linked, { insideProject: 'tools/codex' }, 'named by the file in the project');
  // A project opened through a link is compared by where it points too.
  const viaLink = resolveCodexCommand({
    platform: 'linux', env: { PATH: '/real/app/bin' }, exists: () => true, projectRoot: '/home/me/app',
    realpath: (file) => (file === '/home/me/app' ? '/real/app' : file),
  });
  assert.deepEqual(viaLink, { insideProject: 'bin/codex' });
  assert.equal(resolveCodexCommand({ platform: 'linux', env: { PATH: '/work/app/bin' }, exists: () => false, projectRoot }), null, 'nothing found is reported as not installed');
});

test('on Windows, compares paths without case and checks what an npm shim runs', () => {
  const projectRoot = 'C:\\Work\\App';
  const Path = 'c:\\work\\app\\node_modules\\.bin;C:\\Users\\me\\AppData\\Roaming\\npm';
  const npm = 'C:\\Users\\me\\AppData\\Roaming\\npm';
  const entry = `${npm}\\node_modules\\@openai\\codex\\bin\\codex.js`;
  const resolved = resolveCodexCommand({
    platform: 'win32', env: { Path }, projectRoot, nodePath: 'C:\\node\\node.exe',
    exists: only('c:\\work\\app\\node_modules\\.bin\\codex.cmd', 'c:\\work\\app\\node_modules\\.bin\\node_modules\\@openai\\codex\\bin\\codex.js', `${npm}\\codex.cmd`, entry),
  });
  assert.deepEqual(resolved, { command: 'C:\\node\\node.exe', prefixArgs: [entry], shell: false, env: { Path: npm } });

  // A junction or link that leads into the project is refused.
  const junction = resolveCodexCommand({
    platform: 'win32', env: { Path: npm }, projectRoot, exists: only(`${npm}\\codex.cmd`, entry),
    realpath: (file) => (file === entry ? 'C:\\Work\\App\\vendor\\codex.js' : file),
  });
  assert.deepEqual(junction, { insideProject: 'vendor\\codex.js' });

  const onlyInside = resolveAntigravityCommand({ platform: 'win32', env: { Path: 'C:\\WORK\\APP\\bin;D:tools' }, projectRoot, exists: () => true });
  assert.deepEqual(onlyInside, { insideProject: 'bin\\agy.exe' });
});

test('on Windows, a refused Claude Code wrapper outside the project wins over a binary inside it', () => {
  const resolved = resolveClaudeCommand({
    platform: 'win32', env: { Path: 'C:\\app\\bin;C:\\tools' }, projectRoot: 'C:\\app', exists: only('C:\\app\\bin\\claude.exe', 'C:\\tools\\claude.cmd'),
  });
  assert.deepEqual(resolved, { command: 'C:\\tools\\claude.cmd', prefixArgs: [], shell: null, env: { Path: 'C:\\tools' } });
});

test('a found-only-inside agent is never started, and the message names the file', async () => {
  const resolved = { insideProject: path.join('node_modules', '.bin', 'codex') };
  const message = `Refusing to run Codex from inside the analyzed project: ${resolved.insideProject}. Install Codex outside the project and make sure it is on PATH.`;
  const options = { resolved, args: [], env: {}, label: 'Codex', notInstalled: 'not installed' };
  await assert.rejects(runAgentProcess(options), { name: 'AgentError', message });
  await assert.rejects(runAttachedProcess({ ...options, shellRefused: 'refused' }), { name: 'AgentError', message });
  // Claude Code reports it too, not as a refused claude.cmd wrapper.
  await assert.rejects(getClaudeLoginStatus({ command: resolved }), { message: message.replaceAll('Codex', 'Claude Code') });
  const above = { aboveProject: '/repo/node_modules/.bin/claude' };
  await assert.rejects(getClaudeLoginStatus({ command: above }), {
    message: 'Refusing to run Claude Code from node_modules/.bin above the analyzed project: /repo/node_modules/.bin/claude. Install Claude Code outside the project (for example globally) and make sure it is on PATH.',
  });
});

test('opens the browser and stops Windows runs with system programs, never from the project', () => {
  const url = 'http://127.0.0.1:4317';
  assert.equal(browserCommand(url, { platform: 'darwin', env: { PATH: '/work/app/node_modules/.bin' } }).command, '/usr/bin/open');
  const win = browserCommand(url, { platform: 'win32', env: { SystemRoot: 'D:\\Win', Path: 'C:\\app\\node_modules\\.bin' } });
  assert.deepEqual([win.command, win.args], ['D:\\Win\\System32\\cmd.exe', ['/d', '/c', 'start', '', url]]);
  assert.equal(windowsSystemProgram('taskkill.exe', { SYSTEMROOT: 'C:\\WINDOWS' }), 'C:\\WINDOWS\\System32\\taskkill.exe');
  assert.equal(windowsSystemProgram('taskkill.exe', { SystemRoot: 'Windows' }), 'C:\\Windows\\System32\\taskkill.exe', 'a relative SystemRoot is not used');

  const env = { PATH: '/work/app/node_modules/.bin:.:/usr/bin' };
  const linux = browserCommand(url, { platform: 'linux', env, projectRoot: '/work/app', exists: () => true });
  assert.deepEqual([linux.command, linux.args, linux.env.PATH], ['/usr/bin/xdg-open', [url], '/usr/bin']);
  assert.equal(browserCommand(url, { platform: 'linux', env: { PATH: '/work/app/node_modules/.bin' }, projectRoot: '/work/app', exists: () => true }), null);
  assert.equal(browserCommand(url, { platform: 'linux', env, projectRoot: '/work/app', exists: () => false }), null);
});

test('every agent registry entry passes the project folder to its lookup', async () => {
  const project = await tempDir();
  const bin = path.join(project, 'node_modules', '.bin');
  await mkdir(bin, { recursive: true });
  const names = process.platform === 'win32' ? ['codex.exe', 'claude.exe', 'agy.exe'] : ['codex', 'claude', 'agy'];
  for (const name of names) await writeFile(path.join(bin, name), '', { mode: 0o755 });
  const saved = process.env.PATH;
  process.env.PATH = bin;
  try {
    for (const [id, name] of [['codex', names[0]], ['claude', names[1]], ['antigravity', names[2]]]) {
      assert.deepEqual(AGENTS[id].resolveCommand({ projectRoot: project }), { insideProject: path.join('node_modules', '.bin', name) }, id);
    }
  } finally {
    process.env.PATH = saved;
  }
});

test('follows real symlinks in both directions', { skip: process.platform === 'win32' && 'needs POSIX symlinks' }, async () => {
  const project = await tempDir();
  const outside = await tempDir();
  await mkdir(path.join(project, 'bin'));
  await writeFile(path.join(project, 'bin', 'codex'), '#!/bin/sh\n', { mode: 0o755 });
  await writeFile(path.join(outside, 'codex'), '#!/bin/sh\n', { mode: 0o755 });
  // An outside PATH folder that is a link to the project's bin folder.
  const intoProject = path.join(await tempDir(), 'bin');
  await symlink(path.join(project, 'bin'), intoProject);
  assert.deepEqual(resolveCodexCommand({ env: { PATH: intoProject }, projectRoot: project }), { insideProject: path.join('bin', 'codex') });
  // A project folder that is a link to an outside folder.
  const outOfProject = path.join(project, 'linked');
  await symlink(outside, outOfProject);
  assert.equal(resolveCodexCommand({ env: { PATH: `${outOfProject}:${outside}` }, projectRoot: project }).command, path.join(outside, 'codex'));
});
