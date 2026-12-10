import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AgentError, codexEnv, codexExecArgs, createCodexRunner, inspectCodexEvent, quoteWindowsArg, resolveCodexCommand, usageFromEvent } from '../src/agents/codex.js';
import { tempDir } from './helpers.js';

// The PATH entries passed on to the agent are covered in resolve.test.js.
const launch = (resolved) => resolved && { command: resolved.command, prefixArgs: resolved.prefixArgs, shell: resolved.shell };

test('outside Windows, runs the first codex executable on PATH by its full path', () => {
  const env = { PATH: '/a:/b' };
  assert.deepEqual(launch(resolveCodexCommand({ platform: 'darwin', env, exists: (file) => file === '/b/codex' })), { command: '/b/codex', prefixArgs: [], shell: false });
  assert.equal(resolveCodexCommand({ platform: 'darwin', env, exists: () => false }), null);
});

test('on Windows, runs the npm shim entry with Node, prefers codex.exe, and falls back to a shell', () => {
  const resolve = (files, Path = 'C:\\bin;"C:\\Users\\A B\\AppData\\Roaming\\npm"') =>
    launch(resolveCodexCommand({ platform: 'win32', env: { Path }, exists: (file) => files.includes(file), nodePath: 'C:\\node\\node.exe' }));
  const npmDir = 'C:\\Users\\A B\\AppData\\Roaming\\npm';
  const entry = `${npmDir}\\node_modules\\@openai\\codex\\bin\\codex.js`;

  assert.deepEqual(resolve([`${npmDir}\\codex.cmd`, entry]), { command: 'C:\\node\\node.exe', prefixArgs: [entry], shell: false });
  assert.deepEqual(resolve(['C:\\bin\\codex.exe', `${npmDir}\\codex.cmd`, entry]), { command: 'C:\\bin\\codex.exe', prefixArgs: [], shell: false });
  assert.deepEqual(resolve([`${npmDir}\\codex.cmd`]), { command: `${npmDir}\\codex.cmd`, prefixArgs: [], shell: true });
  assert.equal(resolve([]), null);
});

test('removes API-key and endpoint variables in any case, as Windows reads them', () => {
  const env = codexEnv({ PATH: '/bin', OPENAI_API_KEY: 'k', openai_api_key: 'k', Codex_Api_Key: 'k', OpenAI_Base_URL: 'u', OPENAI_ORG: 'o' });
  assert.deepEqual(env, { PATH: '/bin', OPENAI_ORG: 'o' });
});

test('quotes arguments for a Windows command line', () => {
  assert.equal(quoteWindowsArg('--sandbox'), '--sandbox');
  assert.equal(quoteWindowsArg('C:\\Temp\\x\\schema.json'), 'C:\\Temp\\x\\schema.json');
  assert.equal(quoteWindowsArg('web_search="disabled"'), '"web_search=\\"disabled\\""');
  assert.equal(quoteWindowsArg('C:\\Users\\A B\\'), '"C:\\Users\\A B\\\\"');
});

test('runs Codex without shell, web search, plugins, or Git, in a read-only sandbox', () => {
  const args = codexExecArgs({ workDir: '/w', schemaFile: '/s.json', outputFile: '/o.json' });
  const disabled = args.flatMap((arg, i) => (arg === '--disable' ? [args[i + 1]] : []));
  assert.deepEqual(disabled, ['shell_tool', 'unified_exec', 'shell_snapshot', 'multi_agent', 'plugins']);
  for (const expected of ['--skip-git-repo-check', '--ephemeral', '--ignore-user-config', '--ignore-rules', 'web_search="disabled"']) {
    assert.ok(args.includes(expected), expected);
  }
  assert.equal(args[args.indexOf('--sandbox') + 1], 'read-only');
  assert.equal(args[args.indexOf('-a') + 1], 'never');
  assert.equal(args[args.indexOf('-C') + 1], '/w');
});

test('stops the run when the model tries to use a tool', () => {
  assert.equal(inspectCodexEvent({ type: 'item.completed', item: { type: 'agent_message' } }), null);
  assert.equal(inspectCodexEvent({ type: 'item.started', item: { type: 'reasoning' } }), null);
  for (const type of ['command_execution', 'file_change', 'web_search', 'mcp_tool_call']) {
    assert.throws(() => inspectCodexEvent({ type: 'item.started', item: { type } }), AgentError);
  }
  assert.equal(inspectCodexEvent({ type: 'turn.failed', error: { message: 'usage limit' } }), 'usage limit');
});

test('reads token usage from turn.completed', () => {
  assert.deepEqual(usageFromEvent({ type: 'turn.completed', usage: { input_tokens: 120, cached_input_tokens: 20, cache_write_input_tokens: 0, output_tokens: 30, reasoning_output_tokens: 12 } }),
    { inputTokens: 120, cachedInputTokens: 20, outputTokens: 30, reasoningOutputTokens: 12 });
  assert.equal(usageFromEvent({ type: 'turn.started' }), null);
});

test('the Codex runner reports failures through onStop and starts nothing once stopped', async () => {
  // PATH holds no Codex, so nothing real can start whatever happens.
  const original = process.env.PATH;
  process.env.PATH = await tempDir();
  try {
    const error = new Error('another batch failed');
    await assert.rejects(createCodexRunner()({ prompt: 'x', schema: {}, stopped: () => error }), (e) => e === error);

    // Without Codex the run fails, and onStop hears about it.
    const stops = [];
    await assert.rejects(createCodexRunner()({ prompt: 'x', schema: {}, onStop: (e) => stops.push(e) }), (e) => {
      assert.ok(stops.length > 0 && stops.every((stop) => stop === e));
      return /Codex CLI was not found/.test(e.message);
    });
  } finally {
    process.env.PATH = original;
  }
});
