import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const workflow = (name) => readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), 'utf8');

/** The lines of one top-level job, up to the next job. */
function job(text, name) {
  const lines = text.split(/\r?\n/);
  const start = lines.indexOf(`  ${name}:`);
  assert.notEqual(start, -1, `job ${name}`);
  const end = lines.findIndex((line, i) => i > start && /^ {2}\S/.test(line));
  return lines.slice(start + 1, end === -1 ? undefined : end);
}

// What decides the toolchain: the pinned actions and the setup-node inputs.
const toolchain = (lines) => lines
  .map((line) => line.trim())
  .filter((line) => /^- uses: |^(node-version|registry-url|package-manager-cache): /.test(line));

test('the release-toolchain check runs the same actions and Node as the publish job', () => {
  const publish = toolchain(job(workflow('publish.yaml'), 'publish'));
  assert.ok(publish.some((line) => line.startsWith('node-version: ')), 'the publish job sets a Node version');
  assert.deepEqual(toolchain(job(workflow('test.yml'), 'release-toolchain')), publish);
});

test('the release-toolchain check cannot publish', () => {
  const check = job(workflow('test.yml'), 'release-toolchain').join('\n');
  assert.doesNotMatch(check, /id-token|npm publish|permissions:/);
  assert.match(workflow('test.yml'), /^permissions:\r?\n {2}contents: read\r?$/m);
});
