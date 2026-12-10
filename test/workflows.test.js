import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { tempDir } from './helpers.js';

// These tests catch accidental drift in the release workflows (a one-file
// Dependabot bump, a forgotten Node bump, a check made skippable). They read
// only the block-style YAML subset the workflows use, structurally: any other
// form (quoted or flow-style keys, unexpected nesting) fails the test instead
// of being skipped.

const KEY = /^([A-Za-z][A-Za-z0-9_-]*):(?: (.*))?$/;
const readWorkflow = (name) => readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), 'utf8').split(/\r?\n/);
const indentOf = (line) => line.length - line.trimStart().length;
const isComment = (line) => /^\s*#/.test(line);

function key(line, where) {
  const match = KEY.exec(line.trim().replace(/^- /, ''));
  assert.ok(match, `unsupported YAML in ${where}: ${line.trim()}`);
  return [match[1], match[2] ?? ''];
}

/** The workflow-level permissions, as trimmed lines. */
function workflowPermissions(lines) {
  const start = lines.indexOf('permissions:');
  assert.notEqual(start, -1, 'workflow permissions');
  const end = lines.findIndex((line, i) => i > start && line.trim() && !isComment(line) && indentOf(line) === 0);
  return lines.slice(start + 1, end).filter((line) => line.trim() && !isComment(line)).map((line) => line.trim());
}

/**
 * One job as { keys, steps }. Job keys hold their value or, for a nested
 * block, its trimmed lines. Each step holds its keys; "with" and "env" are
 * objects and a "run: |" block is the script text.
 */
function parseJob(lines, name) {
  const start = lines.indexOf(`  ${name}:`);
  assert.notEqual(start, -1, `job ${name}`);
  const keys = {};
  const steps = [];
  let current = null; // [holder, key] receiving nested lines
  let step = null;
  let inSteps = false;
  // A step key: a "run: |" script or a "with"/"env" block receives the lines below it.
  const stepKey = (line, where) => {
    const [k, value] = key(line, where);
    assert.ok(!(k in step), `duplicate key ${k} in a step of ${where}`);
    if (k === 'run' && value === '|') {
      step.run = '';
      current = [step, 'run'];
    } else if ((k === 'with' || k === 'env') && !value) {
      step[k] = {};
      current = [step[k], k];
    } else {
      step[k] = value;
    }
  };
  for (const line of lines.slice(start + 1)) {
    const indent = indentOf(line);
    if (!line.trim()) continue;
    if (current?.[1] === 'run' && indent >= 10) {
      current[0].run += `${line.slice(10)}\n`;
      continue;
    }
    if (isComment(line)) continue;
    if (indent <= 2) break;
    const where = `job ${name}`;
    if (indent === 4) {
      const [k, value] = key(line, where);
      assert.ok(!(k in keys), `duplicate key ${k} in ${where}`);
      keys[k] = value || [];
      current = value ? null : [keys, k];
      inSteps = k === 'steps';
      step = null;
    } else if (indent === 6 && inSteps && line.trim().startsWith('- ')) {
      current = null;
      step = {};
      steps.push(step);
      stepKey(line, where);
    } else if (indent === 8 && step) {
      stepKey(line, where);
    } else if (indent === 10 && step && (current?.[1] === 'with' || current?.[1] === 'env')) {
      const [k, value] = key(line, where);
      current[0][k] = value;
    } else if (indent === 6 && !inSteps && Array.isArray(current?.[0][current[1]])) {
      current[0][current[1]].push(line.trim());
    } else {
      assert.fail(`unsupported YAML in ${where}: ${line.trim()}`);
    }
  }
  return { keys, steps };
}

// Keys that let a job or step be skipped, fail without failing the run, or run elsewhere.
const SKIPS = ['if', 'continue-on-error', 'shell'];
const skippable = (object) => SKIPS.filter((k) => k in object);
const actions = (job) => job.steps.filter((step) => 'uses' in step).map(({ uses, with: inputs = {} }) => ({ uses, with: inputs }));

test('publish runs only after the release checks pass', () => {
  // release-draft holds the version checks; publish must wait for it and stop when it fails.
  const publish = parseJob(readWorkflow('publish.yaml'), 'publish');
  assert.equal(publish.keys.needs, 'release-draft');
  assert.deepEqual(skippable(publish.keys), [], 'publish has no condition');
  for (const step of publish.steps) assert.deepEqual(skippable(step), [], 'no publish step has a condition, may fail, or changes shell');
});

test('the release-toolchain check sets up the same actions and exact Node as the publish job', () => {
  const publish = parseJob(readWorkflow('publish.yaml'), 'publish');
  const check = parseJob(readWorkflow('test.yml'), 'release-toolchain');
  const setup = actions(publish).find((step) => step.uses.startsWith('actions/setup-node@'));
  assert.match(setup?.with['node-version'] ?? '', /^'\d+\.\d+\.\d+'$/, 'the publish job pins an exact x.y.z Node');
  // Every action step, in order, with all of its inputs.
  assert.deepEqual(actions(check), actions(publish));
});

test('the release-toolchain check runs exactly its checks after setup, read-only, and cannot be skipped', () => {
  const check = parseJob(readWorkflow('test.yml'), 'release-toolchain');
  assert.deepEqual(check.keys.permissions, ['contents: read']);
  assert.deepEqual(workflowPermissions(readWorkflow('test.yml')), ['contents: read']);
  assert.deepEqual(skippable(check.keys), [], 'the job has no condition');
  for (const step of check.steps) assert.deepEqual(skippable(step), [], 'no step has a condition, may fail, or changes shell');
  // The two action steps first, then exactly these commands.
  assert.deepEqual(check.steps.slice(0, 2).map((step) => 'uses' in step), [true, true]);
  assert.deepEqual(check.steps.slice(2).map(({ name, ...rest }) => rest), [
    { run: 'npm --version\nnode -e \'const [a, b, c] = process.argv[1].split(".").map(Number); process.exit(a > 11 || (a === 11 && (b > 5 || (b === 5 && c >= 1))) ? 0 : 1)\' "$(npm --version)"\n' },
    { run: 'npm test' },
    { run: 'npm pack --dry-run' },
  ]);
});

/** The script of the version check in release-draft, which must always run, in the default shell. */
function versionCheckScript() {
  const job = parseJob(readWorkflow('publish.yaml'), 'release-draft');
  assert.deepEqual(skippable(job.keys), [], 'release-draft has no condition');
  const named = job.steps.filter((step) => step.name === 'Check the version');
  assert.equal(named.length, 1, 'one Check the version step');
  assert.deepEqual(Object.keys(named[0]).sort(), ['name', 'run'], 'the step only runs its script');
  assert.match(named[0].run, /\S/, 'the script is not empty');
  return named[0].run;
}

// The version check only runs on a release tag; here it runs with stand-ins
// for gh and curl, under bash -e as GitHub runs a default-shell step.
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
