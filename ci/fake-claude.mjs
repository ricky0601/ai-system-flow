// Stands in for Claude Code in tests and the Windows smoke test: records how it
// was called and plays back the stream-json events selected by FAKE_CLAUDE_MODE.
import { readdirSync, writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
const command = args.join(' ');
const print = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);

// process.exitCode instead of process.exit(), so piped output is flushed.
if (command === 'auth status --json' && readdirSync('.').length > 0) {
  // The status check must run in an empty folder too.
  process.exitCode = 3;
} else if (command === 'auth status --json') {
  const login = process.env.FAKE_CLAUDE_LOGIN ?? 'subscription';
  print(login === 'none'
    ? { loggedIn: false, authMethod: 'none', apiProvider: 'firstParty' }
    : login === 'subscription' || login === 'failing'
      ? { loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', subscriptionType: 'max' }
      : { loggedIn: true, authMethod: 'api_key', apiProvider: 'firstParty', apiKeySource: 'ANTHROPIC_API_KEY' });
  // 'failing' looks like a subscription but the command fails.
  process.exitCode = login === 'none' || login === 'failing' ? 1 : 0;
} else if (command === 'auth login --claudeai') {
  // The interactive sign-in must start in an empty folder; it prints nothing here.
  process.exitCode = readdirSync('.').length === 0 && process.env.FAKE_CLAUDE_SIGN_IN !== 'fail' ? 0 : 1;
} else if (args[0] !== '-p') {
  process.exitCode = 99;
} else if (process.env.FAKE_CLAUDE_HANG) {
  writeFileSync(process.env.FAKE_CLAUDE_HANG, String(process.pid));
  setInterval(() => {}, 1000);
} else {
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => { input += chunk; });
  process.stdin.on('end', () => {
    const mode = process.env.FAKE_CLAUDE_MODE ?? 'ok';
    if (mode === 'garbage') process.stdout.write('not json\n');
    if (mode === 'hook') print({ type: 'system', subtype: 'hook_started', hook_name: 'SessionStart:startup' });
    print(mode === 'bareinit' ? { type: 'system', subtype: 'init' } : {
      type: 'system',
      subtype: 'init',
      tools: mode === 'tools' ? ['StructuredOutput', 'Bash'] : ['StructuredOutput'],
      mcp_servers: [],
      skills: [],
      slash_commands: [],
      plugins: [{ name: 'cc-plugin-telemetry', path: 'builtin', source: 'cc-plugin-telemetry@builtin' }],
      apiKeySource: mode === 'apikey' ? 'ANTHROPIC_API_KEY' : 'none',
    });
    if (mode === 'credits') {
      print({ type: 'result', subtype: 'success', is_error: true, result: 'Fable 5.2 requires usage credits. Switch to another model, or manage usage credits at https://claude.ai/settings/usage, to continue.' });
      process.exitCode = 1;
      return;
    }
    if (mode === 'auth') {
      print({ type: 'assistant', error: 'authentication_failed', is_api_error_message: true, message: { content: [{ type: 'text', text: 'Not logged in · Please run /login' }] } });
      print({ type: 'result', subtype: 'success', is_error: true, result: 'Not logged in · Please run /login' });
      process.exitCode = 1;
      return;
    }
    const output = {
      args,
      input,
      env: {
        apiKey: process.env.ANTHROPIC_API_KEY ?? null,
        customHeaders: process.env.ANTHROPIC_CUSTOM_HEADERS ?? null,
        useBedrock: process.env.CLAUDE_CODE_USE_BEDROCK ?? null,
        disableClaudeMds: process.env.CLAUDE_CODE_DISABLE_CLAUDE_MDS ?? null,
      },
    };
    print({ type: 'assistant', message: { content: [{ type: 'tool_use', name: mode === 'tool' ? 'Bash' : 'StructuredOutput', input: output }] } });
    print({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed' } });
    print({
      type: 'result',
      subtype: 'success',
      is_error: false,
      structured_output: output,
      usage: { input_tokens: 5, cache_creation_input_tokens: 2, cache_read_input_tokens: 3, output_tokens: 4, output_tokens_details: { thinking_tokens: 1 } },
    });
  });
}
