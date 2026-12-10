import { spawn } from 'node:child_process';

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

// Signals that stop a run. SIGHUP comes from a closed terminal or SSH session.
// SIGQUIT (Ctrl+\) no longer reaches a separate POSIX process group either.
const STOP_SIGNALS = process.platform === 'win32' ? ['SIGINT', 'SIGTERM', 'SIGHUP'] : ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT'];
// How long a stopped run waits for the agent to exit before reporting anyway.
const STOP_WAIT_MS = 5000;

/** Quotes one argument for a cmd.exe command line that ends in a program using the usual Windows argv rules. */
export function quoteWindowsArg(arg) {
  if (/^[A-Za-z0-9_\-.:\\/=,@+]+$/.test(arg)) return arg;
  return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
}

// On Windows, killing a wrapper process would leave the native agent process
// running, so the whole tree is ended.
function stopTree(child) {
  if (process.platform === 'win32' && child.pid) {
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on('error', () => {});
  } else {
    child.kill('SIGTERM');
  }
}

/**
 * Runs an agent CLI. resolved is { command, prefixArgs, shell } or null when the
 * CLI is not installed. With onLine, stdout is delivered line by line; an error
 * thrown from onLine stops the process tree and rejects. onStop(error) is called
 * as soon as a run fails, before waiting for the process tree to end. When
 * stopped() returns an error, the agent is not started and that error rejects.
 */
export function runAgentProcess({ resolved, args, env, label, notInstalled, cwd, input, inherit = false, timeoutMs = 0, onLine, onStop, stopped }) {
  // Another run may have failed while this one was being prepared.
  const stopError = stopped?.();
  if (stopError) return Promise.reject(stopError);
  if (!resolved) return Promise.reject(new AgentError(notInstalled));
  const fullArgs = [...resolved.prefixArgs, ...args];
  // Leave interactive sign-in attached to the terminal. A piped POSIX run
  // gets its own process group so aborting it can stop its descendants too.
  const grouped = process.platform !== 'win32' && !inherit;
  const options = { cwd, env, stdio: inherit ? 'inherit' : 'pipe', windowsHide: true, detached: grouped };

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
    let listening = false;
    let interrupted = null;
    let forceTimer = null;

    const forceStop = () => (process.platform === 'win32' ? stopTree(child) : child.kill('SIGKILL'));
    const onSignal = (signal) => {
      if (grouped) return finish(new AgentInterruptedError(signal));
      // An attached agent. The signal may have reached only ai-system-flow, so
      // it is passed on, and the run reports the interruption once the agent
      // has exited. A second signal, or an agent that keeps running, is forced.
      if (interrupted) return forceStop();
      interrupted = signal;
      // On Windows, kill() ends only the direct child, often a wrapper, and its
      // exit would cancel the forced stop of the rest of the tree.
      if (process.platform === 'win32') return stopTree(child);
      forceTimer = setTimeout(forceStop, STOP_WAIT_MS);
      child.kill(signal);
    };
    const release = () => {
      if (!listening) return;
      listening = false;
      for (const signal of STOP_SIGNALS) process.off(signal, onSignal);
    };

    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // A further signal now ends ai-system-flow itself.
      release();
      if (!error) return resolve(value);
      onStop?.(error);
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
        finish(error);
      }
    };

    if (grouped || inherit) {
      // Terminal signals no longer reach a separate group automatically, and an
      // interactive agent must exit before its working folder is removed.
      listening = true;
      for (const signal of STOP_SIGNALS) process.on(signal, onSignal);
    }
    child.on('error', (error) => finish(error.code === 'ENOENT' ? new AgentError(notInstalled) : error));
    if (timeoutMs) {
      timer = setTimeout(() => finish(new AgentError(`${label} did not finish within ${Math.round(timeoutMs / 60_000)} minutes.`)), timeoutMs);
    }
    if (!inherit) {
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
    }
    child.on('close', (code) => {
      closed = true;
      release();
      clearTimeout(forceTimer);
      if (interrupted) return finish(new AgentInterruptedError(interrupted));
      emitLine(pending);
      finish(null, { code, stdout, stderr });
    });
  });
}
