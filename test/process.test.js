import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ChildProcess, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { AgentInterruptedError, inEmptyFolder, runAgentProcess, runAttachedProcess } from '../src/agents/process.js';
import { tempDir } from './helpers.js';

const worker = `
  process.on('SIGTERM', () => {});
  process.stdout.write(JSON.stringify({ parent: Number(process.argv[1]), child: process.pid }) + '\\n');
  setTimeout(() => {}, 10_000);
`;
const agent = `
  require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(worker)}, String(process.pid)], { stdio: 'inherit' });
  setTimeout(() => {}, 10_000);
`;

function isRunning(pid) {
  // An orphan killed in a Linux container can remain as a zombie until reaped.
  const status = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' });
  if (status.error) throw status.error;
  if (status.status === 1 && !status.stdout.trim()) return false;
  assert.equal(status.status, 0, status.stderr);
  return !status.stdout.trim().startsWith('Z');
}

const failures = [
  ['timeout', /did not finish/],
  ['output rejection', /Rejected test output/],
  ['SIGINT', (error) => error instanceof AgentInterruptedError && error.exitCode === 130],
  ['SIGTERM', (error) => error instanceof AgentInterruptedError && error.exitCode === 143],
  ['SIGHUP', (error) => error instanceof AgentInterruptedError && error.exitCode === 129],
  ['SIGQUIT', (error) => error instanceof AgentInterruptedError && error.exitCode === 131],
];
const posixOnly = { skip: !['darwin', 'linux'].includes(process.platform) };
const signalListeners = () => ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT'].map((signal) => process.listenerCount(signal));

for (const [mode, expectedError] of failures) {
  test(`a POSIX agent ${mode} stops its process group`, posixOnly, async () => {
    let pids;
    const listeners = signalListeners();
    try {
      await assert.rejects(runAgentProcess({
        resolved: { command: process.execPath, prefixArgs: [], shell: false },
        args: ['-e', agent],
        label: 'Test agent',
        timeoutMs: 1500,
        onLine(line) {
          pids = JSON.parse(line);
          if (mode === 'output rejection') throw new Error('Rejected test output');
          if (mode.startsWith('SIG')) process.kill(process.pid, mode);
        },
      }), expectedError);
      assert.deepEqual(signalListeners(), listeners, 'signal handling was released');
      assert.ok(pids, 'both processes started');
      assert.equal(isRunning(pids.parent), false, 'agent was stopped');
      // The worker may still be finalizing exit just after closing its pipes.
      for (let i = 0; i < 20 && isRunning(pids.child); i++) await delay(25);
      assert.equal(isRunning(pids.child), false, 'agent descendant was stopped');
    } finally {
      for (const pid of Object.values(pids ?? {})) {
        if (isRunning(pid)) process.kill(pid, 'SIGKILL');
      }
    }
  });
}

test('stops checking output once a line was rejected', async () => {
  const lines = [];
  await assert.rejects(runAgentProcess({
    resolved: { command: process.execPath, prefixArgs: [], shell: false },
    args: ['-e', "process.stdout.write('first\\nsecond\\nthird'); setTimeout(() => {}, 10_000);"],
    label: 'Test agent',
    timeoutMs: 5000,
    onLine(line) {
      lines.push(line);
      throw new Error('Rejected test output');
    },
  }), /Rejected test output/);
  assert.deepEqual(lines, ['first']);
});

// The worker leaves the agent's process group but keeps the shared pipes open.
const escaped = `
  const worker = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(worker)}, String(process.pid)], { stdio: 'inherit', detached: true });
  worker.unref();
  setTimeout(() => {}, 10_000);
`;

test('a stopped POSIX agent does not wait forever for a descendant that left its group', { ...posixOnly, timeout: 15_000 }, async () => {
  let pids;
  const listeners = signalListeners();
  try {
    const started = Date.now();
    await assert.rejects(runAgentProcess({
      resolved: { command: process.execPath, prefixArgs: [], shell: false },
      args: ['-e', escaped],
      label: 'Test agent',
      timeoutMs: 1000,
      onLine(line) {
        pids = JSON.parse(line);
      },
    }), /did not finish/);
    assert.ok(Date.now() - started < 9000, 'rejected before the descendant exited on its own');
    assert.ok(pids, 'both processes started');
    assert.equal(isRunning(pids.parent), false, 'agent was stopped');
    assert.deepEqual(signalListeners(), listeners, 'signal handling was released');
  } finally {
    for (const pid of Object.values(pids ?? {})) {
      if (isRunning(pid)) process.kill(pid, 'SIGKILL');
    }
  }
});

const node = { command: process.execPath, prefixArgs: [], shell: false };
const signalsCatchable = { skip: process.platform === 'win32' && 'signals to the test process are not catchable on Windows' };

test('an attached sign-in runs in an empty folder that is removed afterwards and reports its exit code', async () => {
  let folder;
  const code = await inEmptyFolder((cwd) => {
    folder = cwd;
    return runAttachedProcess({ resolved: node, args: ['-e', "process.exit(require('node:fs').readdirSync('.').length === 0 ? 7 : 1)"], cwd });
  });
  assert.equal(code, 7);
  assert.equal(existsSync(folder), false, 'the folder was removed');
  await assert.rejects(runAttachedProcess({ resolved: null, args: [], notInstalled: 'Not installed.' }), /^AgentError: Not installed\.$/);
  // The agent itself must be the attached process, never a shell in front of it.
  await assert.rejects(runAttachedProcess({ resolved: { ...node, shell: true }, args: ['-e', ''], shellRefused: 'Needs a shell.' }), /^AgentError: Needs a shell\.$/);
  await assert.rejects(runAttachedProcess({ resolved: { command: 'ai-system-flow-missing-agent', prefixArgs: [], shell: false }, args: [], notInstalled: 'Not installed.' }), /Not installed\./);
});

// Starts a sign-in that runs until the test writes release(), and returns it
// once it has started, with its folder. It records a SIGTERM it receives. A
// watchdog ends it after 10 s, so a regression fails the test instead of
// hanging it, and the test's end releases it and waits for it.
async function attachedSignIn(t) {
  const dir = await tempDir();
  const [started, released, received] = ['started', 'released', 'received'].map((name) => path.join(dir, name));
  let folder;
  let settled = false;
  const script = `
    const fs = require('node:fs');
    process.on('SIGTERM', (signal) => { fs.writeFileSync(${JSON.stringify(received)}, signal); process.exit(0); });
    fs.writeFileSync(${JSON.stringify(started)}, '');
    setInterval(() => { if (fs.existsSync(${JSON.stringify(released)})) process.exit(0); }, 20);
    setTimeout(() => process.exit(9), 10_000);
  `;
  const signIn = inEmptyFolder((cwd) => {
    folder = cwd;
    return runAttachedProcess({ resolved: node, args: ['-e', script], cwd });
  }).finally(() => { settled = true; });
  // Handled at once: the test may fail before it awaits the result.
  signIn.catch(() => {});
  const release = () => {
    try {
      writeFileSync(released, '');
    } catch {
      // The test folder is already gone; the watchdog ends the sign-in.
    }
  };
  t.after(async () => {
    release();
    await signIn.catch(() => {});
  });
  for (let i = 0; i < 250 && !existsSync(started); i++) await delay(20);
  assert.ok(existsSync(started), 'the sign-in started');
  return { signIn, folder, settled: () => settled, release, received };
}

const signalTest = { ...signalsCatchable, timeout: 20_000 };

test('a terminal signal waits for the sign-in to exit, then removes its folder and reports the interruption', signalTest, async (t) => {
  const listeners = signalListeners();
  const { signIn, folder, settled, release } = await attachedSignIn(t);
  // Sent to ai-system-flow only: the agent keeps running, as one that ignores Ctrl+C would.
  process.kill(process.pid, 'SIGINT');
  await delay(300);
  assert.equal(settled(), false, 'still waiting for the agent');
  assert.equal(existsSync(folder), true, 'the folder is kept while the agent runs');
  release();
  await assert.rejects(signIn, (error) => error instanceof AgentInterruptedError && error.exitCode === 130);
  assert.equal(existsSync(folder), false, 'the folder was removed');
  assert.deepEqual(signalListeners(), listeners, 'signal handling was released');
});

test('a SIGTERM is passed on to the sign-in', signalTest, async (t) => {
  const listeners = signalListeners();
  const { signIn, folder, received } = await attachedSignIn(t);
  process.kill(process.pid, 'SIGTERM');
  await assert.rejects(signIn, (error) => error instanceof AgentInterruptedError && error.exitCode === 143);
  assert.equal(readFileSync(received, 'utf8'), 'SIGTERM', 'the agent received the SIGTERM');
  assert.equal(existsSync(folder), false, 'the folder was removed');
  assert.deepEqual(signalListeners(), listeners, 'signal handling was released');
});

test('an error from passing a signal on does not end the wait for a running sign-in', signalTest, async (t) => {
  const kill = ChildProcess.prototype.kill;
  // As Node reports a kill() that fails, such as EPERM.
  ChildProcess.prototype.kill = function () {
    this.emit('error', Object.assign(new Error('kill EPERM'), { code: 'EPERM' }));
    return false;
  };
  t.after(() => { ChildProcess.prototype.kill = kill; });
  const { signIn, folder, settled, release } = await attachedSignIn(t);
  process.kill(process.pid, 'SIGTERM');
  await delay(300);
  assert.equal(settled(), false, 'still waiting for the agent');
  assert.equal(existsSync(folder), true, 'the folder is kept while the agent runs');
  release();
  await assert.rejects(signIn, (error) => error instanceof AgentInterruptedError && error.exitCode === 143);
  assert.equal(existsSync(folder), false, 'the folder was removed');
});
