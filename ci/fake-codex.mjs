// Stands in for Codex in the Windows smoke test: records how it was called.
import { existsSync, readdirSync, writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
if (args[0] === 'login') {
  // Only the status check and the device-code sign-in are supported.
  if (args.length === 2 && args[1] === '--device-auth') process.exit(0);
  if (args.length !== 2 || args[1] !== 'status') process.exit(99);
  // The status check must run in an empty folder.
  if (readdirSync('.').length > 0) process.exit(98);
  console.log('Logged in using ChatGPT');
  process.exit(0);
}
if (process.env.FAKE_CODEX_HANG) {
  writeFileSync(process.env.FAKE_CODEX_HANG, String(process.pid));
  setInterval(() => {}, 1000);
} else {
  const output = args[args.indexOf('--output-last-message') + 1];
  const schema = args[args.indexOf('--output-schema') + 1];
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => { input += chunk; });
  process.stdin.on('end', () => {
    writeFileSync(output, JSON.stringify({ args, input, schemaExists: existsSync(schema) }));
    console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 7, output_tokens: 3 } }));
  });
}
