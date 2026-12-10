import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { AgentInterruptedError, runAgentProcess } from '../src/agents/process.js';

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
