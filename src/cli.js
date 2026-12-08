import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createCodexRunner, getCodexLoginStatus, loginCodex, requireChatGptLogin } from './agents/codex.js';
import { analyzeProject, ANALYSIS_VERSION, formatDuration } from './analyze.js';
import { createFileCache } from './cache.js';
import { CONFIG_FILE, loadConfig, OUTPUT_DIR, writeDefaultConfig } from './config.js';
import { scanProject } from './scan.js';
import { startServer } from './server.js';

export const HELP = `Usage: ai-system-flow <command> [options]

Commands:
  init           Create ${CONFIG_FILE} in the current folder
  agent login    Sign in to Codex with your ChatGPT account
  agent status   Show the Codex login status
  start          Analyze the project with your agent and open the web view

Options:
  agent login --device-auth   Use device code login (remote or headless machines)
  start --reuse               Show the last saved analysis without re-analyzing
  start --fresh               Re-analyze every file instead of reusing cached results
  start --no-open             Do not open the browser automatically
  -h, --help                  Show this help
  -v, --version               Show the version`;

class UsageError extends Error {}

const COMMANDS = {
  init: { flags: [], run: init },
  'agent login': { flags: ['--device-auth'], run: agentLogin },
  'agent status': { flags: [], run: agentStatus },
  start: { flags: ['--reuse', '--fresh', '--no-open'], run: start },
};

export async function main(argv, { cwd = process.cwd(), out = console.log, err = console.error } = {}) {
  try {
    if (argv.length === 0 || (argv.length === 1 && ['-h', '--help'].includes(argv[0]))) {
      out(HELP);
      return 0;
    }
    if (argv.length === 1 && ['-v', '--version'].includes(argv[0])) {
      const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
      out(pkg.version);
      return 0;
    }
    const name = argv[0] === 'agent' ? `agent ${argv[1] ?? ''}`.trim() : argv[0];
    const command = COMMANDS[name];
    if (!command) throw new UsageError(`Unknown command "${name}".`);
    const flags = new Set(argv.slice(name.split(' ').length));
    for (const flag of flags) {
      if (!command.flags.includes(flag)) throw new UsageError(`Unknown option "${flag}" for "${name}".`);
    }
    return await command.run({ cwd, flags, out });
  } catch (error) {
    if (error instanceof UsageError) {
      err(`${error.message} Run "ai-system-flow --help" for usage.`);
      return 1;
    }
    err(`Error: ${error.message}`);
    return 1;
  }
}

async function init({ cwd, out }) {
  await writeDefaultConfig(cwd);
  out(`Created ${CONFIG_FILE}.`);
  out('Next steps:');
  out('  1. Edit "include" and "exclude" to choose which folders are read.');
  out('  2. Run "ai-system-flow agent login" to sign in to Codex with ChatGPT.');
  out('  3. Run "ai-system-flow start".');
  out(`Tip: add ${OUTPUT_DIR}/ to .gitignore.`);
  return 0;
}

async function agentLogin({ flags, out }) {
  await loginCodex({ deviceAuth: flags.has('--device-auth') });
  await requireChatGptLogin();
  out('Codex is logged in with ChatGPT.');
  return 0;
}

async function agentStatus({ out }) {
  const status = await getCodexLoginStatus();
  if (!status.loggedIn) {
    out('Codex: not logged in. Run "ai-system-flow agent login".');
    return 1;
  }
  out(status.method === 'chatgpt' ? 'Codex: logged in with ChatGPT.' : 'Codex: logged in, but not with ChatGPT. Run "ai-system-flow agent login".');
  return status.method === 'chatgpt' ? 0 : 1;
}

/** Scans the folder, analyzes it with the agent, and saves .ai-system-flow/analysis.json. */
export async function analyzeAndSave({ cwd, config, out, fresh = false, runAgent }) {
  const outputDir = path.join(cwd, OUTPUT_DIR);
  out('Reading project files...');
  const scan = await scanProject(cwd, config);
  out(`Read ${scan.totals.files} file(s) (${formatBytes(scan.totals.bytes)}), skipped ${scan.totals.skipped}.${scan.redactions ? ` Redacted ${scan.redactions} secret-like value(s).` : ''}`);
  out('Sending the file contents to Codex with your ChatGPT account. Codex processes them in the cloud.');
  const cache = createFileCache(path.join(outputDir, 'cache'), { read: !fresh });
  let previous = null;
  try {
    previous = JSON.parse(await readFile(path.join(outputDir, 'analysis.json'), 'utf8'));
  } catch {
    // First run or unreadable file: analyze without continuity hints.
  }
  const analysis = await analyzeProject({ scan, runAgent, cache, previous, language: config.language, onProgress: out, projectName: path.basename(scan.root) });
  await cache.prune();
  await mkdir(outputDir, { recursive: true });
  await writeFile(path.join(outputDir, 'analysis.json'), `${JSON.stringify(analysis, null, 2)}\n`);

  const { metrics } = analysis;
  const tokens = (n) => n.toLocaleString('en-US');
  out(`Finished in ${formatDuration(metrics.durationMs)}: ${metrics.agentCalls} agent call(s), ${metrics.reusedCalls} reused from cache.`);
  out(`Tokens: ${tokens(metrics.usage.inputTokens)} input (${tokens(metrics.usage.cachedInputTokens)} cached), ${tokens(metrics.usage.outputTokens)} output.`);
  out(`Saved ${path.join(OUTPUT_DIR, 'analysis.json')}.`);
  for (const warning of analysis.warnings) out(`Warning: ${warning}`);
  return analysis;
}

async function start({ cwd, flags, out }) {
  const config = await loadConfig(cwd);
  const outputFile = path.join(cwd, OUTPUT_DIR, 'analysis.json');
  let analysis;

  if (flags.has('--reuse')) {
    try {
      analysis = JSON.parse(await readFile(outputFile, 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') throw new Error('No saved analysis found. Run "ai-system-flow start" without --reuse first.');
      throw error;
    }
    if (analysis?.version !== ANALYSIS_VERSION) throw new Error('The saved analysis was created by another ai-system-flow version. Run "ai-system-flow start" without --reuse.');
    const savedLanguage = analysis.language ?? 'en';
    if (savedLanguage !== config.language) {
      out(`Note: the saved analysis is in "${savedLanguage}" but "language" is "${config.language}". Run "ai-system-flow start" without --reuse to regenerate it; only the final synthesis step runs again.`);
    }
  } else {
    if (flags.has('--fresh') && flags.has('--reuse')) throw new UsageError('Use either --reuse or --fresh, not both.');
    await requireChatGptLogin();
    analysis = await analyzeAndSave({ cwd, config, out, fresh: flags.has('--fresh'), runAgent: createCodexRunner() });
  }

  let server;
  try {
    server = await startServer({ analysis, port: config.port });
  } catch (error) {
    if (error.code === 'EADDRINUSE') throw new Error(`Port ${config.port} is already in use. Change "port" in ${CONFIG_FILE}.`);
    throw error;
  }
  out(`ai-system-flow is running at ${server.url} (press Ctrl+C to stop)`);
  if (!flags.has('--no-open')) openBrowser(server.url);
  return 0;
}

function openBrowser(url) {
  const [command, args] =
    process.platform === 'darwin' ? ['open', [url]]
    : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]]
    : ['xdg-open', [url]];
  const child = spawn(command, args, { stdio: 'ignore', detached: true });
  child.on('error', () => {});
  child.unref();
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
