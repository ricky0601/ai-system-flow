import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { refusedMessage, windowsSystemProgram } from './resolve.js';

export class AgentError extends Error {
  constructor(message) {
    super(message);
    this.name = 'AgentError';
  }
}

export class AgentInterruptedError extends AgentError {
  constructor(signal) {
    super(`Agent run interrupted (${signal}).`);
    this.exitCode = { SIGINT: 130, SIGHUP: 129, SIGQUIT: 131 }[signal] ?? 143;
  }
}

// Signals that stop a POSIX run, whose process group no longer receives them
// from the terminal. SIGHUP comes from a closed terminal or SSH session.
const STOP_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT'];
// Signals an attached sign-in outlasts. Node on Windows receives only SIGINT
// (Ctrl+C) and SIGHUP (console closed) of these.
const ATTACHED_SIGNALS = process.platform === 'win32' ? ['SIGINT', 'SIGHUP'] : STOP_SIGNALS;
// How long a stopped run waits for the agent to exit before reporting anyway.
const STOP_WAIT_MS = 5000;

// POSIX runs whose process group must follow ai-system-flow when it is
// suspended (Ctrl+Z) and continued (fg, bg): the terminal's SIGTSTP and the
// shell's SIGCONT reach only ai-system-flow's own group. One handler serves
// every run: stopping ai-system-flow inside a per-run handler would leave the
// groups of the other runs going.
const suspendable = new Set();
// Set from a suspension until the SIGCONT that ends it is handled, so a
// second Ctrl+Z already queued then does not stop ai-system-flow again.
let suspended = false;
function onSuspend() {
  if (suspended) return;
  suspended = true;
  for (const run of suspendable) run.suspend();
  // SIGTSTP no longer stops this process once it is handled; SIGSTOP does.
  process.kill(process.pid, 'SIGSTOP');
}
function onContinue() {
  suspended = false;
  for (const run of suspendable) run.resume();
}
function followSuspend(run) {
  if (suspendable.size === 0) {
    process.on('SIGTSTP', onSuspend);
    process.on('SIGCONT', onContinue);
  }
  suspendable.add(run);
}
function unfollowSuspend(run) {
  if (!suspendable.delete(run) || suspendable.size > 0) return;
  process.off('SIGTSTP', onSuspend);
  process.off('SIGCONT', onContinue);
  suspended = false;
}

/** Quotes one argument for a cmd.exe command line that ends in a program using the usual Windows argv rules. */
export function quoteWindowsArg(arg) {
  if (/^[A-Za-z0-9_\-.:\\/=,@+]+$/.test(arg)) return arg;
  return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
}

// Windows only: killing a wrapper process would leave the native agent process
// running, so the whole tree is ended.
function stopTree(child) {
  spawn(windowsSystemProgram('taskkill.exe'), ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on('error', () => {});
}

/**
 * Runs fn(workDir) with a new empty folder that is removed afterwards, so an
 * agent never starts in the analyzed project.
 */
export async function inEmptyFolder(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ai-system-flow-'));
  try {
    const workDir = path.join(dir, 'empty');
    await mkdir(workDir);
    return await fn(workDir);
  } finally {
    // A leftover temp folder must not replace the result or error of the run.
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
  }
}

/**
 * Why an agent cannot be started: not installed, or found only inside the
 * analyzed project (see resolveOnPath).
 */
function refuse(resolved, { label, notInstalled }) {
  if (!resolved) return new AgentError(notInstalled);
  const refused = refusedMessage(label, resolved);
  if (refused) return new AgentError(refused);
  return null;
}

/** env with PATH, in every spelling, replaced by the entries the resolver checked. */
export function agentEnv(env, resolved) {
  if (!resolved.env) return env;
  const result = { ...env };
  for (const key of Object.keys(result)) {
    if (key.toUpperCase() === 'PATH' && (process.platform === 'win32' || key === 'PATH')) delete result[key];
  }
  return { ...result, ...resolved.env };
}

/**
 * Runs an agent's own interactive sign-in attached to the terminal and resolves
 * with its exit code. Ctrl+C, Ctrl+\, and a closed terminal reach the agent from
 * the terminal itself, so they are not passed on; ai-system-flow only outlives
 * them, so that its caller can remove the working folder once the agent has
 * exited, and then reports the interruption. A SIGTERM reaches ai-system-flow
 * alone and is passed on. It never runs through a shell: the agent itself must
 * be the attached process, so a resolution that needs one is refused with
 * shellRefused.
 */
export function runAttachedProcess({ resolved, args, env, label, notInstalled, shellRefused, cwd }) {
  const refusal = refuse(resolved, { label, notInstalled });
  if (refusal) return Promise.reject(refusal);
  if (resolved.shell !== false) return Promise.reject(new AgentError(shellRefused));
  return new Promise((resolve, reject) => {
    const child = spawn(resolved.command, [...resolved.prefixArgs, ...args], { cwd, env: agentEnv(env, resolved), stdio: 'inherit', windowsHide: true });
    let interrupted = null;
    const onSignal = (signal) => {
      interrupted ??= signal;
      if (signal === 'SIGTERM') child.kill(signal);
    };
    const release = () => {
      for (const signal of ATTACHED_SIGNALS) process.off(signal, onSignal);
    };
    for (const signal of ATTACHED_SIGNALS) process.on(signal, onSignal);
    child.on('error', (error) => {
      // Once the agent runs, an error can only come from passing a signal on;
      // its exit still decides, so its folder is not removed under it.
      if (child.pid !== undefined) return;
      release();
      reject(error.code === 'ENOENT' ? new AgentError(notInstalled) : error);
    });
    child.on('close', (code) => {
      release();
      if (interrupted) reject(new AgentInterruptedError(interrupted));
      else resolve(code);
    });
  });
}

/**
 * Runs an agent CLI. resolved is a resolveOnPath result: { command, prefixArgs,
 * shell, env }, a refusal, or null when the
 * CLI is not installed. With onLine, stdout is delivered line by line; an error
 * thrown from onLine stops the process tree and rejects. onStop(error) is called
 * as soon as a run fails, before waiting for the process tree to end. When
 * stopped() returns an error, the agent is not started and that error rejects.
 */
export function runAgentProcess({ resolved, args, env, label, notInstalled, cwd, input, timeoutMs = 0, onLine, onStop, stopped }) {
  // Another run may have failed while this one was being prepared.
  const stopError = stopped?.();
  if (stopError) return Promise.reject(stopError);
  const refusal = refuse(resolved, { label, notInstalled });
  if (refusal) return Promise.reject(refusal);
  const fullArgs = [...resolved.prefixArgs, ...args];
  // A POSIX run gets its own process group so aborting it can stop its
  // descendants too.
  const grouped = process.platform !== 'win32';
  const options = { cwd, env: agentEnv(env, resolved), stdio: 'pipe', windowsHide: true, detached: grouped };

  return new Promise((resolve, reject) => {
    const child = resolved.shell
      ? spawn([resolved.command, ...fullArgs].map(quoteWindowsArg).join(' '), { ...options, shell: true })
      : spawn(resolved.command, fullArgs, options);
    let stdout = '';
    let stderr = '';
    let pending = '';
    let settled = false;
    let closed = false;
    let timer = null;
    let deadline = 0;
    let remaining = null; // time left while suspended
    let groupStopped = false;
    let listening = false;

    const onTimeout = () => finish(new AgentError(`${label} did not finish within ${Math.round(timeoutMs / 60_000)} minutes.`));
    const signalGroup = (signal) => {
      try {
        process.kill(-child.pid, signal);
        return true;
      } catch {
        // The group has already exited; its close event ends the run.
        return false;
      }
    };
    // Time spent suspended does not count against the time limit.
    const run = {
      suspend() {
        if (timer && remaining === null) {
          clearTimeout(timer);
          remaining = Math.max(0, deadline - performance.now());
        }
        // A group that could not be stopped is not continued later: its
        // number may belong to another group by then.
        groupStopped = signalGroup('SIGSTOP');
      },
      resume() {
        if (groupStopped) signalGroup('SIGCONT');
        groupStopped = false;
        if (remaining === null) return;
        deadline = performance.now() + remaining;
        timer = setTimeout(onTimeout, remaining);
        remaining = null;
      },
    };
    const onSignal = (signal) => finish(new AgentInterruptedError(signal));
    const release = () => {
      if (!listening) return;
      listening = false;
      for (const signal of STOP_SIGNALS) process.off(signal, onSignal);
      unfollowSuspend(run);
    };

    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // A further signal now ends ai-system-flow itself.
      release();
      if (!error) {
        // After fg, a run can end before the SIGCONT handler runs (its close
        // event comes first): descendants left in its group must not stay
        // stopped. A failed run's group is killed below, stopped or not.
        if (groupStopped) signalGroup('SIGCONT');
        groupStopped = false;
        return resolve(value);
      }
      // The process group is stopped below even if the notification fails;
      // the run's own error is the one reported.
      try {
        onStop?.(error);
      } catch {
        // ignored
      }
      if (grouped && child.pid !== undefined) {
        // A descendant can retain the group even after the agent exits. Stop
        // the entire group, including processes that ignore SIGTERM.
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch (cause) {
          if (cause.code !== 'ESRCH') return reject(new AgentError(`${error.message} Could not stop the agent process group (${cause.code}).`));
        }
        if (closed) return reject(error);
        // Wait for exit and the shared pipes to close before cleaning up. A
        // descendant that left the group can hold the pipes open, so the wait
        // is bounded.
        const giveUp = setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          reject(error);
        }, STOP_WAIT_MS);
        child.once('close', () => {
          clearTimeout(giveUp);
          reject(error);
        });
        return;
      }
      if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return reject(error);
      stopTree(child);
      // Report only once the process has ended: on Windows a running agent keeps
      // its working folder locked, so cleaning up earlier would fail.
      const giveUp = setTimeout(() => reject(error), STOP_WAIT_MS);
      child.once('exit', () => {
        clearTimeout(giveUp);
        reject(error);
      });
    };
    const emitLine = (line) => {
      // Once the run has failed, nothing more of its output is checked.
      if (settled || !onLine || !line.trim()) return;
      try {
        onLine(line);
      } catch (error) {
        // Any thrown value fails the run, even a falsy one.
        finish(error || new AgentError(`${label} output was rejected.`));
      }
    };

    if (grouped) {
      // Terminal signals no longer reach a separate group automatically.
      listening = true;
      for (const signal of STOP_SIGNALS) process.on(signal, onSignal);
      if (child.pid !== undefined) followSuspend(run);
    }
    child.on('error', (error) => finish(error.code === 'ENOENT' ? new AgentError(notInstalled) : error));
    if (timeoutMs) {
      deadline = performance.now() + timeoutMs;
      timer = setTimeout(onTimeout, timeoutMs);
    }
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      if (!onLine) {
        stdout = (stdout + chunk).slice(-65_536);
        return;
      }
      pending += chunk;
      let newline;
      while ((newline = pending.indexOf('\n')) >= 0) {
        const line = pending.slice(0, newline);
        pending = pending.slice(newline + 1);
        emitLine(line);
      }
    });
    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-16_384);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input ?? '');
    child.on('close', (code) => {
      closed = true;
      release();
      emitLine(pending);
      finish(null, { code, stdout, stderr });
    });
  });
}
