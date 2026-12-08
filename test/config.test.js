import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { AGENTS, DEFAULT_AGENT, SUPPORTED_AGENTS as REGISTERED_AGENTS } from '../src/agents/index.js';
import { createCodexRunner, loginCodex, requireChatGptLogin } from '../src/agents/codex.js';
import { CONFIG_FILE, ConfigError, SUPPORTED_AGENTS, defaultConfig, loadConfig, validateConfig, writeDefaultConfig } from '../src/config.js';
import { tempDir } from './helpers.js';

test('config accepts the agents in the registry, with Codex as the default', () => {
  assert.equal(DEFAULT_AGENT, 'codex');
  assert.equal(defaultConfig().agent, DEFAULT_AGENT);
  assert.equal(SUPPORTED_AGENTS, REGISTERED_AGENTS);
  assert.deepEqual(SUPPORTED_AGENTS, ['codex', 'claude']);
  assert.equal(validateConfig({ agent: 'claude' }).agent, 'claude');
  assert.equal(defaultConfig().model, null);
  assert.deepEqual(Object.keys(AGENTS), SUPPORTED_AGENTS);
  assert.equal(AGENTS.codex.login, loginCodex);
  assert.equal(AGENTS.codex.requireLogin, requireChatGptLogin);
  assert.equal(AGENTS.codex.createRunner, createCodexRunner);
});

test('default config is valid and round-trips through init', async () => {
  const dir = await tempDir();
  await writeDefaultConfig(dir);
  assert.deepEqual(await loadConfig(dir), validateConfig(defaultConfig()));
  await assert.rejects(writeDefaultConfig(dir), /already exists/);
  assert.match(await readFile(path.join(dir, CONFIG_FILE), 'utf8'), /"include"/);
});

test('rejects paths outside the project, unknown keys, and unsupported agents', () => {
  const cases = [
    [{ include: ['/etc'] }, /must be relative/],
    [{ include: ['C:\\Users'] }, /must be relative/],
    [{ include: ['src/../../x'] }, /stay inside/],
    [{ exclude: ['../x'] }, /stay inside/],
    [{ include: [] }, /non-empty/],
    [{ agent: 'other' }, /"agent" must be one of/],
    [{ port: 0 }, /"port"/],
    [{ limits: { maxFileBytes: -1 } }, /positive integer/],
    [{ limits: { other: 1 } }, /limits.other/],
    [{ folders: ['.'] }, /Unknown option "folders"/],
    [{ respectGitignore: 'yes' }, /respectGitignore/],
  ];
  for (const [input, pattern] of cases) {
    assert.throws(() => validateConfig(input), (error) => error instanceof ConfigError && pattern.test(error.message), JSON.stringify(input));
  }
});

test('accepts language codes and common region forms', () => {
  for (const [input, expected] of [['ko', 'ko'], ['KR', 'ko'], ['ko-KR', 'ko'], ['ko_KR', 'ko'], ['en', 'en'], ['US', 'en'], ['en-US', 'en']]) {
    assert.equal(validateConfig({ language: input }).language, expected, input);
  }
  assert.equal(validateConfig({}).language, 'en');
  assert.throws(() => validateConfig({ language: 'ja' }), /"language" must be one of: en, ko/);
});

test('normalizes include and exclude paths', () => {
  const config = validateConfig({ include: ['./src/', 'src', 'lib\\core'], exclude: ['./tmp/'] });
  assert.deepEqual(config.include, ['src', 'lib/core']);
  assert.deepEqual(config.exclude, ['tmp']);
});

test('accepts a model name for Claude Code only, never one that reads as a flag', () => {
  for (const model of ['sonnet', 'opus', 'sonnet[1m]', 'claude-sonnet-5', null]) {
    assert.equal(validateConfig({ agent: 'claude', model }).model, model);
  }
  for (const model of ['--dangerously-skip-permissions', '-p', '', 'two words', 5, ['opus']]) {
    assert.throws(() => validateConfig({ agent: 'claude', model }), /"model" must be null or a model name/, JSON.stringify(model));
  }
  assert.throws(() => validateConfig({ model: 'gpt-5' }), /"model" is not supported for Codex yet/);
  // An invalid agent is reported as such, even when it cannot be used as a lookup key.
  assert.throws(() => validateConfig({ agent: { toString: 0 }, model: 'opus' }), /"agent" must be one of/);
});
