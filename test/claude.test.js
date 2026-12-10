import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  CLAUDE_SIGN_IN, claudeArgs, claudeEnv, createClaudeRunner, getClaudeLoginStatus, inspectClaudeEvent, loginClaude, requireClaudeSubscription,
  resolveClaudeCommand as resolveClaude, usageFromClaudeResult,
} from '../src/agents/claude.js';
import { tempDir } from './helpers.js';

const FAKE = fileURLToPath(new URL('../ci/fake-claude.mjs', import.meta.url));
// Runs the fake directly on every platform; PATH lookup is covered in cli.test.js.
const command = { command: process.execPath, prefixArgs: [FAKE], shell: false };
const INIT = { type: 'system', subtype: 'init', tools: ['StructuredOutput'], mcp_servers: [], skills: [], slash_commands: [], plugins: [], apiKeySource: 'none' };

function withEnv(values, fn) {
  return async () => {
    Object.assign(process.env, values);
    try {
      await fn();
    } finally {
      for (const key of Object.keys(values)) delete process.env[key];
    }
  };
}

test('runs Claude Code in print mode with customizations, tools, and MCP off', () => {
  const args = claudeArgs({ schema: { type: 'object' }, model: 'sonnet' });
  const value = (flag) => args[args.indexOf(flag) + 1];
  assert.equal(args[0], '-p');
  assert.equal(value('--model'), 'sonnet');
  assert.ok(args.includes('--safe-mode'));
  assert.ok(!args.includes('--bare'), '--bare never reads the subscription login');
  assert.equal(value('--setting-sources'), '');
  assert.deepEqual(JSON.parse(value('--settings')), { disableAllHooks: true });
  assert.equal(value('--tools'), '');
  for (const flag of ['--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence', '--verbose']) assert.ok(args.includes(flag), flag);
  assert.equal(value('--json-schema'), '{"type":"object"}');
  assert.equal(value('--output-format'), 'stream-json');
});

test('strips API keys, auth headers, and provider switches, and turns off CLAUDE.md and auto memory', () => {
  const env = claudeEnv({ PATH: 'p', ANTHROPIC_API_KEY: 'k', anthropic_auth_token: 't', CLAUDE_CODE_OAUTH_TOKEN: 'o', CLAUDE_CODE_USE_VERTEX: '1', ANTHROPIC_BASE_URL: 'u', ANTHROPIC_CUSTOM_HEADERS: 'x-api-key: k', HOME: 'h' });
  assert.deepEqual(env, { PATH: 'p', HOME: 'h', CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' });
});

test('stops the run when the session could do more than answer', () => {
  const state = {};
  assert.equal(inspectClaudeEvent(INIT, state), null);
  assert.equal(state.initialized, true);
  const stops = [
    [{ type: 'system', subtype: 'hook_started', hook_name: 'SessionStart:startup' }, /ran a hook/],
    [{ ...INIT, tools: ['StructuredOutput', 'Read'] }, /started with tools \(Read\)/],
    [{ ...INIT, mcp_servers: [{ name: 'github' }] }, /MCP servers \(github\)/],
    [{ ...INIT, skills: ['x'] }, /skills/],
    [{ ...INIT, slash_commands: ['review'] }, /commands/],
    [{ ...INIT, plugins: [{ name: 'p', source: 'p@market' }] }, /plugins \(p\)/],
    [{ ...INIT, apiKeySource: 'ANTHROPIC_API_KEY' }, /API key/],
    [{ type: 'system', subtype: 'init' }, /did not report its tools/],
    [{ ...INIT, apiKeySource: undefined }, /API key/],
    [{ ...INIT, plugins: undefined }, /did not report its plugins/],
  ];
  for (const [event, pattern] of stops) assert.throws(() => inspectClaudeEvent(event, {}), pattern, JSON.stringify(event));
  assert.throws(() => inspectClaudeEvent({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash' }] } }, state), /disallowed action \(Bash\)/);
  assert.throws(() => inspectClaudeEvent({ type: 'assistant', message: { content: [{ type: 'server_tool_use', name: 'web_search' }] } }, state), /web_search/);
  assert.throws(() => inspectClaudeEvent({ type: 'assistant', message: { content: [] } }, {}), /did not report its session setup/);
  assert.equal(inspectClaudeEvent({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'StructuredOutput' }] } }, state), null);
  assert.throws(() => inspectClaudeEvent({ type: 'assistant', message: { content: [{ type: 'image' }] } }, state), /disallowed action \(image\)/);
  assert.equal(inspectClaudeEvent({ ...INIT, plugins: [{ source: 'cc-plugin-privacy@builtin' }] }, {}), null);
  assert.throws(() => inspectClaudeEvent({ type: 'stream_event', event: {} }, state), /event that cannot be checked \(stream_event\)/);
  assert.throws(() => inspectClaudeEvent({}, state), /event that cannot be checked \(no type\)/);
  assert.throws(() => inspectClaudeEvent({ type: 'assistant', message: { content: 'text' } }, state), /message that cannot be checked/);
  assert.throws(() => inspectClaudeEvent({ type: 'user', message: {} }, state), /message that cannot be checked/);
  assert.throws(() => inspectClaudeEvent({ type: 'result', subtype: 'success', is_error: false }, {}), /did not report its session setup/);
  assert.equal(inspectClaudeEvent({ type: 'result', subtype: 'success', is_error: true, result: 'failed' }, {}), null);
  assert.equal(inspectClaudeEvent({ type: 'rate_limit_event', rate_limit_info: {} }, state), null);
  assert.throws(() => inspectClaudeEvent({ type: 'system', subtype: 'stop_hook_summary' }, state), /ran a hook \(stop_hook_summary\)/);
  assert.throws(() => inspectClaudeEvent({ type: 'system', subtype: 'task_started' }, state), /event that cannot be checked \(system task_started\)/);
  assert.throws(() => inspectClaudeEvent({ type: 'system' }, state), /system without a subtype/);
  assert.equal(inspectClaudeEvent({ type: 'system', subtype: 'api_retry' }, state), null);
  // An error result before init is left to the runner, which reports its message.
  assert.equal(inspectClaudeEvent({ type: 'result', subtype: 'error_during_execution', is_error: false }, {}), null);
  const once = { initialized: true };
  assert.equal(inspectClaudeEvent({ type: 'result', subtype: 'success', is_error: true }, once), null);
  assert.throws(() => inspectClaudeEvent({ type: 'result', subtype: 'success', is_error: false }, once), /more than one result/);
  assert.equal(inspectClaudeEvent({ type: 'result', subtype: 'success', is_error: false }, state), null);
  assert.equal(inspectClaudeEvent({ type: 'assistant', message: { content: [{ type: 'thinking' }, { type: 'text', text: 'ok' }] } }, state), null);
});

test('reads token usage from the result, counting cached input as input', () => {
  assert.deepEqual(
    usageFromClaudeResult({ usage: { input_tokens: 5, cache_creation_input_tokens: 2, cache_read_input_tokens: 3, output_tokens: 4, output_tokens_details: { thinking_tokens: 1 } } }),
    { inputTokens: 10, cachedInputTokens: 3, outputTokens: 4, reasoningOutputTokens: 1 },
  );
  assert.equal(usageFromClaudeResult({}), null);
});

test('on Windows, prefers claude.exe, runs the npm package binary directly, and refuses other shims', () => {
  const env = { Path: 'C:\\a;C:\\b' };
  const only = (...files) => (file) => files.includes(file);
  // The PATH entries passed on to the agent are covered in resolve.test.js.
  const resolveClaudeCommand = (options) => {
    const resolved = resolveClaude(options);
    return resolved && { command: resolved.command, prefixArgs: resolved.prefixArgs, shell: resolved.shell };
  };
  assert.deepEqual(resolveClaudeCommand({ platform: 'linux', env: { PATH: '/a:/b' }, exists: only('/b/claude') }), { command: '/b/claude', prefixArgs: [], shell: false });
  assert.deepEqual(resolveClaudeCommand({ platform: 'win32', env, exists: only('C:\\b\\claude.exe') }), { command: 'C:\\b\\claude.exe', prefixArgs: [], shell: false });
  const entry = 'C:\\a\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe';
  assert.deepEqual(resolveClaudeCommand({ platform: 'win32', env, exists: only('C:\\a\\claude.cmd', entry) }), { command: entry, prefixArgs: [], shell: false });
  assert.deepEqual(resolveClaudeCommand({ platform: 'win32', env, exists: only('C:\\a\\claude.cmd') }), { command: 'C:\\a\\claude.cmd', prefixArgs: [], shell: null });
  assert.deepEqual(
    resolveClaudeCommand({ platform: 'win32', env, exists: only('C:\\a\\claude.cmd', 'C:\\b\\claude.exe') }),
    { command: 'C:\\b\\claude.exe', prefixArgs: [], shell: false },
    'a stale wrapper earlier on PATH does not hide a native install',
  );
  assert.equal(resolveClaudeCommand({ platform: 'win32', env: { Path: 'bin;.\\tools' }, exists: () => true }), null, 'relative PATH entries are skipped');
  assert.equal(resolveClaudeCommand({ platform: 'win32', env, exists: only() }), null);
});

test('accepts only a Claude subscription login from a successful status command', async () => {
  for (const [login, expected] of [
    ['subscription', { loggedIn: true, method: 'subscription' }],
    ['apikey', { loggedIn: true, method: 'other' }],
    ['none', { loggedIn: false, method: null }],
    ['failing', { loggedIn: false, method: null }],
  ]) {
    await withEnv({ FAKE_CLAUDE_LOGIN: login }, async () => {
      assert.deepEqual(await getClaudeLoginStatus({ command }), expected, login);
    })();
  }
  const namesSignIn = (pattern) => (error) => pattern.test(error.message) && error.message.endsWith(CLAUDE_SIGN_IN);
  await withEnv({ FAKE_CLAUDE_LOGIN: 'apikey' }, () => assert.rejects(requireClaudeSubscription({ command }), namesSignIn(/API key or another method/)))();
  await withEnv({ FAKE_CLAUDE_LOGIN: 'none' }, () => assert.rejects(requireClaudeSubscription({ command }), namesSignIn(/not logged in/)))();
});

test('signs in with claude auth login --claudeai from an empty folder and names both ways to sign in', async () => {
  // The fake succeeds only for exactly "auth login --claudeai", from an empty folder.
  await loginClaude({ command });
  await withEnv({ FAKE_CLAUDE_SIGN_IN: 'fail' }, () => assert.rejects(loginClaude({ command }), (error) => error.message === `Claude Code sign-in did not complete. ${CLAUDE_SIGN_IN}`))();
  await assert.rejects(loginClaude({ command: { command: 'claude.cmd', prefixArgs: [], shell: null } }), /claude\.cmd wrapper/);
  assert.equal(CLAUDE_SIGN_IN, 'Sign in with your Claude account with "ai-system-flow agent login" or "claude auth login --claudeai".');
});

test('a missing Claude Code names the sign-in command', async () => {
  const original = process.env.PATH;
  process.env.PATH = await tempDir();
  try {
    await assert.rejects(createClaudeRunner()({ prompt: 'x', schema: {} }), (error) => /was not found/.test(error.message) && error.message.endsWith(CLAUDE_SIGN_IN));
  } finally {
    process.env.PATH = original;
  }
});

test('refuses to start Claude Code through a .cmd wrapper', async () => {
  const shim = { command: 'claude.cmd', prefixArgs: [], shell: null };
  await assert.rejects(getClaudeLoginStatus({ command: shim }), /claude\.cmd wrapper/);
  await assert.rejects(createClaudeRunner({ command: shim })({ prompt: 'x', schema: {} }), /claude\.cmd wrapper/);
});

test('sends the prompt on stdin without API keys and returns the structured output', withEnv({ ANTHROPIC_API_KEY: 'secret', ANTHROPIC_CUSTOM_HEADERS: 'x-api-key: secret', CLAUDE_CODE_USE_BEDROCK: '1' }, async () => {
  const prompt = 'Line one\n"quoted" & <tag> | 100% 한국어\nend';
  const schema = { type: 'object', properties: { a: { type: 'string', description: 'say "hi" & <bye>' } } };
  const { output, usage } = await createClaudeRunner({ command })({ prompt, schema });
  assert.equal(output.input, prompt);
  assert.deepEqual(output.args, claudeArgs({ schema, model: 'sonnet' }), 'runs Sonnet unless a model is given');
  const opus = await createClaudeRunner({ command, model: 'opus' })({ prompt, schema });
  assert.equal(opus.output.args[opus.output.args.indexOf('--model') + 1], 'opus');
  assert.deepEqual(output.env, { apiKey: null, customHeaders: null, useBedrock: null, disableClaudeMds: '1' });
  assert.equal(usage.inputTokens, 10);
}));

test('fails closed on hooks, extra tools, tool calls, API keys, unreadable output, and login errors', async () => {
  const run = createClaudeRunner({ command });
  for (const [mode, pattern] of [
    ['hook', /ran a hook/],
    ['tools', /started with tools \(Bash\)/],
    ['tool', /disallowed action \(Bash\)/],
    ['apikey', /API key/],
    ['bareinit', /did not report its tools/],
    ['garbage', /not a stream-json event/],
    ['auth', /Claude Code authentication failed\. Sign in with your Claude account with "ai-system-flow agent login" or "claude auth login --claudeai"\.$/],
    ['credits', /The model "sonnet" needs usage credits on your Claude plan/],
  ]) {
    await withEnv({ FAKE_CLAUDE_MODE: mode }, () => assert.rejects(run({ prompt: 'x', schema: {} }), pattern, mode))();
  }
});

test('reports a stopped run through onStop before it rejects', withEnv({ FAKE_CLAUDE_MODE: 'tool' }, async () => {
  const stops = [];
  const run = createClaudeRunner({ command })({ prompt: 'x', schema: {}, onStop: (error) => stops.push(error) });
  await assert.rejects(run, (error) => {
    assert.ok(stops.length > 0 && stops.every((stop) => stop === error));
    return /disallowed action \(Bash\)/.test(error.message);
  });
}));

test('does not start Claude Code once the analysis was stopped', async () => {
  const error = new Error('another batch failed');
  // In this mode a started fake writes its pid, so the file shows whether it ran.
  const pidFile = path.join(await tempDir(), 'started.pid');
  await withEnv({ FAKE_CLAUDE_HANG: pidFile }, () => assert.rejects(createClaudeRunner({ command })({ prompt: 'x', schema: {}, stopped: () => error }), (e) => e === error))();
  assert.equal(existsSync(pidFile), false, 'Claude Code was not started');
  const { output } = await createClaudeRunner({ command })({ prompt: 'x', schema: {}, stopped: () => null });
  assert.equal(output.input, 'x');
});

test('reports a failed exit through onStop before cleaning up', withEnv({ FAKE_CLAUDE_MODE: 'auth' }, async () => {
  const stops = [];
  await assert.rejects(createClaudeRunner({ command })({ prompt: 'x', schema: {}, onStop: (error) => stops.push(error) }), (error) => {
    assert.ok(stops.length > 0 && stops.every((stop) => stop === error));
    return /authentication failed/.test(error.message);
  });
}));
