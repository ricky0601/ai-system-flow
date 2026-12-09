// Stands in for the Antigravity CLI (agy) in tests and the Windows smoke test:
// records how it was called and plays back the stream-json events selected by
// FAKE_AGY_MODE. The shapes follow real agy 1.5.27 output.
import { writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
const print = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);
const value = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const id = 'c3b66b04-872b-4fbe-a3a4-058a026ef20a';
const usage = { input_tokens: 10, output_tokens: 4, thinking_tokens: 1, cache_read_tokens: 3, total_tokens: 14 };

// process.exitCode instead of process.exit(), so piped output is flushed.
if (args[0] === '-p' && args[1] === '/usage') {
  const login = process.env.FAKE_AGY_LOGIN ?? 'google';
  if (login === 'google') {
    print({ conversation_id: '', status: 'SUCCESS', response: 'Gemini Models\tWeekly Limit Remaining\t100%\n', num_turns: 0, command: { name: 'usage', data: { groups: [] } }, settings: value('--settings') });
  } else {
    process.stderr.write('Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.\n');
    process.exitCode = 1;
  }
} else if (args.length === 0) {
  process.exitCode = 0;
} else if (value('--input-format') !== 'stream-json') {
  process.exitCode = 99;
} else if (process.env.FAKE_AGY_HANG) {
  writeFileSync(process.env.FAKE_AGY_HANG, String(process.pid));
  setInterval(() => {}, 1000);
} else {
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => { input += chunk; });
  process.stdin.on('end', () => {
    const mode = process.env.FAKE_AGY_MODE ?? 'ok';
    const schema = JSON.parse(value('--json-schema'));
    if (mode === 'badmodel') {
      print({ event: 'result', result: { conversation_id: '', status: 'ERROR', response: '', error: 'invalid model selection: model x is not recognized', num_turns: 0, usage: { ...usage, input_tokens: 0 } } });
      process.exitCode = 1;
      return;
    }
    if (mode === 'garbage') process.stdout.write('not json\n');
    const settings = JSON.parse(value('--settings'));
    print({
      event: 'init',
      conversation_id: id,
      init: {
        cwd: process.cwd(),
        tools: ['ask_permission', 'run_command', 'view_file', 'search_web'],
        permission_mode: mode === 'unlocked' ? 'request-review' : settings.toolPermission,
        json_schema: mode === 'noschema' ? undefined : schema,
      },
    });
    const step = (fields) => print({ event: 'step_update', step_update: { conversation_id: id, ...fields } });
    step({ step_index: 0, state: 'DONE', step_type: 'user_input' });
    if (mode === 'tool') {
      step({ step_index: 1, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command', tool_info: { name: 'run_command', parameters: { CommandLine: 'id' } } });
    }
    if (mode === 'subagent') {
      step({ step_index: 1, state: 'DONE', step_type: 'subagent', subagent_info: { subagents: [{ type_name: 'self' }] } });
    }
    if (mode === 'quota') {
      print({ event: 'result', result: { conversation_id: id, status: 'ERROR', response: '', error: 'RESOURCE_EXHAUSTED: weekly quota reached', num_turns: 1 } });
      process.exitCode = 1;
      return;
    }
    const output = mode === 'invalid'
      ? { args, unexpected: true }
      : {
        args,
        input,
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
    const result = { conversation_id: id, status: 'SUCCESS', response: JSON.stringify(output), num_turns: 1, structured_output: output, json_schema: schema, usage };
    print({ event: 'result', result });
    if (mode === 'tworesults') print({ event: 'result', result });
  });
}
