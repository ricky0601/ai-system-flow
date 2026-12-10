import { statSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { schemaProblem } from '../validate.js';
import { AgentError, AgentInterruptedError, quoteWindowsArg, runAgentProcess } from './process.js';

const COMMAND = 'agy';
const LABEL = 'Antigravity CLI';
// Removed so agy uses the signed-in Google account instead of a Gemini API key,
// Application Default Credentials, Google Cloud settings, or a model gateway.
const STRIPPED_ENV = ['GEMINI_API_KEY', 'AGY_ADC_AUTH'];
const STRIPPED_PREFIXES = ['GOOGLE_', 'AGY_LLM_GATEWAY_'];
// A self-update must not swap the binary that was checked for another one.
const ADDED_ENV = { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' };
/**
 * Session-only settings (--settings is never saved). agy has no switch that
 * removes its tools, so every file, command, MCP, and URL action is denied, and
 * strict approval asks before other permission-checked actions, which a
 * print-mode run cannot grant. Some tools are not covered by any setting:
 * search_web, subagents (invoke_subagent, manage_subagents), and schedule ran
 * without approval under these settings with agy 1.5.27. Only the event check
 * below stops them, once their step starts. modelProvider "" ignores an API-key
 * setup in the user's settings, and useG1Credits false keeps paid AI credits
 * from being spent after the quota.
 */
export const SESSION_SETTINGS = Object.freeze({
  modelProvider: '',
  agentMode: '',
  toolPermission: 'strict',
  allowNonWorkspaceAccess: false,
  useG1Credits: false,
  enableTerminalSandbox: true,
  disableSlashCommands: true,
  permissions: {
    deny: ['read_file(*)', 'write_file(*)', 'command(*)', 'mcp(*)', 'read_url(*)', 'execute_url(*)', 'download_url(*)'],
  },
});
const EVENTS = new Set(['init', 'step_update', 'result']);
// Steps of a run that only answers. Tools, subagents, and anything else stop it:
// the prompt asks for no tools, so a tool step means the run went off course.
const STEP_TYPES = new Set(['user_input', 'agent_response', 'checkpoint', 'finish']);
// Sign-in ignores a saved Gemini API-key provider.
const SIGN_IN_SETTINGS = JSON.stringify({ modelProvider: '' });

/**
 * How to sign in with agy itself, in the form the platform's shells accept.
 * The user runs it, so the empty folder and the environment that every launch
 * by ai-system-flow gets are spelled out: a project folder could load its own
 * agy configuration or, in Command Prompt, its own agy.exe, and inherited
 * variables could start agy with Cloud credentials.
 * PowerShell 7.3+ no longer passes --% text verbatim (PowerShell#18664), so
 * Legacy argument passing is set for that one command; 5.1 ignores the
 * variable and passes arguments that way anyway.
 */
export function antigravitySignIn(platform = process.platform) {
  const unset = [...STRIPPED_ENV, ...STRIPPED_PREFIXES.map((prefix) => `${prefix}*`)].join(', ');
  const intro = `From an empty folder outside the project, in a shell where none of ${unset} is set, run:`;
  const outro = 'Sign in with a personal Google account, not a Google Cloud project, then type /exit.';
  const commands = platform === 'win32'
    ? [
      '  Command Prompt:',
      `    agy --settings ${quoteWindowsArg(SIGN_IN_SETTINGS)}`,
      '  PowerShell:',
      `    & { $PSNativeCommandArgumentPassing = 'Legacy'; agy --settings '${SIGN_IN_SETTINGS.replaceAll('"', '\\"')}' }`,
    ]
    : [`  agy --settings '${SIGN_IN_SETTINGS}'`];
  return [intro, ...commands, outro].join('\n');
}

export const ANTIGRAVITY_SIGN_IN = antigravitySignIn();
const NOT_INSTALLED = `Antigravity CLI (agy) was not found. Install it from https://antigravity.google/docs/getting-started. ${ANTIGRAVITY_SIGN_IN}`;

export function antigravityArgs({ schema, model }) {
  return [
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--json-schema', JSON.stringify(schema),
    '--settings', JSON.stringify(SESSION_SETTINGS),
    '--disable-slash-commands',
    ...(model ? ['--model', model] : []),
  ];
}

/** The prompt as the one stream-json message agy reads from stdin. */
export function antigravityInput(prompt) {
  return `${JSON.stringify({ event: 'user', message: { content: prompt } })}\n`;
}

export function antigravityEnv(base = process.env) {
  const env = { ...base };
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase();
    if (STRIPPED_ENV.includes(upper) || STRIPPED_PREFIXES.some((prefix) => upper.startsWith(prefix))) delete env[key];
  }
  return { ...env, ...ADDED_ENV };
}

/**
 * Checks one stream-json event against what a locked, answer-only session
 * prints. Throws on anything else: an unknown event, a setup that is not the
 * locked one or not reported, a tool or subagent step, a result that is not an
 * object, or anything after the result.
 */
export function inspectAntigravityEvent(event, state, schema) {
  const type = event?.event;
  if (!EVENTS.has(type)) {
    throw new AgentError(`${LABEL} printed an event that cannot be checked (${typeof type === 'string' ? type : 'no type'}). The analysis was stopped.`);
  }
  if (state.resultSeen) {
    throw new AgentError(type === 'result'
      ? `${LABEL} reported more than one result. The analysis was stopped.`
      : `${LABEL} printed an event after its result. The analysis was stopped.`);
  }
  if (type === 'init') {
    if (state.initialized) throw new AgentError(`${LABEL} reported its session setup twice. The analysis was stopped.`);
    const init = event.init;
    if (init?.permission_mode !== 'strict') {
      throw new AgentError(`${LABEL} did not start with the locked permission settings (${init?.permission_mode ?? 'not reported'}). The analysis was stopped.`);
    }
    if (!isDeepStrictEqual(init.json_schema, schema)) {
      throw new AgentError(`${LABEL} did not report the expected response format. The analysis was stopped.`);
    }
    state.initialized = true;
    return;
  }
  if (type === 'step_update') {
    if (!state.initialized) throw new AgentError(`${LABEL} did not report its session setup. The analysis was stopped.`);
    const step = event.step_update;
    if (!STEP_TYPES.has(step?.step_type) || step.tool_name !== undefined || step.tool_info !== undefined || step.subagent_info !== undefined) {
      throw new AgentError(`${LABEL} attempted a disallowed action (${step?.tool_name || step?.step_type || 'unknown step'}). The analysis was stopped.`);
    }
    return;
  }
  // An error result can come before the setup, for example for an unknown model.
  state.resultSeen = true;
  const result = event.result;
  if (result === null || typeof result !== 'object' || Array.isArray(result)) {
    throw new AgentError(`${LABEL} reported a result that cannot be checked. The analysis was stopped.`);
  }
  state.result = result;
  if (!state.initialized && state.result.status === 'SUCCESS') {
    throw new AgentError(`${LABEL} did not report its session setup. The analysis was stopped.`);
  }
}

/**
 * Token usage from the final result, in the same shape as Codex reports it.
 * agy's input_tokens leaves out cache_read_tokens, so they are added back.
 */
export function usageFromAntigravityResult(result) {
  const u = result?.usage;
  if (!u) return null;
  // Counts that are not plain token numbers are left out instead of failing a checked answer.
  const count = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : 0);
  const cached = count(u.cache_read_tokens);
  return {
    inputTokens: count(u.input_tokens) + cached,
    cachedInputTokens: cached,
    outputTokens: count(u.output_tokens),
    reasoningOutputTokens: count(u.thinking_tokens),
  };
}

/**
 * How to start agy. Its installer puts a native agy.exe in
 * %LOCALAPPDATA%\agy\bin; only an agy.exe file in a fully qualified PATH
 * folder is run, never through a shell.
 */
export function resolveAntigravityCommand({ platform = process.platform, env = process.env, stat = statSync } = {}) {
  if (platform !== 'win32') return { command: COMMAND, prefixArgs: [], shell: false };
  const pathKey = Object.keys(env).find((key) => key.toUpperCase() === 'PATH');
  const dirs = String((pathKey && env[pathKey]) ?? '').split(';');
  for (const entry of dirs) {
    const dir = entry.trim().replace(/^"(.*)"$/, '$1');
    // Windows treats \tools as absolute, but it depends on the current drive.
    if (!path.win32.isAbsolute(dir) || path.win32.parse(dir).root.length <= 1) continue;
    const exe = path.win32.join(dir, 'agy.exe');
    try {
      if (stat(exe, { throwIfNoEntry: false })?.isFile()) return { command: exe, prefixArgs: [], shell: false };
    } catch {
      // An inaccessible PATH entry should not mask a later executable.
    }
  }
  return null;
}

// The standalone quota command does not send a model prompt. agy 1.5.27
// accepts the session settings before the subcommand, not after it.
const STATUS_ARGS = ['--settings', JSON.stringify({ modelProvider: '', useG1Credits: false }), 'usage', '--json'];
// The report is fetched from the backend; a locked keyring or a stalled request
// must not hang "agent status" or "start".
const STATUS_TIMEOUT_MS = 2 * 60_000;
// Versions the session settings and event checks were verified with.
const TESTED_VERSIONS = '1.5.27 or later 1.5.x';

/**
 * Runs fn(workDir) with a new empty folder that is removed afterwards. Every agy
 * launch uses one, so the analyzed project's .agents/, AGENTS.md, and GEMINI.md
 * are never in agy's workspace.
 */
async function inEmptyFolder(fn) {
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

/** method is 'google' when agy answers the quota report for a signed-in Google account. */
export async function getAntigravityLoginStatus({ command, timeoutMs = STATUS_TIMEOUT_MS } = {}) {
  const { code, stdout, stderr } = await inEmptyFolder((cwd) => runAgy(STATUS_ARGS, { command, cwd, timeoutMs }));
  let report;
  try {
    report = JSON.parse(stdout);
  } catch {
    // A signed-out CLI can report only on stderr, without JSON.
  }
  if (code === 0 && report?.status === 'SUCCESS' && report.command?.name === 'usage' && report.num_turns === 0) {
    return { loggedIn: true, method: 'google' };
  }
  if (code !== 0 && [stderr, report?.error].some((text) => typeof text === 'string' && /please sign in to view account usage/i.test(text))) {
    return { loggedIn: false, method: null };
  }
  throw new AgentError(`ai-system-flow could not verify ${LABEL} sign-in. Check "agy usage --json" with a Google account and try again.`);
}

/**
 * The installed version when it is outside the tested range, 'unknown' when it
 * cannot be read, or null. Other versions still run: the checks during a run
 * stop a session that no longer starts locked or that does more than answer.
 */
export function untestedAntigravityVersion(text) {
  const match = /^(\d+)\.(\d+)\.(\d+)\s*$/.exec(String(text).trim());
  if (!match) return 'unknown';
  const [major, minor, patch] = match.slice(1).map(Number);
  return major === 1 && minor === 5 && patch >= 27 ? null : match[0];
}

async function warnIfUntestedVersion({ command }) {
  let version;
  try {
    const { code, stdout } = await inEmptyFolder((cwd) => runAgy(['--version'], { command, cwd, timeoutMs: STATUS_TIMEOUT_MS }));
    version = untestedAntigravityVersion(code === 0 ? stdout : '');
  } catch (error) {
    // A cancelled check cancels the run; only a failed one becomes a warning.
    if (error instanceof AgentInterruptedError) throw error;
    version = 'unknown';
  }
  if (version) {
    process.stderr.write(`Warning: ${LABEL} version ${version} has not been tested with ai-system-flow (tested: ${TESTED_VERSIONS}). The run stops if agy does not start locked or does more than answer.\n`);
  }
}

/** Also warns, without stopping, when the installed agy is outside the tested versions. */
export async function requireAntigravityLogin({ command } = {}) {
  const status = await getAntigravityLoginStatus({ command });
  if (!status.loggedIn) throw new AgentError(`${LABEL} is not signed in with a Google account. ${ANTIGRAVITY_SIGN_IN}`);
  await warnIfUntestedVersion({ command });
}

/** command overrides the resolved CLI, for tests. model null or undefined uses the account's default. */
export function createAntigravityRunner({ timeoutMs = 15 * 60_000, command, model } = {}) {
  return async function runAgent({ prompt, schema, onStop, stopped }) {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ai-system-flow-'));
    try {
      // agy runs in an empty folder: the prompt is its only view of the project.
      const workDir = path.join(dir, 'empty');
      await mkdir(workDir);

      const state = {};
      const { code, stderr } = await runAgy(antigravityArgs({ schema, model }), {
        command,
        cwd: workDir,
        input: antigravityInput(prompt),
        timeoutMs,
        onStop,
        stopped,
        onLine(line) {
          let event;
          try {
            event = JSON.parse(line);
          } catch {
            // An event that cannot be read cannot be checked.
            throw new AgentError(`${LABEL} printed output that is not a stream-json event. The analysis was stopped.`);
          }
          inspectAntigravityEvent(event, state, schema);
        },
      });
      const result = state.result;
      if (code !== 0 || result?.status !== 'SUCCESS') throw new AgentError(describeFailure(result?.error, stderr));
      if (!state.initialized) throw new AgentError(`${LABEL} did not report its session setup. The analysis was stopped.`);
      const output = result.structured_output;
      if (output === undefined || output === null) throw new AgentError(`${LABEL} finished without a structured response.`);
      // agy is not known to enforce the schema, so the answer is checked here.
      const problem = schemaProblem(schema, output);
      if (problem) throw new AgentError(`${LABEL} returned a response that does not match the expected format (${problem}).`);
      return { output, usage: usageFromAntigravityResult(result) };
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

function describeFailure(reported, stderr) {
  // The error comes from agent output: anything but text is left to stderr.
  const error = typeof reported === 'string' ? reported : undefined;
  const detail = `${error ?? ''}\n${stderr}`;
  if (/quota|rate limit|limit reached|resource.?exhausted|\b429\b/i.test(detail)) return `${LABEL} usage limit reached. Try again later or check your Antigravity plan.`;
  if (/sign in|not signed|authenticat|\b401\b|unauthorized/i.test(detail)) return `${LABEL} authentication failed. ${ANTIGRAVITY_SIGN_IN}`;
  const message = String(error ?? stderr.trim().split('\n').slice(-3).join(' ')).slice(0, 500);
  return `${LABEL} exited with an error${message ? `: ${message}` : '.'}`;
}

function runAgy(args, { command, ...options } = {}) {
  const env = antigravityEnv();
  return runAgentProcess({ resolved: command ?? resolveAntigravityCommand({ env }), args, env, label: LABEL, notInstalled: NOT_INSTALLED, ...options });
}
