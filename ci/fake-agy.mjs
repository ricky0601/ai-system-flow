// Stands in for the Antigravity CLI (agy) in tests and the Windows smoke test:
// records how it was called and plays back the stream-json events selected by
// FAKE_AGY_MODE. The shapes follow real agy 1.5.27 output.
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
const print = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);
const value = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const id = 'c3b66b04-872b-4fbe-a3a4-058a026ef20a';
// As in agy's own output, input_tokens leaves out cache_read_tokens.
const usage = { input_tokens: 7, output_tokens: 4, thinking_tokens: 1, cache_read_tokens: 3, total_tokens: 11 };
const settings = () => JSON.parse(value('--settings') ?? '{}');
const signInFile = process.env.FAKE_AGY_SIGN_IN_FILE;
const signedIn = () => !signInFile || existsSync(signInFile);
// Every launch must happen in an empty folder, never in the analyzed project.
const emptyFolder = () => readdirSync('.').length === 0;
// Every launch must arrive without API keys, cloud credentials, or a gateway, and with auto-update off.
const leakedEnv = () => Object.keys(process.env).find((key) => /^(GEMINI_API_KEY$|AGY_ADC_AUTH$|GOOGLE_|AGY_LLM_GATEWAY_)/i.test(key))
  ?? (process.env.AGY_CLI_DISABLE_AUTO_UPDATE === 'true' ? undefined : 'AGY_CLI_DISABLE_AUTO_UPDATE');
// An answer built only from what the prompt contains: the extraction cites the
// first source line it was sent, and the synthesis uses the first verified fact.
const analysisAnswer = (schema, prompt) => {
  if (schema.properties.relations) {
    const file = /^=== FILE (.+) \(lines /m.exec(prompt)?.[1];
    const cited = /^(\d+)\| (\S.*)$/m.exec(prompt);
    if (!file || !cited) return { components: [], relations: [], entrypoints: [] };
    const evidence = { file, line: Number(cited[1]), quote: cited[2] };
    return {
      components: [
        { id: 'module:source', name: file, kind: 'module', description: 'The first file sent.', files: [file] },
        { id: 'external:runtime', name: 'Runtime', kind: 'external', description: 'Where the module runs.', files: [] },
      ],
      relations: [{ from: 'module:source', to: 'external:runtime', kind: 'calls', description: 'Runs in the runtime.', evidence }],
      entrypoints: [{ component: 'module:source', trigger: 'Module load', evidence }],
    };
  }
  // A fact row such as ["E1","module:source",...]; the instructions only name "E1" in prose.
  const fact = /\["(E\d+)",/.exec(prompt)?.[1];
  const evidenceIds = fact ? [fact] : [];
  return {
    overview: 'A module that runs in its runtime.',
    components: [
      { id: 'module:source', name: 'Source', kind: 'module', description: 'The analyzed module.', files: [] },
      { id: 'external:runtime', name: 'Runtime', kind: 'external', description: 'Where the module runs.', files: [] },
    ],
    dependencies: [{ from: 'module:source', to: 'external:runtime', kind: 'calls', label: 'runs in', evidenceIds }],
    flows: [{ id: 'load', title: 'Module load', summary: 'The module is loaded.', trigger: 'Module load', steps: [{ component: 'module:source', action: 'Loads', evidenceIds }], gaps: [] }],
  };
};
const refuse = (reason) => {
  process.stderr.write(`fake agy refused: ${reason}\n`);
  process.exitCode = 3;
};

// process.exitCode instead of process.exit(), so piped output is flushed.
if (args.length === 1 && args[0] === '--version') {
  if (!emptyFolder()) refuse('version check outside an empty folder');
  else if (leakedEnv()) refuse(`version check with ${leakedEnv()} set`);
  else if (process.env.FAKE_AGY_VERSION_HANG) {
    writeFileSync(process.env.FAKE_AGY_VERSION_HANG, String(process.pid));
    setInterval(() => {}, 1000);
  }
  else process.stdout.write(`${process.env.FAKE_AGY_VERSION ?? '1.5.27'}\n`);
} else if (args.includes('usage')) {
  const login = process.env.FAKE_AGY_LOGIN;
  const { modelProvider, useG1Credits } = settings();
  if (args.length !== 4 || args[0] !== '--settings' || args[2] !== 'usage' || args[3] !== '--json' || modelProvider !== '' || useG1Credits !== false) {
    refuse('status check must set the session policy before usage --json');
  } else if (!emptyFolder()) {
    refuse('status check outside an empty folder');
  } else if (leakedEnv()) {
    refuse(`status check with ${leakedEnv()} set`);
  } else if (process.env.FAKE_AGY_HANG) {
    writeFileSync(process.env.FAKE_AGY_HANG, String(process.pid));
    setInterval(() => {}, 1000);
  } else if (login === 'unavailable') {
    process.stderr.write('Error: could not fetch account usage.\n');
    process.exitCode = 1;
  } else if (login === 'unreadable') {
    process.stdout.write('not JSON\n');
  } else if (login === 'none-json') {
    print({ conversation_id: '', status: 'ERROR', error: 'Please sign in to view account usage.', num_turns: 0 });
    process.exitCode = 1;
  } else if (login === 'none' || !signedIn()) {
    process.stderr.write('Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.\n');
    process.exitCode = 1;
  } else {
    // Each FAKE_AGY_LOGIN variant breaks one field of an otherwise signed-in report.
    print({
      conversation_id: '',
      status: login === 'not-success' ? 'ERROR' : 'SUCCESS',
      response: 'Gemini Models\tWeekly Limit Remaining\t100%\n',
      num_turns: login === 'model-turn' ? 1 : 0,
      command: { name: login === 'other-command' ? 'models' : 'usage', data: { groups: [] } },
    });
    if (login === 'exit-error') process.exitCode = 1;
  }
} else if (!args.includes('--input-format') && !args.includes('-p')) {
  // Interactive sign-in: a saved API-key provider would stop agy at startup.
  if (settings().modelProvider !== '') refuse('interactive sign-in without the provider override');
  else if (!emptyFolder()) refuse('interactive sign-in outside an empty folder');
  else if (leakedEnv()) refuse(`interactive sign-in with ${leakedEnv()} set`);
  else if (process.env.FAKE_AGY_LOGIN === 'fail') process.exitCode = 1;
  else if (process.env.FAKE_AGY_HANG) {
    // A stubborn sign-in keeps running after SIGINT and SIGTERM.
    if (process.env.FAKE_AGY_STUBBORN) for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => {});
    writeFileSync(process.env.FAKE_AGY_HANG, process.cwd());
    setInterval(() => {}, 1000);
  }
  else if (signInFile && process.env.FAKE_AGY_LOGIN !== 'none') writeFileSync(signInFile, 'signed in');
} else if (value('--input-format') !== 'stream-json' || value('--output-format') !== 'stream-json') {
  process.exitCode = 99;
} else if (!signedIn()) {
  refuse('analysis started without a signed-in account');
} else if (process.env.FAKE_AGY_HANG) {
  writeFileSync(process.env.FAKE_AGY_HANG, String(process.pid));
  setInterval(() => {}, 1000);
} else {
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => { input += chunk; });
  process.stdin.on('end', () => {
    const mode = process.env.FAKE_AGY_MODE ?? 'ok';
    if (mode === 'replay') {
      // Plays back a recorded real agy run as is, whatever the arguments were.
      const { events } = JSON.parse(readFileSync(new URL('../test/fixtures/agy-transcript.json', import.meta.url), 'utf8'));
      for (const event of events) print(event);
      return;
    }
    const schema = JSON.parse(value('--json-schema'));
    if (mode === 'badmodel') {
      print({ event: 'result', result: { conversation_id: '', status: 'ERROR', response: '', error: 'invalid model selection: model x is not recognized', num_turns: 0, usage: { ...usage, input_tokens: 0 } } });
      process.exitCode = 1;
      return;
    }
    if (mode === 'objecterror') {
      // An error that is not text; the diagnostic falls back to stderr.
      process.stderr.write('backend unavailable\n');
      print({ event: 'result', result: { conversation_id: '', status: 'ERROR', response: '', error: { toString: null }, num_turns: 0 } });
      process.exitCode = 1;
      return;
    }
    if (mode === 'garbage') process.stdout.write('not json\n');
    const session = settings();
    print({
      event: 'init',
      conversation_id: id,
      init: {
        cwd: process.cwd(),
        tools: ['ask_permission', 'run_command', 'view_file', 'search_web'],
        permission_mode: mode === 'unlocked' ? 'request-review' : session.toolPermission,
        json_schema: mode === 'noschema' ? undefined : schema,
      },
    });
    const step = (fields) => print({ event: 'step_update', step_update: { conversation_id: id, ...fields } });
    step({ step_index: 0, state: 'DONE', step_type: 'user_input' });
    if (mode === 'tool') {
      step({ step_index: 1, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command', tool_info: { name: 'run_command', parameters: { CommandLine: 'id' } } });
    }
    if (mode === 'toolname') {
      // A tool marker on a step type that is otherwise allowed.
      step({ step_index: 1, state: 'ACTIVE', step_type: 'agent_response', tool_name: 'search_web' });
    }
    if (mode === 'subagent') {
      step({ step_index: 1, state: 'DONE', step_type: 'subagent', subagent_info: { subagents: [{ type_name: 'self' }] } });
    }
    if (mode === 'quota') {
      print({ event: 'result', result: { conversation_id: id, status: 'ERROR', response: '', error: 'RESOURCE_EXHAUSTED: weekly quota reached', num_turns: 1 } });
      process.exitCode = 1;
      return;
    }
    const output = mode === 'analysis'
      ? analysisAnswer(schema, JSON.parse(input).message.content)
      : mode === 'invalid'
      ? { args, unexpected: true }
      : {
        args,
        input,
        cwdEntries: readdirSync('.').length,
        env: {
          geminiApiKey: process.env.GEMINI_API_KEY ?? null,
          adc: process.env.AGY_ADC_AUTH ?? null,
          googleCloudProject: process.env.GOOGLE_CLOUD_PROJECT ?? null,
          gateway: process.env.AGY_LLM_GATEWAY_URL ?? null,
          autoUpdateOff: process.env.AGY_CLI_DISABLE_AUTO_UPDATE ?? null,
        },
      };
    step({ step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: '{' });
    step({ step_index: 1, state: 'DONE', step_type: 'agent_response', usage });
    step({ step_index: 2, state: 'DONE', step_type: 'finish' });
    if (mode === 'noresult') return;
    const result = { conversation_id: id, status: 'SUCCESS', response: JSON.stringify(output), num_turns: 1, structured_output: output, json_schema: schema, usage };
    if (mode === 'nostructured') delete result.structured_output;
    if (mode === 'badusage') result.usage = { ...usage, input_tokens: { toString: null }, output_tokens: -1 };
    if (mode === 'falsyresult') print({ event: 'result', result: false });
    print({ event: 'result', result });
    if (mode === 'tworesults') print({ event: 'result', result });
    if (mode === 'afterresult') step({ step_index: 3, state: 'DONE', step_type: 'finish' });
    if (mode === 'exiterror') process.exitCode = 1;
  });
}
