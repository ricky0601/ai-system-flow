import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AgentError, inEmptyFolder, runAgentProcess, runAttachedProcess } from './process.js';
import { isExecutableFile, resolveOnPath } from './resolve.js';

const COMMAND = 'claude';
const LABEL = 'Claude Code';
// Removed so Claude Code uses the user's Claude subscription login instead of
// API-key billing, a gateway, custom auth headers, or a cloud provider account.
// Every ANTHROPIC_* variable goes: none is needed for the stored login.
const STRIPPED_PREFIXES = ['ANTHROPIC_', 'CLAUDE_CODE_USE_'];
// A long-lived token outranks the stored /login and would make "auth status"
// report a different method than the one used for the run.
const STRIPPED_ENV = ['CLAUDE_CODE_OAUTH_TOKEN'];
// Set so no CLAUDE.md or auto-memory file of the user reaches the model.
const ADDED_ENV = { CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' };
// The only tool the model may see or call: it carries the --json-schema answer.
const OUTPUT_TOOL = 'StructuredOutput';
// Content the model may produce besides the structured-output tool call.
const ALLOWED_BLOCK_TYPES = new Set(['text', 'thinking', 'redacted_thinking', 'tool_result']);
// Event types a print-mode run emits; any other type could carry something the
// checks below do not see.
const MESSAGE_EVENTS = new Set(['assistant', 'user']);
const OTHER_EVENTS = new Set(['system', 'rate_limit_event', 'result']);
// System events that only report progress. Claude Code has many more (tasks,
// memory, plugins, hooks, local commands, ...); none should occur in this
// session, so any other subtype stops the run.
const SYSTEM_SUBTYPES = new Set(['init', 'status', 'api_retry', 'compact_boundary', 'informational', 'notification', 'thinking_tokens', 'turn_duration']);
const succeeded = (result) => result?.subtype === 'success' && result.is_error === false;
// Every message that needs a sign-in names both ways to start it.
export const CLAUDE_SIGN_IN = 'Sign in with your Claude account with "ai-system-flow agent login" or "claude auth login --claudeai".';
const NOT_INSTALLED = `Claude Code was not found. Install it from https://code.claude.com. ${CLAUDE_SIGN_IN}`;
const SHIM_ONLY = 'Claude Code was found only as a claude.cmd wrapper, which cannot be started safely with JSON arguments. Install Claude Code with the native installer from https://code.claude.com or with npm.';

/**
 * Print-mode arguments. --safe-mode turns off CLAUDE.md, skills, plugins, hooks,
 * MCP servers and custom agents while keeping the subscription login (--bare
 * would skip OAuth). The other flags repeat those guarantees so that one
 * changing in a future release does not open a tool.
 */
export function claudeArgs({ schema, model }) {
  return [
    '-p',
    '--model', model,
    '--safe-mode',
    '--setting-sources', '',
    '--settings', JSON.stringify({ disableAllHooks: true }),
    '--strict-mcp-config',
    '--tools', '',
    '--disable-slash-commands',
    '--no-session-persistence',
    '--json-schema', JSON.stringify(schema),
    '--output-format', 'stream-json',
    '--verbose',
  ];
}

export function claudeEnv(base = process.env) {
  const env = { ...base };
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase();
    if (STRIPPED_ENV.includes(upper) || STRIPPED_PREFIXES.some((prefix) => upper.startsWith(prefix))) delete env[key];
  }
  return { ...env, ...ADDED_ENV };
}

/**
 * Checks one stream-json event. Throws when the session could do more than
 * answer: a hook runs, a tool other than the structured output is available or
 * called, an MCP server, skill, command or non-built-in plugin is loaded, or an
 * API key is used, or an event cannot be checked. Returns an error message for
 * API error events, else null.
 */
export function inspectClaudeEvent(event, state = {}) {
  const type = event?.type;
  if (!MESSAGE_EVENTS.has(type) && !OTHER_EVENTS.has(type)) {
    throw new AgentError(`${LABEL} printed an event that cannot be checked (${typeof type === 'string' ? type : 'no type'}). The analysis was stopped.`);
  }
  if (type === 'result') {
    // One answer per run, and only after the setup was checked; an error result
    // still fails the run with its own message.
    if (state.result) throw new AgentError(`${LABEL} reported more than one result. The analysis was stopped.`);
    state.result = true;
    if (!state.initialized && succeeded(event)) throw new AgentError(`${LABEL} did not report its session setup. The analysis was stopped.`);
  }
  if (type === 'system') {
    const subtype = typeof event.subtype === 'string' ? event.subtype : '';
    if (subtype.includes('hook')) {
      throw new AgentError(`${LABEL} ran a hook (${event.hook_name ?? subtype}). The analysis was stopped.`);
    }
    if (!SYSTEM_SUBTYPES.has(subtype)) {
      throw new AgentError(`${LABEL} printed an event that cannot be checked (system ${subtype || 'without a subtype'}). The analysis was stopped.`);
    }
    if (subtype === 'init') {
      checkInit(event);
      state.initialized = true;
    }
    return null;
  }
  if (MESSAGE_EVENTS.has(type)) {
    if (!state.initialized) throw new AgentError(`${LABEL} did not report its session setup. The analysis was stopped.`);
    const content = event.message?.content;
    if (!Array.isArray(content)) throw new AgentError(`${LABEL} printed a message that cannot be checked. The analysis was stopped.`);
    for (const block of content) {
      const allowed = ALLOWED_BLOCK_TYPES.has(block?.type) || (block?.type === 'tool_use' && block.name === OUTPUT_TOOL);
      if (!allowed) {
        throw new AgentError(`${LABEL} attempted a disallowed action (${block?.name ?? block?.type}). The analysis was stopped.`);
      }
    }
    if (event.type === 'assistant' && (event.error || event.is_api_error_message)) {
      const text = event.message?.content?.find?.((block) => block?.type === 'text')?.text;
      return String(text ?? event.error);
    }
  }
  return null;
}

// Every field is required: a session that does not report its setup is not run.
function checkInit(event) {
  const disallowed = (what, list) => {
    if (!Array.isArray(list)) throw new AgentError(`${LABEL} did not report its ${what}. The analysis was stopped.`);
    if (list.length > 0) {
      throw new AgentError(`${LABEL} started with ${what} (${list.map((item) => item?.name ?? item).join(', ')}). The analysis was stopped.`);
    }
  };
  const others = (list, keep) => (Array.isArray(list) ? list.filter((item) => !keep(item)) : list);
  disallowed('tools', others(event.tools, (tool) => tool === OUTPUT_TOOL));
  disallowed('MCP servers', event.mcp_servers);
  disallowed('skills', event.skills);
  disallowed('commands', event.slash_commands);
  disallowed('plugins', others(event.plugins, (plugin) => String(plugin?.source ?? '').endsWith('@builtin')));
  if (event.apiKeySource !== 'none') {
    throw new AgentError(`${LABEL} is set up to use an API key (${event.apiKeySource}). ai-system-flow uses your Claude subscription; remove the key from your Claude Code settings.`);
  }
}

/** Token usage from the final result event, in the same shape as Codex reports it. */
export function usageFromClaudeResult(result) {
  const u = result?.usage;
  if (!u) return null;
  const cached = Number(u.cache_read_input_tokens) || 0;
  return {
    inputTokens: (Number(u.input_tokens) || 0) + (Number(u.cache_creation_input_tokens) || 0) + cached,
    cachedInputTokens: cached,
    outputTokens: Number(u.output_tokens) || 0,
    reasoningOutputTokens: Number(u.output_tokens_details?.thinking_tokens) || 0,
  };
}

/**
 * How to start Claude Code, found once on PATH outside projectRoot
 * (resolveOnPath). On Windows, npm installs a claude.cmd shim whose target is
 * the native claude.exe inside the package, which is run directly; the native
 * installer puts claude.exe on PATH. Other .cmd wrappers are refused
 * (shell: null): cmd.exe cannot be trusted with the JSON arguments. Such a
 * wrapper is reported only when no runnable binary comes later on PATH.
 */
export function resolveClaudeCommand({ platform = process.platform, env = process.env, exists, projectRoot, realpath } = {}) {
  if (platform !== 'win32') {
    const check = exists ?? isExecutableFile;
    return resolveOnPath({ platform, env, projectRoot, realpath, candidate(dir, p) {
      const file = p.join(dir, COMMAND);
      return check(file) ? { resolved: { command: file, prefixArgs: [], shell: false }, files: [file] } : null;
    } });
  }
  const check = exists ?? existsSync;
  return resolveOnPath({ platform, env, projectRoot, realpath, candidate(dir, p) {
    const exe = p.join(dir, 'claude.exe');
    if (check(exe)) return { resolved: { command: exe, prefixArgs: [], shell: false }, files: [exe] };
    const shim = p.join(dir, 'claude.cmd');
    if (!check(shim)) return null;
    const entry = p.join(dir, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');
    if (check(entry)) return { resolved: { command: entry, prefixArgs: [], shell: false }, files: [shim, entry] };
    return { resolved: { command: shim, prefixArgs: [], shell: null }, files: [shim], final: false };
  } });
}

/** method is 'subscription' for a Claude.ai login on Anthropic's own API, else 'other'. */
export async function getClaudeLoginStatus({ command } = {}) {
  // Like every launch, in an empty folder rather than the project.
  const { code, stdout } = await inEmptyFolder((cwd) => runClaude(['auth', 'status', '--json'], { command, cwd }));
  if (code !== 0) return { loggedIn: false, method: null };
  let status;
  try {
    status = JSON.parse(stdout);
  } catch {
    return { loggedIn: false, method: null };
  }
  if (status?.loggedIn !== true) return { loggedIn: false, method: null };
  const subscription = status.authMethod === 'claude.ai' && status.apiProvider === 'firstParty' && !status.apiKeySource;
  return { loggedIn: true, method: subscription ? 'subscription' : 'other' };
}

export async function requireClaudeSubscription({ command } = {}) {
  const status = await getClaudeLoginStatus({ command });
  if (!status.loggedIn) throw new AgentError(`${LABEL} is not logged in. ${CLAUDE_SIGN_IN}`);
  if (status.method !== 'subscription') {
    throw new AgentError(`${LABEL} is logged in with an API key or another method. ai-system-flow uses your Claude subscription. ${CLAUDE_SIGN_IN}`);
  }
}

/** Runs Claude Code's own sign-in in an empty folder, attached to the terminal. */
export async function loginClaude({ command } = {}) {
  const code = await inEmptyFolder((cwd) => runClaude(['auth', 'login', '--claudeai'], { command, cwd, attached: true }));
  if (code !== 0) throw new AgentError(`${LABEL} sign-in did not complete. ${CLAUDE_SIGN_IN}`);
}

/** command is a resolveClaudeCommand result; without one, Claude Code is looked up on PATH. */
export function createClaudeRunner({ timeoutMs = 15 * 60_000, command, model = 'sonnet' } = {}) {
  return async function runAgent({ prompt, schema, onStop, stopped }) {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ai-system-flow-'));
    try {
      // Claude Code runs in an empty folder: the prompt is its only view of the project.
      const workDir = path.join(dir, 'empty');
      await mkdir(workDir);

      const state = {};
      let lastError = null;
      let result = null;
      const { code, stderr } = await runClaude(claudeArgs({ schema, model }), {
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
            // An event that cannot be read cannot be checked.
            throw new AgentError(`${LABEL} printed output that is not a stream-json event. The analysis was stopped.`);
          }
          lastError = inspectClaudeEvent(event, state) ?? lastError;
          if (event?.type === 'result') result = event;
        },
      });
      if (code !== 0 || !succeeded(result)) {
        throw new AgentError(describeFailure(result?.result ?? result?.errors?.join(' ') ?? lastError, stderr, result?.subtype, model));
      }
      if (!state.initialized) throw new AgentError(`${LABEL} did not report its session setup. The analysis was stopped.`);
      if (result.structured_output === undefined || result.structured_output === null) {
        throw new AgentError(`${LABEL} finished without a structured response.`);
      }
      return { output: result.structured_output, usage: usageFromClaudeResult(result) };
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

function describeFailure(lastError, stderr, subtype, model) {
  const detail = `${lastError ?? ''}\n${stderr}`;
  if (/requires usage credits/i.test(detail)) {
    return `The model "${model}" needs usage credits on your Claude plan. Set "model" in ai-system-flow.config.json to a model your plan includes, such as "sonnet".`;
  }
  if (/usage limit|rate limit|limit reached|\b429\b/i.test(detail)) return `${LABEL} usage limit reached. Try again later or check your Claude plan.`;
  if (/\b401\b|unauthorized|not logged in|authentication_failed|\/login/i.test(detail)) return `${LABEL} authentication failed. ${CLAUDE_SIGN_IN}`;
  if (subtype === 'error_max_structured_output_retries') return `${LABEL} could not produce a response that matches the expected format.`;
  const message = String(lastError ?? stderr.trim().split('\n').slice(-3).join(' ')).slice(0, 500);
  return `${LABEL} exited with an error${message ? `: ${message}` : '.'}`;
}

function runClaude(args, { command, attached = false, ...options } = {}) {
  const env = claudeEnv();
  const resolved = command === undefined ? resolveClaudeCommand({ env }) : command;
  // A candidate found only in the project is reported by the process runner.
  if (resolved?.command && resolved.shell !== false) return Promise.reject(new AgentError(SHIM_ONLY));
  return (attached ? runAttachedProcess : runAgentProcess)({ resolved, args, env, label: LABEL, notInstalled: NOT_INSTALLED, ...options });
}
