import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AgentError, inEmptyFolder, quoteWindowsArg, runAgentProcess, runAttachedProcess } from './process.js';
import { isExecutableFile, resolveOnPath } from './resolve.js';

export { AgentError, quoteWindowsArg };

const COMMAND = 'codex';
// Removed so Codex uses the user's ChatGPT login instead of API-key billing.
const STRIPPED_ENV = ['OPENAI_API_KEY', 'CODEX_API_KEY', 'OPENAI_BASE_URL'];
// Anything else (shell commands, file edits, web search, MCP calls) aborts the run.
const ALLOWED_ITEM_TYPES = new Set(['agent_message', 'reasoning', 'todo_list']);
// Every message that needs a sign-in names both ways to start it.
export const CODEX_SIGN_IN = 'Sign in with "ai-system-flow agent login" or "codex login" (add "--device-auth" to either on a remote or headless machine).';
// A plain codex.cmd can only run through cmd.exe, which would then be the attached process.
const SHIM_SIGN_IN = 'The codex found on PATH is a codex.cmd wrapper, which "ai-system-flow agent login" does not start through a shell. Sign in with "codex login" (add "--device-auth" on a remote or headless machine).';
const NOT_INSTALLED = `Codex CLI was not found. Install it with "npm install -g @openai/codex". ${CODEX_SIGN_IN}`;

/** The environment Codex runs with. Names match in any case, as Windows reads them. */
export function codexEnv(base = process.env) {
  const env = { ...base };
  for (const key of Object.keys(env)) {
    if (STRIPPED_ENV.includes(key.toUpperCase())) delete env[key];
  }
  return env;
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
 * How to start Codex, found once on PATH outside projectRoot (resolveOnPath).
 * On Windows, npm installs it as a codex.cmd shim, which spawn() cannot run
 * without a shell, so the shim's JavaScript entry is run with this Node instead.
 * A native codex.exe is used directly. A shell is the last resort for other
 * shims. Returns null when Codex is not on PATH.
 */
export function resolveCodexCommand({ platform = process.platform, env = process.env, exists, nodePath = process.execPath, projectRoot, realpath } = {}) {
  if (platform !== 'win32') {
    const check = exists ?? isExecutableFile;
    return resolveOnPath({ platform, env, projectRoot, realpath, candidate(dir, p) {
      const file = p.join(dir, COMMAND);
      return check(file) ? { resolved: { command: file, prefixArgs: [], shell: false }, files: [file] } : null;
    } });
  }
  const check = exists ?? existsSync;
  return resolveOnPath({ platform, env, projectRoot, realpath, candidate(dir, p) {
    const exe = p.join(dir, 'codex.exe');
    if (check(exe)) return { resolved: { command: exe, prefixArgs: [], shell: false }, files: [exe] };
    const shim = p.join(dir, 'codex.cmd');
    if (!check(shim)) return null;
    const entry = p.join(dir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
    if (check(entry)) return { resolved: { command: nodePath, prefixArgs: [entry], shell: false }, files: [shim, entry] };
    return { resolved: { command: shim, prefixArgs: [], shell: true }, files: [shim] };
  } });
}

/** command is a resolveCodexCommand result; without one, Codex is looked up on PATH. */
export async function getCodexLoginStatus({ command } = {}) {
  // Like every launch, in an empty folder rather than the project.
  const { code, stdout, stderr } = await inEmptyFolder((cwd) => runCodex(['login', 'status'], { command, cwd }));
  if (code !== 0) return { loggedIn: false, method: null };
  return { loggedIn: true, method: /Logged in using ChatGPT/i.test(`${stdout}\n${stderr}`) ? 'chatgpt' : 'other' };
}

export async function requireChatGptLogin({ command } = {}) {
  const status = await getCodexLoginStatus({ command });
  if (!status.loggedIn) throw new AgentError(`Codex is not logged in. ${CODEX_SIGN_IN}`);
  if (status.method !== 'chatgpt') {
    throw new AgentError(`Codex is logged in with an API key or another method. ai-system-flow uses your ChatGPT login. ${CODEX_SIGN_IN}`);
  }
}

/** Runs Codex's own sign-in in an empty folder, attached to the terminal. */
export async function loginCodex({ deviceAuth = false, command } = {}) {
  const code = await inEmptyFolder((cwd) => runCodex(deviceAuth ? ['login', '--device-auth'] : ['login'], { command, cwd, attached: true }));
  if (code !== 0) throw new AgentError(`Codex sign-in did not complete. ${CODEX_SIGN_IN}`);
}

export function createCodexRunner({ timeoutMs = 15 * 60_000, command } = {}) {
  return async function runAgent({ prompt, schema, onStop, stopped }) {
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
        command,
        cwd: workDir,
        input: prompt,
        timeoutMs,
        onStop,
        stopped,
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
    } catch (error) {
      // Reported before the temp folder is removed, so no other batch starts meanwhile.
      onStop?.(error);
      throw error;
    } finally {
      // A leftover temp folder must not replace the error that ended the run.
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
    }
  };
}

function describeFailure(lastError, stderr) {
  const detail = `${lastError ?? ''}\n${stderr}`;
  if (/usage limit|rate limit|\b429\b/i.test(detail)) return 'Codex usage limit reached. Try again later or check your ChatGPT plan.';
  if (/\b401\b|unauthorized|not logged in/i.test(detail)) return `Codex authentication failed. ${CODEX_SIGN_IN}`;
  const message = (lastError ?? stderr.trim().split('\n').slice(-3).join(' ')).slice(0, 500);
  return `Codex exited with an error${message ? `: ${message}` : '.'}`;
}

function runCodex(args, { command, attached = false, ...options } = {}) {
  const env = codexEnv();
  const resolved = command === undefined ? resolveCodexCommand({ env }) : command;
  return (attached ? runAttachedProcess : runAgentProcess)({ resolved, args, env, label: 'Codex', notInstalled: NOT_INSTALLED, shellRefused: SHIM_SIGN_IN, ...options });
}
