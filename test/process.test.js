import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ChildProcess, spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { AgentError, AgentInterruptedError, inEmptyFolder, runAgentProcess, runAttachedProcess } from '../src/agents/process.js';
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

test('a failing onStop still stops the POSIX process group and reports the run error', posixOnly, async () => {
  let pids;
  let notified;
  const listeners = signalListeners();
  try {
    await assert.rejects(runAgentProcess({
      resolved: { command: process.execPath, prefixArgs: [], shell: false },
      args: ['-e', agent],
      label: 'Test agent',
      timeoutMs: 5000,
      onLine(line) {
        pids = JSON.parse(line);
        throw new Error('Rejected test output');
      },
      onStop(error) {
        notified = error;
        throw new Error('onStop failed');
      },
    }), /Rejected test output/);
    assert.match(notified?.message ?? '', /Rejected test output/, 'onStop was told the run error');
    assert.deepEqual(signalListeners(), listeners, 'signal handling was released');
    assert.equal(isRunning(pids.parent), false, 'agent was stopped');
    for (let i = 0; i < 20 && isRunning(pids.child); i++) await delay(25);
    assert.equal(isRunning(pids.child), false, 'agent descendant was stopped');
  } finally {
    for (const pid of Object.values(pids ?? {})) {
      if (isRunning(pid)) process.kill(pid, 'SIGKILL');
    }
  }
});

test('a falsy value thrown from onLine fails the run', async () => {
  for (const thrown of [null, undefined, 0, '']) {
    await assert.rejects(runAgentProcess({
      resolved: { command: process.execPath, prefixArgs: [], shell: false },
      args: ['-e', "process.stdout.write('line\\n'); setTimeout(() => {}, 10_000);"],
      label: 'Test agent',
      timeoutMs: 5000,
      onLine() {
        throw thrown;
      },
    }), (error) => error instanceof AgentError && error.message === 'Test agent output was rejected.', JSON.stringify(thrown));
  }
});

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

// Stands in for ai-system-flow: two agent runs at once, as an analysis does.
// Each agent starts a descendant in its group, reports both pids, and ends
// after about two seconds of its own running time. The time limit is shorter
// than the suspension the test makes. Suspending the test runner itself is
// not possible, hence a separate process.
const suspendAgent = `
  const worker = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30_000)'], { stdio: 'ignore' });
  process.stdout.write(JSON.stringify({ agent: process.pid, worker: worker.pid }) + '\\n');
  let ticks = 0;
  const tick = setInterval(() => {
    if (++ticks < 40) return;
    clearInterval(tick);
    process.exit(0);
  }, 50);
`;
const suspendCli = `
  const { runAgentProcess } = await import(${JSON.stringify(new URL('../src/agents/process.js', import.meta.url).href)});
  const listeners = () => ['SIGTSTP', 'SIGCONT'].map((signal) => process.listenerCount(signal));
  const write = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
  write({ idle: listeners() });
  // Two Ctrl+Z already queued when the first is handled, made deterministic.
  process.on('SIGUSR2', () => {
    process.emit('SIGTSTP', 'SIGTSTP');
    process.emit('SIGTSTP', 'SIGTSTP');
  });
  const run = () => runAgentProcess({
    resolved: { command: process.execPath, prefixArgs: [], shell: false },
    args: ['-e', ${JSON.stringify(suspendAgent)}],
    label: 'Test agent',
    timeoutMs: 3000,
    onLine: (line) => write({ started: JSON.parse(line) }),
  });
  const results = await Promise.allSettled([run(), run()]);
  write({ results: results.map((r) => r.status === 'fulfilled' ? r.value.code : r.reason.message), listeners: listeners() });
`;

/** The ps state letter of a process: T when stopped by job control, '' when gone. */
function stateOf(pid) {
  const status = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8', timeout: 5000 });
  if (status.error) throw status.error;
  return status.stdout.trim().slice(0, 1);
}
async function until(condition, what, ms = 5000) {
  const end = performance.now() + ms;
  while (!condition() && performance.now() < end) await delay(20);
  assert.ok(condition(), what);
}
/** Starts a stand-in script and collects the JSON lines it writes. */
function startStandIn(script) {
  const cli = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
  const lines = [];
  let buffer = '';
  cli.stdout.setEncoding('utf8').on('data', (chunk) => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      lines.push(JSON.parse(buffer.slice(0, newline)));
      buffer = buffer.slice(newline + 1);
    }
  });
  const exited = new Promise((resolve) => cli.on('close', resolve));
  return { cli, lines, exited };
}
function killAll(pids) {
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // already gone
    }
  }
}

test('Ctrl+Z suspends every running agent group with ai-system-flow, and fg continues them', { ...posixOnly, timeout: 30_000 }, async () => {
  const { cli, lines, exited } = startStandIn(suspendCli);
  // Every process the test started, recorded as soon as it is reported.
  const pids = () => lines.filter((line) => line.started).flatMap(({ started }) => [started.agent, started.worker]);
  try {
    // Pids first, so that cleanup knows every process if a check below fails.
    await until(() => pids().length === 4, 'both agents started');
    assert.deepEqual(lines[0], { idle: [0, 0] }, 'no handler while no agent runs');
    const agents = pids();

    // What the terminal sends on Ctrl+Z.
    cli.kill('SIGTSTP');
    await until(() => [cli.pid, ...agents].every((pid) => stateOf(pid) === 'T'), 'ai-system-flow, both agents, and their descendants are stopped');
    // Longer than the 3 s time limit: suspended time must not count.
    await delay(3500);
    assert.ok([cli.pid, ...agents].every((pid) => stateOf(pid) === 'T'), 'everything stays stopped');

    // What the shell sends on fg.
    cli.kill('SIGCONT');
    const workers = lines.filter((line) => line.started).map(({ started }) => started.worker);
    await until(() => workers.every((pid) => !['T', ''].includes(stateOf(pid))), 'the descendants run again');

    // Two queued Ctrl+Z stop once, so one fg is enough.
    cli.kill('SIGUSR2');
    await until(() => [cli.pid, ...agents].every((pid) => stateOf(pid) === 'T'), 'stopped again');
    cli.kill('SIGCONT');
    await until(() => [cli.pid, ...workers].every((pid) => !['T', ''].includes(stateOf(pid))), 'one fg continues ai-system-flow and the descendants');
    const watchdog = new AbortController();
    const code = await Promise.race([exited, delay(15_000, 'still running', { signal: watchdog.signal })]);
    watchdog.abort();
    assert.equal(code, 0, 'the stand-in finished');
    assert.deepEqual(lines.at(-1), { results: [0, 0], listeners: [0, 0] }, 'both runs finished normally and released the handlers');
  } finally {
    // A failed run can leave processes stopped: continue, then end them.
    killAll([cli.pid, ...pids()]);
  }
});

// Stands in for ai-system-flow, one run after another, and records the
// signals sent to agent groups. 1: the run's close comes before its SIGCONT
// handler (the handler is removed to force this order). 2: the next run, with
// a 3 s limit, is suspended after 1.5 s. 3: the agent has exited when Ctrl+Z
// comes, while a descendant outside its group keeps the run open.
const suspendOrderCli = `
  const { runAgentProcess } = await import(${JSON.stringify(new URL('../src/agents/process.js', import.meta.url).href)});
  const write = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
  const sent = [];
  const kill = process.kill;
  process.kill = (pid, signal) => {
    if (pid < 0) sent.push(signal);
    return kill.call(process, pid, signal);
  };
  const run = (phase, agent, timeoutMs, onStart) => runAgentProcess({
    resolved: { command: process.execPath, prefixArgs: [], shell: false },
    args: ['-e', agent],
    label: 'Test agent',
    timeoutMs,
    onLine(line) {
      onStart?.();
      write({ phase, started: JSON.parse(line) });
    },
  }).then((result) => result.code, (error) => error.message).then((result) => write({ phase, result, sent: sent.splice(0) }));
  await run(1, ${JSON.stringify(suspendAgent)}, 30_000, () => {
    for (const listener of process.listeners('SIGCONT')) process.off('SIGCONT', listener);
  });
  await run(2, "process.stdout.write(JSON.stringify({ agent: process.pid }) + '\\\\n'); setTimeout(() => {}, 30_000);", 3000);
  await run(3, ${JSON.stringify(`
    const worker = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30_000)'], { stdio: 'inherit', detached: true });
    worker.unref();
    process.stdout.write(JSON.stringify({ agent: process.pid, worker: worker.pid }) + '\\n');
  `)}, 30_000);
`;

test('a suspended run continues its group when it ends first, keeps its unspent time, and never continues a group it could not stop', { ...posixOnly, timeout: 30_000 }, async () => {
  const { cli, lines, exited } = startStandIn(suspendOrderCli);
  const started = (phase) => lines.find((line) => line.phase === phase && line.started)?.started;
  const ended = (phase) => lines.find((line) => line.phase === phase && 'result' in line);
  const pids = () => lines.filter((line) => line.started).flatMap(({ started }) => Object.values(started));
  try {
    // 1. fg continues only ai-system-flow, then the agent alone: it ends
    // with its descendant still stopped.
    await until(() => started(1), 'first agent started');
    const first = started(1);
    cli.kill('SIGTSTP');
    await until(() => [cli.pid, first.agent, first.worker].every((pid) => stateOf(pid) === 'T'), 'first run suspended');
    cli.kill('SIGCONT');
    await until(() => stateOf(cli.pid) !== 'T', 'ai-system-flow continued');
    process.kill(first.agent, 'SIGCONT');
    await until(() => ended(1), 'first run ended');
    assert.deepEqual(ended(1), { phase: 1, result: 0, sent: ['SIGSTOP', 'SIGCONT'] }, 'the run continued its own group');
    await until(() => !['T', ''].includes(stateOf(first.worker)), 'its descendant runs again');

    // 2. The first suspension's SIGCONT was never handled; Ctrl+Z still works,
    // and the limit after fg is what was left of it.
    await until(() => started(2), 'second agent started');
    await delay(1500);
    cli.kill('SIGTSTP');
    await until(() => [cli.pid, started(2).agent].every((pid) => stateOf(pid) === 'T'), 'second run suspended');
    await delay(3500);
    assert.equal(ended(2), undefined, 'no timeout while suspended');
    const resumed = performance.now();
    cli.kill('SIGCONT');
    await until(() => ended(2), 'second run timed out');
    const left = performance.now() - resumed;
    assert.match(ended(2).result, /did not finish/);
    assert.ok(left > 400 && left < 2500, `timed out ${Math.round(left)} ms after fg, with about 1.5 s of the 3 s left`);

    // 3. The agent's group is gone: nothing is continued later.
    await until(() => started(3), 'third agent started');
    const third = started(3);
    await until(() => stateOf(third.agent) === '', 'third agent exited');
    cli.kill('SIGTSTP');
    await until(() => stateOf(cli.pid) === 'T', 'third run suspended');
    cli.kill('SIGCONT');
    await until(() => stateOf(cli.pid) !== 'T', 'ai-system-flow continued');
    process.kill(third.worker, 'SIGKILL');
    await until(() => ended(3), 'third run ended');
    assert.deepEqual(ended(3), { phase: 3, result: 0, sent: ['SIGSTOP'] }, 'only the failed stop was sent');
    assert.equal(await exited, 0, 'the stand-in finished');
  } finally {
    killAll([cli.pid, ...pids()]);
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
