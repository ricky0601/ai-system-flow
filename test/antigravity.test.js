import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { analyzeProject, ANALYSIS_VERSION } from '../src/analyze.js';
import { AGENTS } from '../src/agents/index.js';
import { AgentInterruptedError } from '../src/agents/process.js';
import { EXTRACTION_SCHEMA } from '../src/schemas.js';
import {
  antigravityArgs, antigravityEnv, antigravityInput, createAntigravityRunner, getAntigravityLoginStatus, inspectAntigravityEvent,
  loginAntigravity, requireAntigravityLogin, resolveAntigravityCommand, SESSION_SETTINGS, untestedAntigravityVersion, usageFromAntigravityResult,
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
  assert.equal(settings.agentMode, '', 'a saved agent mode is reset');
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
  const env = antigravityEnv({
    PATH: 'p', GEMINI_API_KEY: 'k', gemini_api_key: 'k', AGY_ADC_AUTH: 'true', GOOGLE_API_KEY: 'g', GOOGLE_CLOUD_PROJECT: 'x',
    GOOGLE_APPLICATION_CREDENTIALS: '/adc.json', AGY_LLM_GATEWAY_URL: 'u', AGY_CLI_DISABLE_AUTO_UPDATE: 'false', HOME: 'h',
  });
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
    ...[undefined, null, false, 0, '', []].map((result) => [{ event: 'result', result }, {}, /result that cannot be checked/]),
  ];
  for (const [event, at, pattern] of stops) assert.throws(() => inspectAntigravityEvent(event, at, SCHEMA), pattern, JSON.stringify(event));
  // An error result before the setup is left to the runner, which reports its message.
  inspectAntigravityEvent({ event: 'result', result: { status: 'ERROR', error: 'bad model' } }, {}, SCHEMA);
  inspectAntigravityEvent({ event: 'result', result: { status: 'SUCCESS' } }, state, SCHEMA);
  assert.throws(() => inspectAntigravityEvent({ event: 'result', result: { status: 'SUCCESS' } }, state, SCHEMA), /more than one result/);
  assert.throws(() => inspectAntigravityEvent(step({ step_type: 'finish' }), state, SCHEMA), /event after its result/);
  // A result that cannot be checked still ends the stream.
  const falsy = {};
  inspectAntigravityEvent(INIT, falsy, SCHEMA);
  assert.throws(() => inspectAntigravityEvent({ event: 'result', result: false }, falsy, SCHEMA), /result that cannot be checked/);
  assert.throws(() => inspectAntigravityEvent({ event: 'result', result: { status: 'SUCCESS' } }, falsy, SCHEMA), /more than one result/);
});

test('reads token usage from the result, adding the cached input agy leaves out of input_tokens', () => {
  // From agy's documented two-turn example: input_tokens excludes cache_read_tokens.
  assert.deepEqual(
    usageFromAntigravityResult({ usage: { input_tokens: 278, output_tokens: 4, thinking_tokens: 0, cache_read_tokens: 30214, total_tokens: 282 } }),
    { inputTokens: 30492, cachedInputTokens: 30214, outputTokens: 4, reasoningOutputTokens: 0 },
  );
  assert.equal(usageFromAntigravityResult({}), null);
  // Counts that are not plain token numbers are left out instead of throwing.
  assert.deepEqual(
    usageFromAntigravityResult({ usage: { input_tokens: { toString: null }, output_tokens: -1, thinking_tokens: Infinity, cache_read_tokens: '5' } }),
    { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0 },
  );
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
  const probed = [];
  const resolved = resolveAntigravityCommand({
    platform: 'win32',
    env: { Path: 'bin;.\\tools;D:bin;\\tools;C:\\locked;C:\\agy' },
    stat: (file) => {
      probed.push(file);
      if (file === 'C:\\locked\\agy.exe') throw Object.assign(new Error('denied'), { code: 'EACCES' });
      return file === 'C:\\agy\\agy.exe' ? regular : undefined;
    },
  });
  assert.equal(resolved.command, 'C:\\agy\\agy.exe', 'an inaccessible entry does not mask a later executable');
  assert.deepEqual(probed, ['C:\\locked\\agy.exe', 'C:\\agy\\agy.exe'], 'relative and drive-rooted entries are never probed');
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

test('reads which agy versions were not tested', () => {
  for (const text of ['1.5.27\n', '1.5.40']) assert.equal(untestedAntigravityVersion(text), null, text);
  for (const text of ['1.5.26', '1.6.0', '2.0.0']) assert.equal(untestedAntigravityVersion(text), text);
  for (const text of ['', 'agy 1.5.27', '1.5']) assert.equal(untestedAntigravityVersion(text), 'unknown', text);
});

async function stderrOf(fn) {
  const write = process.stderr.write;
  let written = '';
  process.stderr.write = (chunk) => { written += chunk; return true; };
  try {
    await fn();
  } finally {
    process.stderr.write = write;
  }
  return written;
}

test('warns about an untested agy version after sign-in and still continues', async () => {
  assert.equal(await stderrOf(() => requireAntigravityLogin({ command })), '', 'tested version');
  for (const version of ['1.6.0', 'not a version']) {
    const warning = await stderrOf(withEnv({ FAKE_AGY_VERSION: version }, () => requireAntigravityLogin({ command })));
    assert.match(warning, new RegExp(`^Warning: Antigravity CLI version ${version === '1.6.0' ? '1\\.6\\.0' : 'unknown'} has not been tested`), version);
  }
  // The version is checked only once sign-in is confirmed.
  const signedOut = await stderrOf(withEnv({ FAKE_AGY_LOGIN: 'none', FAKE_AGY_VERSION: '1.6.0' }, () => assert.rejects(requireAntigravityLogin({ command }), /not signed in/)));
  assert.equal(signedOut, '');
});

test('distinguishes an unverified quota response from sign-out', async () => {
  await withEnv({ FAKE_AGY_LOGIN: 'none-json' }, async () => {
    assert.deepEqual(await getAntigravityLoginStatus({ command }), { loggedIn: false, method: null }, 'sign-out reported only in JSON');
  })();
  for (const response of ['unavailable', 'unreadable', 'model-turn', 'not-success', 'other-command', 'exit-error']) {
    await withEnv({ FAKE_AGY_LOGIN: response }, async () => {
      await assert.rejects(requireAntigravityLogin({ command }), /could not verify Antigravity CLI sign-in/, response);
    })();
  }
});

test('sign-in and the login check reach agy without API keys, cloud credentials, or a gateway', withEnv({ GEMINI_API_KEY: 'k', AGY_ADC_AUTH: 'true', GOOGLE_APPLICATION_CREDENTIALS: '/adc.json', AGY_LLM_GATEWAY_URL: 'u' }, async () => {
  // The fake refuses either launch when one of these arrives.
  assert.deepEqual(await getAntigravityLoginStatus({ command }), { loggedIn: true, method: 'google' });
  await loginAntigravity({ command });
}));

test('stops a hung login check instead of waiting forever', async () => {
  const pidFile = path.join(await tempDir(), 'status.pid');
  await withEnv({ FAKE_AGY_HANG: pidFile }, () => assert.rejects(getAntigravityLoginStatus({ command, timeoutMs: 1000 }), /did not finish/))();
  assert.ok(existsSync(pidFile), 'the check was started');
});

test('signs in interactively from an empty folder with the API-key provider overridden', async () => {
  // The fake refuses a sign-in that keeps a saved Gemini provider or runs in the project folder.
  await loginAntigravity({ command });
  await withEnv({ FAKE_AGY_LOGIN: 'fail' }, () => assert.rejects(loginAntigravity({ command }), /login did not complete/))();
});

const signalsCatchable = { skip: process.platform === 'win32' && 'signals to the test process are not catchable on Windows' };

// Starts a sign-in that hangs and returns it once agy is running, with its folder.
async function hungLogin(env) {
  const startedFile = path.join(await tempDir(), 'login.cwd');
  Object.assign(process.env, { FAKE_AGY_HANG: startedFile, ...env });
  const login = loginAntigravity({ command });
  let folder = '';
  for (let i = 0; i < 250 && !folder; i++) {
    await delay(20);
    folder = existsSync(startedFile) ? readFileSync(startedFile, 'utf8') : '';
  }
  for (const key of ['FAKE_AGY_HANG', ...Object.keys(env)]) delete process.env[key];
  assert.ok(folder, 'the sign-in started');
  return { login, folder };
}

for (const [signal, exitCode] of [['SIGINT', 130], ['SIGTERM', 143]]) {
  test(`a ${signal} sent only to ai-system-flow ends the sign-in, removes its folder, and reports the interruption`, signalsCatchable, async () => {
    const listeners = process.listenerCount(signal);
    const { login, folder } = await hungLogin({});
    process.kill(process.pid, signal);
    await assert.rejects(login, (error) => error instanceof AgentInterruptedError && error.exitCode === exitCode);
    assert.equal(existsSync(folder), false, 'the sign-in folder was removed');
    assert.equal(process.listenerCount(signal), listeners, 'signal handling was released');
  });
}

test('a sign-in that keeps running after a signal is forced after the stop wait', { ...signalsCatchable, timeout: 15_000 }, async () => {
  const { login, folder } = await hungLogin({ FAKE_AGY_STUBBORN: '1' });
  const started = Date.now();
  process.kill(process.pid, 'SIGINT');
  await assert.rejects(login, (error) => error instanceof AgentInterruptedError && error.exitCode === 130);
  assert.ok(Date.now() - started >= 4500, 'the agent was given the stop wait first');
  assert.equal(existsSync(folder), false, 'the sign-in folder was removed');
});

test('a second signal forces a sign-in that keeps running', signalsCatchable, async () => {
  const { login, folder } = await hungLogin({ FAKE_AGY_STUBBORN: '1' });
  const started = Date.now();
  process.kill(process.pid, 'SIGINT');
  await delay(300);
  process.kill(process.pid, 'SIGINT');
  await assert.rejects(login, (error) => error instanceof AgentInterruptedError && error.exitCode === 130);
  assert.ok(Date.now() - started < 3000, 'forced by the second signal, not by the stop wait');
  assert.equal(existsSync(folder), false, 'the sign-in folder was removed');
});

test('a signal during the version check cancels the run instead of warning', signalsCatchable, async () => {
  const pidFile = path.join(await tempDir(), 'version.pid');
  process.env.FAKE_AGY_VERSION_HANG = pidFile;
  try {
    const login = requireAntigravityLogin({ command });
    for (let i = 0; i < 250 && !existsSync(pidFile); i++) await delay(20);
    assert.ok(existsSync(pidFile), 'the version check started');
    process.kill(process.pid, 'SIGINT');
    await assert.rejects(login, (error) => error instanceof AgentInterruptedError && error.exitCode === 130);
  } finally {
    delete process.env.FAKE_AGY_VERSION_HANG;
  }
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
    ['toolname', /disallowed action \(search_web\)/],
    ['subagent', /disallowed action \(subagent\)/],
    ['unlocked', /locked permission settings \(request-review\)/],
    ['noschema', /expected response format/],
    ['garbage', /not a stream-json event/],
    ['tworesults', /more than one result/],
    ['invalid', /does not match the expected format \(\$: missing "input"\)/],
    ['quota', /usage limit reached/],
    ['badmodel', /exited with an error: invalid model selection/],
    ['objecterror', /exited with an error: backend unavailable/],
    ['noresult', /exited with an error/],
    ['exiterror', /exited with an error/],
    ['nostructured', /finished without a structured response/],
    ['falsyresult', /result that cannot be checked/],
    ['afterresult', /event after its result/],
  ]) {
    await withEnv({ FAKE_AGY_MODE: mode }, () => assert.rejects(run({ prompt: 'x', schema: SCHEMA }), pattern, mode))();
  }
});

test('accepts a recorded real agy run made with the current settings and response format', withEnv({ FAKE_AGY_MODE: 'replay' }, async () => {
  const recorded = JSON.parse(readFileSync(new URL('./fixtures/agy-transcript.json', import.meta.url), 'utf8'));
  // The recording must match what is sent today; otherwise run ci/record-agy-transcript.mjs again.
  assert.deepEqual(recorded.sent, { settings: SESSION_SETTINGS, schema: EXTRACTION_SCHEMA }, 'the recording is out of date');
  // These fields come from agy itself, not from the fake's arguments.
  const [init] = recorded.events;
  assert.equal(init.init.permission_mode, 'strict');
  assert.deepEqual(init.init.json_schema, EXTRACTION_SCHEMA);
  const { output, usage } = await createAntigravityRunner({ command })({ prompt: 'x', schema: EXTRACTION_SCHEMA });
  assert.deepEqual(output, recorded.events.at(-1).result.structured_output);
  assert.ok(output.relations.length > 0 && output.entrypoints.length > 0, 'the recorded answer cites the code');
  assert.ok(usage.inputTokens > 0 && usage.outputTokens > 0);
}));

test('keeps a checked answer when the reported token counts are malformed', withEnv({ FAKE_AGY_MODE: 'badusage' }, async () => {
  const { usage } = await createAntigravityRunner({ command })({ prompt: 'x', schema: SCHEMA });
  assert.deepEqual(usage, { inputTokens: 3, cachedInputTokens: 3, outputTokens: 0, reasoningOutputTokens: 1 });
}));

test('a configured antigravity agent completes an analysis through both response formats', withEnv({ FAKE_AGY_MODE: 'analysis' }, async () => {
  const scan = {
    root: '/tmp/shop',
    files: [{ path: 'src/a.js', bytes: 20, lines: ['export const a = 1;'] }],
    skipped: [],
    totals: { files: 1, bytes: 20, skipped: 0 },
    redactions: 0,
  };
  const runAgent = AGENTS.antigravity.createRunner({ command });
  const analysis = await analyzeProject({ scan, runAgent, projectName: 'shop', agent: 'antigravity' });
  assert.equal(analysis.version, ANALYSIS_VERSION);
  assert.deepEqual(analysis.agent, { type: 'antigravity' });
}));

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
