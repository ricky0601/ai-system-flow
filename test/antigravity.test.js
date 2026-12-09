import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  antigravityArgs, antigravityEnv, antigravityInput, createAntigravityRunner, getAntigravityLoginStatus, inspectAntigravityEvent,
  loginAntigravity, requireAntigravityLogin, resolveAntigravityCommand, SESSION_SETTINGS, usageFromAntigravityResult,
} from '../src/agents/antigravity.js';
import { tempDir } from './helpers.js';

const FAKE = fileURLToPath(new URL('../ci/fake-agy.mjs', import.meta.url));
// Runs the fake directly on every platform; PATH lookup is covered below.
const command = { command: process.execPath, prefixArgs: [FAKE], shell: false };
// Matches what the fake answers in its default mode.
const SCHEMA = {
  type: 'object',
  properties: { args: { type: 'array', items: { type: 'string' } }, input: { type: 'string' }, env: { type: 'object' } },
  required: ['args', 'input', 'env'],
};
const INIT = { event: 'init', init: { cwd: '/tmp/x', tools: ['run_command'], permission_mode: 'strict', json_schema: SCHEMA } };
const step = (fields) => ({ event: 'step_update', step_update: { state: 'DONE', ...fields } });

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

test('runs agy with stream-json on stdin, the schema, locked session settings, and no slash commands', () => {
  const args = antigravityArgs({ schema: SCHEMA });
  const value = (flag) => args[args.indexOf(flag) + 1];
  assert.equal(value('--input-format'), 'stream-json');
  assert.equal(value('--output-format'), 'stream-json');
  assert.deepEqual(JSON.parse(value('--json-schema')), SCHEMA);
  const settings = JSON.parse(value('--settings'));
  assert.deepEqual(settings, SESSION_SETTINGS);
  assert.equal(settings.toolPermission, 'strict');
  assert.equal(settings.modelProvider, '', 'an API-key provider in the user settings is ignored');
  assert.equal(settings.useG1Credits, false, 'paid AI credits are never used');
  assert.equal(settings.allowNonWorkspaceAccess, false);
  assert.equal(settings.enableTerminalSandbox, true);
  assert.equal(settings.disableSlashCommands, true);
  for (const action of ['read_file', 'write_file', 'command', 'mcp', 'read_url', 'execute_url', 'download_url']) {
    assert.ok(settings.permissions.deny.includes(`${action}(*)`), action);
  }
  assert.ok(args.includes('--disable-slash-commands'));
  assert.ok(!args.includes('--dangerously-skip-permissions'));
  assert.ok(!args.includes('-p'), 'the prompt is read from stdin, not passed as an argument');
  assert.ok(!args.includes('--model'), 'the account default model is used unless one is set');
  assert.equal(antigravityArgs({ schema: SCHEMA, model: 'gemini-4-hydrogen-high' }).at(-1), 'gemini-4-hydrogen-high');
  assert.deepEqual(JSON.parse(antigravityInput('a\n"b"')), { event: 'user', message: { content: 'a\n"b"' } });
});

test('strips API keys, Application Default Credentials, Google Cloud settings, and gateways, and turns off auto-update', () => {
  const env = antigravityEnv({ PATH: 'p', GEMINI_API_KEY: 'k', gemini_api_key: 'k', AGY_ADC_AUTH: 'true', GOOGLE_API_KEY: 'g', GOOGLE_CLOUD_PROJECT: 'x', AGY_LLM_GATEWAY_URL: 'u', HOME: 'h' });
  assert.deepEqual(env, { PATH: 'p', HOME: 'h', AGY_CLI_DISABLE_AUTO_UPDATE: 'true' });
});

test('stops the run when the session is not locked or does more than answer', () => {
  const state = {};
  inspectAntigravityEvent(INIT, state, SCHEMA);
  assert.equal(state.initialized, true);
  for (const ok of [step({ step_type: 'user_input' }), step({ step_type: 'agent_response', state: 'ACTIVE', text_delta: 'x' }), step({ step_type: 'checkpoint' }), step({ step_type: 'finish' })]) {
    inspectAntigravityEvent(ok, state, SCHEMA);
  }
  const stops = [
    [{ ...INIT, init: { ...INIT.init, permission_mode: 'request-review' } }, {}, /locked permission settings \(request-review\)/],
    [{ ...INIT, init: { ...INIT.init, permission_mode: undefined } }, {}, /locked permission settings \(not reported\)/],
    [{ event: 'init' }, {}, /locked permission settings/],
    [{ ...INIT, init: { ...INIT.init, json_schema: undefined } }, {}, /expected response format/],
    [{ ...INIT, init: { ...INIT.init, json_schema: { type: 'object' } } }, {}, /expected response format/],
    [INIT, state, /setup twice/],
    [step({ step_type: 'tool', state: 'ACTIVE', tool_name: 'run_command' }), state, /disallowed action \(run_command\)/],
    [step({ step_type: 'tool', state: 'ACTIVE', tool_name: 'search_web' }), state, /disallowed action \(search_web\)/],
    [step({ step_type: 'subagent', subagent_info: {} }), state, /disallowed action \(subagent\)/],
    [step({ step_type: 'system_message' }), state, /disallowed action \(system_message\)/],
    [step({ step_type: 'agent_response', tool_info: { name: 'x' } }), state, /disallowed action \(agent_response\)/],
    [step({ step_type: 'agent_response', subagent_info: { subagents: [] } }), state, /disallowed action \(agent_response\)/],
    [step({ step_type: 'subagent', state: 'ACTIVE', subagent_info: { subagents: [{ type_name: 'self' }] } }), state, /disallowed action \(subagent\)/],
    [{ event: 'step_update' }, state, /disallowed action \(unknown step\)/],
    [step({ step_type: 'user_input' }), {}, /did not report its session setup/],
    [{ event: 'assistant' }, state, /event that cannot be checked \(assistant\)/],
    [{}, state, /event that cannot be checked \(no type\)/],
    [{ event: 'result', result: { status: 'SUCCESS' } }, {}, /did not report its session setup/],
  ];
  for (const [event, at, pattern] of stops) assert.throws(() => inspectAntigravityEvent(event, at, SCHEMA), pattern, JSON.stringify(event));
  // An error result before the setup is left to the runner, which reports its message.
  inspectAntigravityEvent({ event: 'result', result: { status: 'ERROR', error: 'bad model' } }, {}, SCHEMA);
  inspectAntigravityEvent({ event: 'result', result: { status: 'SUCCESS' } }, state, SCHEMA);
  assert.throws(() => inspectAntigravityEvent({ event: 'result', result: { status: 'SUCCESS' } }, state, SCHEMA), /more than one result/);
});

test('reads token usage from the result, adding the cached input agy leaves out of input_tokens', () => {
  // From agy's documented two-turn example: input_tokens excludes cache_read_tokens.
  assert.deepEqual(
    usageFromAntigravityResult({ usage: { input_tokens: 278, output_tokens: 4, thinking_tokens: 0, cache_read_tokens: 30214, total_tokens: 282 } }),
    { inputTokens: 30492, cachedInputTokens: 30214, outputTokens: 4, reasoningOutputTokens: 0 },
  );
  assert.equal(usageFromAntigravityResult({}), null);
});

test('on Windows, runs only an agy.exe file from a fully qualified PATH folder', () => {
  const win = (Path, files) => resolveAntigravityCommand({
    platform: 'win32', env: { Path }, stat: (file) => files.get(file),
  });
  const regular = { isFile: () => true };
  const directory = { isFile: () => false };
  assert.deepEqual(resolveAntigravityCommand({ platform: 'darwin' }), { command: 'agy', prefixArgs: [], shell: false });
  const exe = 'C:\\Program Files\\agy\\agy.exe';
  const files = new Map([['C:\\a\\agy.exe', directory], [exe, regular]]);
  assert.deepEqual(win('C:\\a;"C:\\Program Files\\agy"', files), { command: exe, prefixArgs: [], shell: false });
  assert.equal(win('C:\\a', new Map([['C:\\a\\agy.cmd', regular]])), null, 'wrappers are never run');
  assert.equal(win('bin;.\\tools;D:bin;\\tools;/tools', new Map([['\\tools\\agy.exe', regular]])), null, 'relative and drive-rooted entries are skipped');
  const unc = '\\\\server\\share\\agy.exe';
  assert.equal(win('\\\\server\\share', new Map([[unc, regular]])).command, unc, 'UNC folders are fully qualified');
});

test('checks Google sign-in with the dedicated JSON quota command in an empty folder', async () => {
  const status = await getAntigravityLoginStatus({ command });
  assert.deepEqual(status, { loggedIn: true, method: 'google' });
  await withEnv({ FAKE_AGY_LOGIN: 'none' }, async () => {
    assert.deepEqual(await getAntigravityLoginStatus({ command }), { loggedIn: false, method: null });
    await assert.rejects(requireAntigravityLogin({ command }), /not signed in with a Google account/);
  })();
  await requireAntigravityLogin({ command });
});

test('distinguishes an unverified quota response from sign-out', async () => {
  for (const response of ['unavailable', 'unreadable', 'model-turn']) {
    await withEnv({ FAKE_AGY_LOGIN: response }, async () => {
      await assert.rejects(requireAntigravityLogin({ command }), /could not verify Antigravity CLI sign-in/, response);
    })();
  }
});

test('stops a hung login check instead of waiting forever', async () => {
  const pidFile = path.join(await tempDir(), 'status.pid');
  await withEnv({ FAKE_AGY_HANG: pidFile }, () => assert.rejects(getAntigravityLoginStatus({ command, timeoutMs: 1000 }), /did not finish/))();
  assert.ok(existsSync(pidFile), 'the check was started');
});

test('signs in interactively from an empty folder with the API-key provider overridden', async () => {
  // The fake refuses a sign-in that keeps a saved Gemini provider or runs in the project folder.
  await loginAntigravity({ command });
});

test('sends the prompt on stdin without API keys and returns the checked structured output', withEnv({ GEMINI_API_KEY: 'secret', AGY_ADC_AUTH: 'true', GOOGLE_CLOUD_PROJECT: 'p', AGY_LLM_GATEWAY_URL: 'u' }, async () => {
  const prompt = 'Line one\n"quoted" & <tag> | 100% 한국어\n@Component @/etc/hosts\n/help';
  const { output, usage } = await createAntigravityRunner({ command })({ prompt, schema: SCHEMA });
  assert.deepEqual(JSON.parse(output.input), { event: 'user', message: { content: prompt } });
  assert.deepEqual(output.args, antigravityArgs({ schema: SCHEMA }));
  assert.equal(output.cwdEntries, 0, 'agy runs in an empty folder');
  assert.deepEqual(output.env, { geminiApiKey: null, adc: null, googleCloudProject: null, gateway: null, autoUpdateOff: 'true' });
  assert.deepEqual(usage, { inputTokens: 10, cachedInputTokens: 3, outputTokens: 4, reasoningOutputTokens: 1 });
}));

test('fails closed on tools, subagents, an unlocked session, unreadable output, invalid answers, and errors', async () => {
  const run = createAntigravityRunner({ command });
  for (const [mode, pattern] of [
    ['tool', /disallowed action \(run_command\)/],
    ['subagent', /disallowed action \(subagent\)/],
    ['unlocked', /locked permission settings \(request-review\)/],
    ['noschema', /expected response format/],
    ['garbage', /not a stream-json event/],
    ['tworesults', /more than one result/],
    ['invalid', /does not match the expected format \(\$: missing "input"\)/],
    ['quota', /usage limit reached/],
    ['badmodel', /exited with an error: invalid model selection/],
    ['noresult', /exited with an error/],
    ['exiterror', /exited with an error/],
    ['nostructured', /finished without a structured response/],
  ]) {
    await withEnv({ FAKE_AGY_MODE: mode }, () => assert.rejects(run({ prompt: 'x', schema: SCHEMA }), pattern, mode))();
  }
});

test('reports a stopped run through onStop before it rejects', withEnv({ FAKE_AGY_MODE: 'tool' }, async () => {
  const stops = [];
  await assert.rejects(createAntigravityRunner({ command })({ prompt: 'x', schema: SCHEMA, onStop: (error) => stops.push(error) }), (error) => {
    assert.ok(stops.length > 0 && stops.every((stop) => stop === error));
    return /disallowed action/.test(error.message);
  });
}));

test('does not start agy once the analysis was stopped, and stops a hung run', async () => {
  const error = new Error('another batch failed');
  const pidFile = path.join(await tempDir(), 'started.pid');
  await withEnv({ FAKE_AGY_HANG: pidFile }, async () => {
    await assert.rejects(createAntigravityRunner({ command })({ prompt: 'x', schema: SCHEMA, stopped: () => error }), (e) => e === error);
    assert.equal(existsSync(pidFile), false, 'agy was not started');
    await assert.rejects(createAntigravityRunner({ command, timeoutMs: 1000 })({ prompt: 'x', schema: SCHEMA }), /did not finish/);
  })();
});
