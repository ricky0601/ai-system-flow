import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { CONFIG_FILE, ConfigError, defaultConfig, loadConfig, validateConfig, writeDefaultConfig } from '../src/config.js';
import { tempDir } from './helpers.js';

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
