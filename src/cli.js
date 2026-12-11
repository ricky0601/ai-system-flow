import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AGENTS } from './agents/index.js';
import { agentEnv, AgentInterruptedError } from './agents/process.js';
import { isExecutableFile, resolveOnPath, windowsSystemProgram } from './agents/resolve.js';
import { analyzeProject, ANALYSIS_VERSION, formatDuration } from './analyze.js';
import { createFileCache } from './cache.js';
import { CONFIG_FILE, loadAgentSetting, loadConfig, OUTPUT_DIR, writeDefaultConfig } from './config.js';
import { scanProject } from './scan.js';
import { startServer } from './server.js';
import { checkForUpdate, updateNotice } from './update.js';

export const HELP = `Usage: ai-system-flow <command> [options]

Commands:
  init           Create ${CONFIG_FILE} in the current folder
  agent status   Show the login status of the agent set in ${CONFIG_FILE} (Codex if there is none)
  agent login    Start the agent's own sign-in, if agent status says it is needed
  start          Analyze the project with your agent and open the web view

Options:
  agent login --device-auth   Sign in with a device code (Codex only; remote or headless machines)
  start --reuse               Show the last saved analysis without re-analyzing
  start --fresh               Re-analyze every file instead of reusing cached results
  start --no-open             Do not open the browser automatically
  -h, --help                  Show this help
  -v, --version               Show the version`;

class UsageError extends Error {}

const COMMANDS = {
  init: { flags: [], run: init },
  'agent status': { flags: [], run: agentStatus },
  'agent login': { flags: ['--device-auth'], run: agentLogin },
  start: { flags: ['--reuse', '--fresh', '--no-open'], run: start },
};

/** checkUpdate({ current }) resolves with a newer version or null; replaced in tests. */
export async function main(argv, { cwd = process.cwd(), out = console.log, err = console.error, checkUpdate = checkForUpdate } = {}) {
  let update = null;
  // Started by "start" alongside its work; the notice comes last, after the
  // web view's address or the error that ended the run.
  // Never awaited by start, and no failure of it reaches start.
  const startUpdateCheck = () => {
    update = packageVersion()
      .then(async (current) => {
        const latest = await checkUpdate({ current });
        return latest && updateNotice(latest, current);
      })
      .catch(() => null);
  };
  const code = await runCommand(argv, { cwd, out, err, startUpdateCheck });
  const notice = await update;
  if (notice) out(notice);
  return code;
}

async function packageVersion() {
  return JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version;
}

async function runCommand(argv, { cwd, out, err, startUpdateCheck }) {
  try {
    if (argv.length === 0 || (argv.length === 1 && ['-h', '--help'].includes(argv[0]))) {
      out(HELP);
      return 0;
    }
    if (argv.length === 1 && ['-v', '--version'].includes(argv[0])) {
      out(await packageVersion());
      return 0;
    }
    const name = argv[0] === 'agent' ? `agent ${argv[1] ?? ''}`.trim() : argv[0];
    const command = COMMANDS[name];
    if (!command) throw new UsageError(`Unknown command "${name}".`);
    const flags = new Set(argv.slice(name.split(' ').length));
    for (const flag of flags) {
      if (!command.flags.includes(flag)) throw new UsageError(`Unknown option "${flag}" for "${name}".`);
    }
    return await command.run({ cwd, flags, out, startUpdateCheck });
  } catch (error) {
    if (error instanceof UsageError) {
      err(`${error.message} Run "ai-system-flow --help" for usage.`);
      return 1;
    }
    err(`Error: ${error.message}`);
    return error instanceof AgentInterruptedError ? error.exitCode : 1;
  }
}

async function init({ cwd, out }) {
  await writeDefaultConfig(cwd);
  out(`Created ${CONFIG_FILE}.`);
  out('Next steps:');
  out('  1. Edit "include" and "exclude" to choose which folders are read.');
  out('  2. Set "agent" to "codex", "claude", or "antigravity", and run "ai-system-flow agent status". If it is not signed in, "ai-system-flow agent login" starts the agent\'s own sign-in.');
  out('  3. Run "ai-system-flow start".');
  out(`Tip: add ${OUTPUT_DIR}/ to .gitignore.`);
  return 0;
}

/** The model the agent runs with: the configured one, else the agent's default (none for Codex). */
function effectiveModel(config) {
  return config.model ?? AGENTS[config.agent].defaultModel ?? undefined;
}

/** The agent from the project config, or the default when there is no config yet. */
async function selectedAgent(cwd) {
  return AGENTS[await loadAgentSetting(cwd)];
}

async function agentStatus({ cwd, out }) {
  const agent = await selectedAgent(cwd);
  const { ready, message } = await agent.getLoginStatus({ command: agent.resolveCommand({ projectRoot: cwd }) });
  out(message);
  return ready ? 0 : 1;
}

/**
 * Starts the agent's own sign-in, unless it is already signed in with the
 * required account: agy, for one, starts a new sign-in every time.
 */
async function agentLogin({ cwd, flags, out }) {
  const agent = await selectedAgent(cwd);
  if (flags.has('--device-auth') && !agent.supportsDeviceAuth) throw new UsageError(`"--device-auth" is not available for ${agent.label}.`);
  // Found once: the sign-in and both checks use the same executable.
  const command = agent.resolveCommand({ projectRoot: cwd });
  const before = await agent.getLoginStatus({ command });
  if (before.ready) {
    out(before.message);
    return 0;
  }
  await agent.login({ deviceAuth: flags.has('--device-auth'), command });
  const { ready, message } = await agent.getLoginStatus({ command });
  out(message);
  return ready ? 0 : 1;
}

/** Scans the folder, analyzes it with the agent, and saves .ai-system-flow/analysis.json. */
export async function analyzeAndSave({ cwd, config, out, fresh = false, runAgent }) {
  const agent = AGENTS[config.agent];
  const outputDir = path.join(cwd, OUTPUT_DIR);
  out('Reading project files...');
  const scan = await scanProject(cwd, config);
  out(`Read ${scan.totals.files} file(s) (${formatBytes(scan.totals.bytes)}), skipped ${scan.totals.skipped}.${scan.redactions ? ` Redacted ${scan.redactions} secret-like value(s).` : ''}`);
  out(agent.dataNotice);
  const cache = createFileCache(path.join(outputDir, 'cache'), { read: !fresh });
  let previous = null;
  try {
    previous = JSON.parse(await readFile(path.join(outputDir, 'analysis.json'), 'utf8'));
  } catch {
    // First run or unreadable file: analyze without continuity hints.
  }
  const analysis = await analyzeProject({ scan, runAgent, cache, previous, language: config.language, agent: config.agent, model: effectiveModel(config), onProgress: out, projectName: path.basename(scan.root) });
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

async function start({ cwd, flags, out, startUpdateCheck }) {
  startUpdateCheck();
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
      out(`Note: the saved analysis is in "${savedLanguage}" but "language" is "${config.language}". Run "ai-system-flow start" without --reuse to regenerate it; if the extracted facts are still cached, only the final synthesis step runs again.`);
    }
    const savedAgent = analysis.agent?.type;
    if (savedAgent && savedAgent !== config.agent) {
      out(`Note: the saved analysis was made with "${savedAgent}" but "agent" is "${config.agent}". Run "ai-system-flow start" without --reuse to analyze with ${AGENTS[config.agent].label}.`);
    }
  } else {
    if (flags.has('--fresh') && flags.has('--reuse')) throw new UsageError('Use either --reuse or --fresh, not both.');
    const agent = AGENTS[config.agent];
    // Found once: the sign-in check and every analysis run use the same executable.
    const command = agent.resolveCommand({ projectRoot: cwd });
    await agent.requireLogin({ command });
    analysis = await analyzeAndSave({ cwd, config, out, fresh: flags.has('--fresh'), runAgent: agent.createRunner({ model: effectiveModel(config), command }) });
  }

  let server;
  try {
    server = await startServer({ analysis, port: config.port });
  } catch (error) {
    if (error.code === 'EADDRINUSE') throw new Error(`Port ${config.port} is already in use. Change "port" in ${CONFIG_FILE}.`);
    throw error;
  }
  out(`ai-system-flow is running at ${server.url} (press Ctrl+C to stop)`);
  if (!flags.has('--no-open')) openBrowser(server.url, cwd);
  return 0;
}

/**
 * How to open url in the browser, never with a program from the analyzed
 * project: npx puts its node_modules/.bin first on PATH. macOS and Windows use
 * the system's own program; xdg-open is looked up like an agent CLI and runs
 * with the checked PATH. null when there is no xdg-open outside the project.
 */
export function browserCommand(url, { platform = process.platform, env = process.env, projectRoot, exists = isExecutableFile } = {}) {
  if (platform === 'darwin') return { command: '/usr/bin/open', args: [url], env };
  if (platform === 'win32') return { command: windowsSystemProgram('cmd.exe', env), args: ['/d', '/c', 'start', '', url], env };
  const resolved = resolveOnPath({ platform, env, projectRoot, candidate(dir, p) {
    const file = p.join(dir, 'xdg-open');
    return exists(file) ? { resolved: { command: file, prefixArgs: [], shell: false }, files: [file] } : null;
  } });
  if (!resolved?.command) return null;
  return { command: resolved.command, args: [url], env: agentEnv(env, resolved) };
}

function openBrowser(url, projectRoot) {
  const browser = browserCommand(url, { projectRoot });
  if (!browser) return;
  // Not in the project folder, which Windows and some openers search for programs.
  const child = spawn(browser.command, browser.args, { cwd: os.tmpdir(), env: browser.env, stdio: 'ignore', detached: true });
  child.on('error', () => {});
  child.unref();
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
