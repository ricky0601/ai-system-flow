import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const COMMAND = 'codex';
// Removed so Codex uses the user's ChatGPT login instead of API-key billing.
const STRIPPED_ENV = ['OPENAI_API_KEY', 'CODEX_API_KEY', 'OPENAI_BASE_URL'];
// Anything else (shell commands, file edits, web search, MCP calls) aborts the run.
const ALLOWED_ITEM_TYPES = new Set(['agent_message', 'reasoning', 'todo_list']);
const NOT_INSTALLED = 'Codex CLI was not found. Install it with "npm install -g @openai/codex" and run "ai-system-flow agent login".';

export class AgentError extends Error {
  constructor(message) {
    super(message);
    this.name = 'AgentError';
  }
}

export function codexExecArgs({ workDir, schemaFile, outputFile }) {
  return [
    '-a', 'never',
    'exec',
    '--skip-git-repo-check',
    '--ephemeral',
    '--ignore-user-config',
    '--ignore-rules',
    '--sandbox', 'read-only',
    '--disable', 'shell_tool',
    '--disable', 'unified_exec',
    '--disable', 'shell_snapshot',
    '--disable', 'multi_agent',
    '--disable', 'plugins',
    '-c', 'web_search="disabled"',
    '-C', workDir,
    '--output-schema', schemaFile,
    '--output-last-message', outputFile,
    '--json',
    '-',
  ];
}

/** Throws if a Codex JSONL event shows the model doing anything besides answering. */
export function inspectCodexEvent(event) {
  if (typeof event?.type !== 'string') return null;
  if (event.type.startsWith('item.')) {
    const itemType = event.item?.type;
    if (itemType === 'error') return event.item?.message ?? 'unknown error';
    if (!ALLOWED_ITEM_TYPES.has(itemType)) {
      throw new AgentError(`Codex attempted a disallowed action (${itemType}). The analysis was stopped.`);
    }
  }
  if (event.type === 'turn.failed') return event.error?.message ?? 'turn failed';
  if (event.type === 'error') return event.message ?? 'unknown error';
  return null;
}

/** Token usage reported by Codex at the end of a turn, or null. */
export function usageFromEvent(event) {
  if (event?.type !== 'turn.completed' || !event.usage) return null;
  const u = event.usage;
  return {
    inputTokens: Number(u.input_tokens) || 0,
    cachedInputTokens: Number(u.cached_input_tokens) || 0,
    outputTokens: Number(u.output_tokens) || 0,
    reasoningOutputTokens: Number(u.reasoning_output_tokens) || 0,
  };
}

/**
 * How to start Codex. On Windows, npm installs it as a codex.cmd shim, which
 * spawn() cannot run without a shell, so the shim's JavaScript entry is run with
 * this Node instead. A native codex.exe is used directly. A shell is the last
 * resort for other shims. Returns null when Codex is not on PATH.
 */
export function resolveCodexCommand({ platform = process.platform, env = process.env, exists = existsSync, nodePath = process.execPath } = {}) {
  if (platform !== 'win32') return { command: COMMAND, prefixArgs: [], shell: false };
  const pathKey = Object.keys(env).find((key) => key.toUpperCase() === 'PATH');
  const dirs = String((pathKey && env[pathKey]) ?? '').split(';').map((dir) => dir.trim().replace(/^"(.*)"$/, '$1')).filter(Boolean);
  for (const dir of dirs) {
    const exe = path.win32.join(dir, 'codex.exe');
    if (exists(exe)) return { command: exe, prefixArgs: [], shell: false };
    const shim = path.win32.join(dir, 'codex.cmd');
    if (exists(shim)) {
      const entry = path.win32.join(dir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
      if (exists(entry)) return { command: nodePath, prefixArgs: [entry], shell: false };
      return { command: shim, prefixArgs: [], shell: true };
    }
  }
  return null;
}

/** Quotes one argument for a cmd.exe command line that ends in a program using the usual Windows argv rules. */
export function quoteWindowsArg(arg) {
  if (/^[A-Za-z0-9_\-.:\\/=,@+]+$/.test(arg)) return arg;
  return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
}

export async function getCodexLoginStatus() {
  const { code, stdout, stderr } = await runCodex(['login', 'status']);
  if (code !== 0) return { loggedIn: false, method: null };
  return { loggedIn: true, method: /Logged in using ChatGPT/i.test(`${stdout}\n${stderr}`) ? 'chatgpt' : 'other' };
}

export async function requireChatGptLogin() {
  const status = await getCodexLoginStatus();
  if (!status.loggedIn) throw new AgentError('Codex is not logged in. Run "ai-system-flow agent login" first.');
  if (status.method !== 'chatgpt') {
    throw new AgentError('Codex is logged in with an API key or another method. ai-system-flow uses your ChatGPT login; run "ai-system-flow agent login" to sign in with ChatGPT.');
  }
}

export async function loginCodex({ deviceAuth = false } = {}) {
  const { code } = await runCodex(deviceAuth ? ['login', '--device-auth'] : ['login'], { inherit: true });
  if (code !== 0) throw new AgentError('Codex login did not complete.');
}

export function createCodexRunner({ timeoutMs = 15 * 60_000 } = {}) {
  return async function runAgent({ prompt, schema }) {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ai-system-flow-'));
    try {
      // Codex runs in an empty folder: the prompt is its only view of the project.
      const workDir = path.join(dir, 'empty');
      const schemaFile = path.join(dir, 'schema.json');
      const outputFile = path.join(dir, 'result.json');
      await mkdir(workDir);
      await writeFile(schemaFile, JSON.stringify(schema));

      let lastError = null;
      let usage = null;
      const { code, stderr } = await runCodex(codexExecArgs({ workDir, schemaFile, outputFile }), {
        cwd: workDir,
        input: prompt,
        timeoutMs,
        onLine(line) {
          let event;
          try {
            event = JSON.parse(line);
          } catch {
            return;
          }
          lastError = inspectCodexEvent(event) ?? lastError;
          usage = usageFromEvent(event) ?? usage;
        },
      });
      if (code !== 0) throw new AgentError(describeFailure(lastError, stderr));

      let raw;
      try {
        raw = await readFile(outputFile, 'utf8');
      } catch {
        throw new AgentError('Codex finished without a final response.');
      }
      try {
        return { output: JSON.parse(raw), usage };
      } catch {
        throw new AgentError('Codex returned a response that is not valid JSON.');
      }
    } finally {
      // A leftover temp folder must not replace the error that ended the run.
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
    }
  };
}

function describeFailure(lastError, stderr) {
  const detail = `${lastError ?? ''}\n${stderr}`;
  if (/usage limit|rate limit|\b429\b/i.test(detail)) return 'Codex usage limit reached. Try again later or check your ChatGPT plan.';
  if (/\b401\b|unauthorized|not logged in/i.test(detail)) return 'Codex authentication failed. Run "ai-system-flow agent login".';
  const message = (lastError ?? stderr.trim().split('\n').slice(-3).join(' ')).slice(0, 500);
  return `Codex exited with an error${message ? `: ${message}` : '.'}`;
}

// On Windows, killing the wrapper process would leave the native Codex
// process running, so the whole tree is ended.
function stopTree(child) {
  if (process.platform === 'win32' && child.pid) {
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on('error', () => {});
  } else {
    child.kill('SIGTERM');
  }
}

function runCodex(args, { cwd, input, inherit = false, timeoutMs = 0, onLine } = {}) {
  const env = { ...process.env };
  for (const key of STRIPPED_ENV) delete env[key];

  const resolved = resolveCodexCommand({ env });
  if (!resolved) return Promise.reject(new AgentError(NOT_INSTALLED));
  const fullArgs = [...resolved.prefixArgs, ...args];
  const options = { cwd, env, stdio: inherit ? 'inherit' : 'pipe', windowsHide: true };

  return new Promise((resolve, reject) => {
    const child = resolved.shell
      ? spawn([resolved.command, ...fullArgs].map(quoteWindowsArg).join(' '), { ...options, shell: true })
      : spawn(resolved.command, fullArgs, options);
    let stdout = '';
    let stderr = '';
    let pending = '';
    let settled = false;
    let timer = null;

    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!error) return resolve(value);
      if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return reject(error);
      stopTree(child);
      // Report only once the process has ended: on Windows a running Codex keeps
      // its working folder locked, so cleaning up earlier would fail.
      const giveUp = setTimeout(() => reject(error), 5000);
      child.once('exit', () => {
        clearTimeout(giveUp);
        reject(error);
      });
    };
    const emitLine = (line) => {
      if (!onLine || !line.trim()) return;
      try {
        onLine(line);
      } catch (error) {
        finish(error);
      }
    };

    child.on('error', (error) => finish(error.code === 'ENOENT' ? new AgentError(NOT_INSTALLED) : error));
    if (timeoutMs) {
      timer = setTimeout(() => finish(new AgentError(`Codex did not finish within ${Math.round(timeoutMs / 60_000)} minutes.`)), timeoutMs);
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
      emitLine(pending);
      finish(null, { code, stdout, stderr });
    });
  });
}
