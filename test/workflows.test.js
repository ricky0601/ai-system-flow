import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { tempDir } from './helpers.js';

// A line-based reader for the block-style YAML these two workflows use. Any
// other form (flow mappings, quoted keys) fails the tests instead of being
// skipped.
const workflow = (name) => readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), 'utf8').split(/\r?\n/);
const isComment = (line) => /^\s*#/.test(line);
const indentOf = (line) => line.length - line.trimStart().length;

/** The lines of one top-level job, up to the next job; comment lines never end it. */
function job(lines, name) {
  const start = lines.indexOf(`  ${name}:`);
  assert.notEqual(start, -1, `job ${name}`);
  const end = lines.findIndex((line, i) => i > start && /^ {2}\S/.test(line) && !isComment(line));
  return lines.slice(start + 1, end === -1 ? undefined : end);
}

/** The trimmed entries under the line equal to header, without comments or blank lines. */
function block(lines, header) {
  const start = lines.indexOf(header);
  assert.notEqual(start, -1, header);
  const entries = [];
  for (const line of lines.slice(start + 1)) {
    if (isComment(line) || !line.trim()) continue;
    if (indentOf(line) <= indentOf(header)) break;
    entries.push(line.trim());
  }
  return entries;
}

/** The job's own settings, before its steps. */
const jobSettings = (jobLines) => jobLines.slice(0, jobLines.indexOf('    steps:')).filter((line) => line.trim() && !isComment(line)).map((line) => line.trim());

/**
 * Each step of a job as its trimmed lines, in order, without comments or the
 * list dash. Every step must start with a plain block-style key.
 */
function steps(jobLines) {
  const start = jobLines.indexOf('    steps:');
  assert.notEqual(start, -1, 'steps');
  const result = [];
  for (const line of jobLines.slice(start + 1)) {
    if (isComment(line) || !line.trim()) continue;
    if (indentOf(line) < 6) break;
    if (/^ {6}- /.test(line)) {
      assert.match(line, /^ {6}- [a-z][a-z-]*:( |$)/, `unsupported step form: ${line.trim()}`);
      result.push([]);
    }
    result.at(-1).push(line.trim().replace(/^- /, ''));
  }
  return result;
}

// Keys that let a step or job be skipped or fail without failing the run.
const SKIPS = /^(if|continue-on-error):/;
const withoutName = (step) => step.filter((entry) => !entry.startsWith('name: ')).sort();
const actionSteps = (all) => all.filter((step) => step.some((entry) => entry.startsWith('uses: '))).map(withoutName);

test('the release-toolchain check sets up the same actions and exact Node as the publish job', () => {
  const publish = steps(job(workflow('publish.yaml'), 'publish'));
  const check = steps(job(workflow('test.yml'), 'release-toolchain'));
  const setup = publish.find((step) => step.some((entry) => entry.startsWith('uses: actions/setup-node@')));
  assert.ok(setup?.some((entry) => /^node-version: '\d+\.\d+\.\d+'$/.test(entry)), 'the publish job pins an exact x.y.z Node');
  // Every action step, in order, with all of its inputs, whatever the key order or step name.
  assert.deepEqual(actionSteps(check), actionSteps(publish));
});

test('the release-toolchain check runs exactly its checks after setup, read-only, and cannot be skipped', () => {
  const lines = job(workflow('test.yml'), 'release-toolchain');
  assert.deepEqual(block(lines, '    permissions:'), ['contents: read']);
  assert.deepEqual(block(workflow('test.yml'), 'permissions:'), ['contents: read']);
  assert.equal(jobSettings(lines).some((entry) => SKIPS.test(entry)), false, 'the job has no condition');
  const all = steps(lines);
  assert.equal(all.flat().some((entry) => SKIPS.test(entry)), false, 'no step has a condition or may fail');
  // The commands after the two action steps, as an allowlist: nothing else runs.
  assert.equal(actionSteps(all).length, 2);
  assert.deepEqual(all.slice(2).map(withoutName), [
    [
      'node -e \'const [a, b, c] = process.argv[1].split(".").map(Number); process.exit(a > 11 || (a === 11 && (b > 5 || (b === 5 && c >= 1))) ? 0 : 1)\' "$(npm --version)"',
      'npm --version',
      'run: |',
    ],
    ['run: npm test'],
    ['run: npm pack --dry-run'],
  ]);
});

/** The run script of the named step in release-draft, which must always run and stop the job on failure. */
function versionCheckScript() {
  const lines = job(workflow('publish.yaml'), 'release-draft');
  assert.equal(jobSettings(lines).some((entry) => SKIPS.test(entry)), false, 'release-draft has no condition');
  const start = lines.indexOf('      - name: Check the version');
  assert.notEqual(start, -1, 'the Check the version step');
  const next = lines.findIndex((line, i) => i > start && /^ {6}- /.test(line));
  const step = lines.slice(start, next === -1 ? undefined : next);
  assert.equal(step.some((line) => SKIPS.test(line.trim())), false, 'the step has no condition and may not fail');
  const run = step.indexOf('        run: |');
  assert.notEqual(run, -1, 'the step runs a script');
  const script = step.slice(run + 1).map((line) => line.slice(10));
  assert.ok(script.some((line) => line.trim() && !line.trim().startsWith('#')), 'the script is not empty');
  return `${script.join('\n')}\n`;
}

// The version check only runs on a release tag; here it runs with stand-ins for gh and curl.
const posixWithJq = process.platform === 'win32' || spawnSync('jq', ['--version']).error
  ? { skip: 'needs bash and jq' }
  : {};

test('the release version check stops unless npm\'s latest version is read and not higher', posixWithJq, async () => {
  const dir = await tempDir();
  writeFileSync(path.join(dir, 'step.sh'), versionCheckScript());
  writeFileSync(path.join(dir, 'gh'), '#!/bin/sh\nprintf "%s\\n" "$FAKE_PACKAGE_B64"\n');
  writeFileSync(path.join(dir, 'curl'), '#!/bin/sh\nprintf "%s" "$FAKE_RESPONSE"\n[ -z "$FAKE_CURL_FAIL" ] || exit 22\n');
  for (const name of ['gh', 'curl']) chmodSync(path.join(dir, name), 0o755);

  const check = ({ tag = 'v0.4.0', version = '0.4.0', latest, response, fail = false }) => spawnSync('bash', ['-e', path.join(dir, 'step.sh')], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${dir}${path.delimiter}${process.env.PATH}`,
      GITHUB_REF_NAME: tag,
      GH_REPO: 'owner/repo',
      FAKE_PACKAGE_B64: Buffer.from(JSON.stringify({ version })).toString('base64'),
      FAKE_RESPONSE: response ?? (latest === undefined ? '' : JSON.stringify({ version: latest })),
      FAKE_CURL_FAIL: fail ? '1' : '',
    },
  }).status;

  assert.equal(check({ latest: '0.3.0' }), 0, 'newer');
  assert.equal(check({ latest: '0.4.0' }), 0, 'equal, for a re-run');
  assert.equal(check({ latest: '0.10.0' }), 1, 'older than latest');
  // curl fails after printing a valid answer: only pipefail catches it.
  assert.equal(check({ latest: '0.3.0', fail: true }), 1, 'registry lookup failed');
  assert.equal(check({}), 1, 'empty response');
  assert.equal(check({ latest: null }), 1, 'no version');
  assert.equal(check({ latest: '0.3.0\n' }), 1, 'version with a newline');
  assert.equal(check({ latest: '0.3.0-beta.1' }), 1, 'prerelease latest');
  assert.equal(check({ response: '{"version":null}{"version":"0.3.0"}' }), 1, 'more than one JSON value');
  assert.equal(check({ tag: 'v0.4.1', latest: '0.3.0' }), 1, 'tag does not match package.json');
  assert.equal(check({ tag: 'v0.4.0-rc.1', version: '0.4.0-rc.1', latest: '0.3.0' }), 1, 'prerelease');
});
