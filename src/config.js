import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { AGENTS, DEFAULT_AGENT, SUPPORTED_AGENTS } from './agents/index.js';

export { SUPPORTED_AGENTS };
export const CONFIG_FILE = 'ai-system-flow.config.json';
export const OUTPUT_DIR = '.ai-system-flow';
export const SUPPORTED_LANGUAGES = Object.freeze(['en', 'ko']);
const AGENT_PROBLEM = `"agent" must be one of: ${SUPPORTED_AGENTS.join(', ')}.`;
// Region or upper-case forms people commonly write, mapped to a language code.
const LANGUAGE_ALIASES = { kr: 'ko', 'ko-kr': 'ko', us: 'en', 'en-us': 'en', 'en-gb': 'en', gb: 'en' };

export function normalizeLanguage(value) {
  if (typeof value !== 'string') return null;
  const key = value.trim().toLowerCase().replace('_', '-');
  const code = LANGUAGE_ALIASES[key] ?? key;
  return SUPPORTED_LANGUAGES.includes(code) ? code : null;
}

export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
  }
}

export function defaultConfig() {
  return {
    agent: DEFAULT_AGENT,
    model: null,
    language: 'en',
    include: ['.'],
    exclude: [
      // Dependencies, lockfiles, build output, and caches
      'node_modules', '.venv', 'venv', '__pycache__', 'dist', 'build', 'out', 'coverage', 'target', 'vendor', 'Pods',
      '.next', '.nuxt', '.output', '.svelte-kit', '.vercel', '.angular', '.expo', '.turbo', '.cache', '.parcel-cache',
      '.gradle', '.dart_tool', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.tox', '*.egg-info', '.terraform', 'storybook-static',
      '*.lock', 'package-lock.json', 'pnpm-lock.yaml', 'go.sum', 'packages.lock.json',
      '*.min.js', '*.min.css', '*.map',
      // Generated code
      '__generated__', '*.generated.*', '*.g.dart', '*.pb.go', '*_pb2.py', '*.Designer.cs', '*.designer.cs', '*ModelSnapshot.cs', '*.pbxproj',
      // Tests: they verify behavior but are not part of the runtime flow
      '*.test.*', '*.spec.*', '*_test.go', 'test_*.py', '*Test.java', '*Tests.cs', '*.Tests.cs', '*.cy.*',
      '__tests__', '__mocks__', '__fixtures__', '__snapshots__', '*.snap',
      'test', 'tests', 'e2e', 'cypress',
      // Docs and assets: they can describe plans that differ from the code
      'docs', 'LICENSE*', 'CHANGELOG*', '*.svg',
      // Styling, translations, UI catalogs, and engine metadata carry no runtime flow
      '*.css', '*.scss', '*.sass', '*.less', '*.styl', '*.po', '*.pot', '*.stories.*', '.storybook', '*.meta',
      // Instructions written for AI agents could steer the analysis
      'AGENTS.md', 'CLAUDE.md', 'GEMINI.md', 'copilot-instructions.md', '.cursor', '.claude', '.windsurf',
      // Lint, format, and repository housekeeping
      '.eslintrc*', 'eslint.config.*', '.prettierrc*', 'prettier.config.*', '.stylelintrc*', '.editorconfig',
      '.husky', '.changeset', 'renovate.json', 'ISSUE_TEMPLATE', 'PULL_REQUEST_TEMPLATE*', 'CODEOWNERS',
    ],
    respectGitignore: true,
    limits: { maxFileBytes: 100_000, maxTotalBytes: 3_000_000 },
    port: 4317,
  };
}

export async function writeDefaultConfig(root) {
  const file = path.join(root, CONFIG_FILE);
  try {
    await writeFile(file, `${JSON.stringify(defaultConfig(), null, 2)}\n`, { flag: 'wx' });
  } catch (error) {
    if (error.code === 'EEXIST') throw new ConfigError(`${CONFIG_FILE} already exists.`);
    throw error;
  }
  return file;
}

export async function loadConfig(root) {
  const data = await readConfigFile(root);
  if (data === undefined) throw new ConfigError(`${CONFIG_FILE} not found. Run "ai-system-flow init" first.`);
  return validateConfig(data);
}

/**
 * The configured agent, for "agent login" and "agent status": they need no
 * other setting, so the rest of the config is not validated. Without a config
 * file this is the default agent.
 */
export async function loadAgentSetting(root) {
  const data = await readConfigFile(root);
  if (data === undefined) return DEFAULT_AGENT;
  if (!isPlainObject(data)) throw new ConfigError(`${CONFIG_FILE} must contain a JSON object.`);
  const agent = data.agent ?? DEFAULT_AGENT;
  if (!SUPPORTED_AGENTS.includes(agent)) throw new ConfigError(`Invalid ${CONFIG_FILE}:\n- ${AGENT_PROBLEM}`);
  return agent;
}

/** The parsed config file, or undefined when there is none. */
async function readConfigFile(root) {
  let raw;
  try {
    raw = await readFile(path.join(root, CONFIG_FILE), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new ConfigError(`${CONFIG_FILE} is not valid JSON: ${error.message}`);
  }
}

export function validateConfig(data) {
  if (!isPlainObject(data)) throw new ConfigError(`${CONFIG_FILE} must contain a JSON object.`);
  const defaults = defaultConfig();
  const errors = [];

  for (const key of Object.keys(data)) {
    if (!(key in defaults)) errors.push(`Unknown option "${key}".`);
  }

  const agent = data.agent ?? defaults.agent;
  if (!SUPPORTED_AGENTS.includes(agent)) errors.push(AGENT_PROBLEM);

  // Starting with a letter or digit keeps a model name from being read as a CLI flag.
  const model = data.model ?? defaults.model;
  if (model !== null && (typeof model !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:\[\]-]{0,99}$/.test(model))) {
    errors.push('"model" must be null or a model name such as "sonnet" or "opus".');
  } else if (model !== null && SUPPORTED_AGENTS.includes(agent) && !AGENTS[agent].defaultModel) {
    errors.push(`"model" is not supported for ${AGENTS[agent].label} yet; leave it null.`);
  }

  const language = normalizeLanguage(data.language ?? defaults.language);
  if (!language) errors.push(`"language" must be one of: ${SUPPORTED_LANGUAGES.join(', ')}.`);

  const include = data.include ?? defaults.include;
  if (!isStringArray(include) || include.length === 0) {
    errors.push('"include" must be a non-empty array of relative folder or file paths.');
  } else {
    for (const entry of include) {
      const problem = relativePathProblem(entry);
      if (problem) errors.push(`"include" entry "${entry}" ${problem}.`);
    }
  }

  const exclude = data.exclude ?? defaults.exclude;
  if (!isStringArray(exclude)) {
    errors.push('"exclude" must be an array of names or relative paths.');
  } else {
    for (const entry of exclude) {
      const problem = relativePathProblem(entry);
      if (problem) errors.push(`"exclude" entry "${entry}" ${problem}.`);
    }
  }

  const limits = { ...defaults.limits };
  if (data.limits !== undefined) {
    if (!isPlainObject(data.limits)) {
      errors.push('"limits" must be an object.');
    } else {
      for (const [key, value] of Object.entries(data.limits)) {
        if (!(key in limits)) errors.push(`Unknown option "limits.${key}".`);
        else if (!Number.isSafeInteger(value) || value <= 0) errors.push(`"limits.${key}" must be a positive integer.`);
        else limits[key] = value;
      }
    }
  }

  const respectGitignore = data.respectGitignore ?? defaults.respectGitignore;
  if (typeof respectGitignore !== 'boolean') errors.push('"respectGitignore" must be true or false.');

  const port = data.port ?? defaults.port;
  if (!Number.isInteger(port) || port < 1 || port > 65535) errors.push('"port" must be an integer between 1 and 65535.');

  if (errors.length) throw new ConfigError(`Invalid ${CONFIG_FILE}:\n- ${errors.join('\n- ')}`);

  return {
    agent,
    model,
    language,
    include: [...new Set(include.map(normalizeRelativePath))],
    exclude: exclude.map(normalizeRelativePath),
    limits,
    respectGitignore,
    port,
  };
}

export function normalizeRelativePath(value) {
  return value.trim().replaceAll('\\', '/').replace(/^(\.\/)+/, '').replace(/\/+$/, '') || '.';
}

function relativePathProblem(value) {
  const normalized = normalizeRelativePath(value);
  if (path.posix.isAbsolute(normalized) || /^[A-Za-z]:/.test(normalized)) return 'must be relative to the project folder';
  if (normalized.split('/').includes('..')) return 'must stay inside the project folder';
  return null;
}

function isStringArray(value) {
  return Array.isArray(value) && value.every((item) => typeof item === 'string' && item.trim() !== '');
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
