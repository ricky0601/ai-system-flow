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

/** The trimmed lines of a top-level workflow block such as "on:" or "permissions:". */
function topBlock(lines, header) {
  const start = lines.indexOf(header);
  assert.notEqual(start, -1, `workflow ${header}`);
  const end = lines.findIndex((line, i) => i > start && line.trim() && !isComment(line) && indentOf(line) === 0);
  return lines.slice(start + 1, end).filter((line) => line.trim() && !isComment(line)).map((line) => line.trim());
}

const topKeys = (lines) => lines.filter((line) => line.trim() && !isComment(line) && indentOf(line) === 0).map((line) => key(line, 'workflow')[0]);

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
const stepIndex = (job, test) => job.steps.findIndex(test);

test('every action is pinned to a full commit SHA with its version, and no workflow changes the default shell', () => {
  for (const name of ['publish.yaml', 'test.yml']) {
    const lines = readWorkflow(name);
    // Local actions and workflows (./) are part of this repository; any other must be owner/repo[/path]@sha # vX[.Y[.Z]].
    for (const line of lines.filter((l) => /^\s*(- )?uses: /.test(l) && !/uses: \.\//.test(l))) {
      assert.match(line.trim(), /uses: [\w.-]+(\/[\w.-]+)+@[0-9a-f]{40} # v\d+(\.\d+){0,2}$/, `${name}: ${line.trim()}`);
    }
    // A step without "shell" must run as GitHub's default bash -e, as the version check test assumes.
    assert.equal(topKeys(lines).includes('defaults'), false, `${name} sets no run defaults`);
  }
});

test('publish runs only after the release checks pass', () => {
  // release-draft holds the version checks; publish must wait for it and stop when it fails.
  const publish = parseJob(readWorkflow('publish.yaml'), 'publish');
  assert.equal(publish.keys.needs, 'release-draft');
  // The tests run unmasked on the pinned Node, before publishing.
  const setup = stepIndex(publish, (step) => step.uses?.startsWith('actions/setup-node@'));
  const tests = stepIndex(publish, (step) => step.run?.replace(/\n$/, '') === 'npm test');
  const publishing = stepIndex(publish, (step) => /\bnpm publish\b/.test(step.run ?? ''));
  assert.ok(setup >= 0 && tests > setup && publishing > tests, 'setup-node, then exactly "npm test", then npm publish');
  assert.deepEqual(skippable(publish.keys), [], 'publish has no condition');
  for (const step of publish.steps) assert.deepEqual(skippable(step), [], 'no publish step has a condition, may fail, or changes shell');
});

test('the release-toolchain check sets up the same actions and exact Node as the publish job', () => {
  const publish = parseJob(readWorkflow('publish.yaml'), 'publish');
  const check = parseJob(readWorkflow('test.yml'), 'release-toolchain');
  const setup = actions(publish).find((step) => step.uses.startsWith('actions/setup-node@'));
  assert.match(setup?.with['node-version'] ?? '', /^'\d+\.\d+\.\d+'$/, 'the publish job pins an exact x.y.z Node');
  // Every action step, in order, with all of its inputs, on the same runner.
  assert.deepEqual(actions(check), actions(publish));
  assert.equal(check.keys['runs-on'], publish.keys['runs-on'], 'release-toolchain runs on the publish job\'s runner');
  // It must run before merge, not only on main.
  assert.ok(topBlock(readWorkflow('test.yml'), 'on:').includes('pull_request:'), 'test.yml runs on pull requests');
});

test('the release-toolchain check runs exactly its checks after setup, read-only, and cannot be skipped', () => {
  const check = parseJob(readWorkflow('test.yml'), 'release-toolchain');
  assert.deepEqual(check.keys.permissions, ['contents: read']);
  assert.deepEqual(topBlock(readWorkflow('test.yml'), 'permissions:'), ['contents: read']);
  assert.deepEqual(skippable(check.keys), [], 'the job has no condition');
  for (const step of check.steps) assert.deepEqual(skippable(step), [], 'no step has a condition, may fail, or changes shell');
  // The two action steps first, then exactly these commands.
  assert.deepEqual(check.steps.slice(0, 2).map((step) => 'uses' in step), [true, true]);
  // Names and timeouts may change; the commands may not.
  const commands = check.steps.slice(2).map(({ name, 'timeout-minutes': timeout, ...rest }) => ({ ...rest, run: rest.run?.replace(/\n$/, '') }));
  assert.deepEqual(commands, [
    { run: 'npm --version\nnode -e \'const [a, b, c] = process.argv[1].split(".").map(Number); process.exit(a > 11 || (a === 11 && (b > 5 || (b === 5 && c >= 1))) ? 0 : 1)\' "$(npm --version)"' },
    { run: 'npm test' },
    { run: 'npm pack --dry-run' },
  ]);
});

/**
 * Evaluates a "${{ ... }}" value with the given github context. Only the
 * subset test.yml uses is accepted: github.* properties (null when missing,
 * as on GitHub), string and number literals, fromJSON, format, ==, !, &&, ||,
 * and parentheses. Anything else fails the test.
 */
function evaluate(value, github) {
  const match = /^\$\{\{ (.+) \}\}$/.exec(value);
  assert.ok(match, `not an expression: ${value}`);
  const source = match[1];
  const rest = source.replace(/'(?:[^']|'')*'/g, '').replace(/\bgithub(?:\.[\w-]+)+/g, '').replace(/\b(?:fromJSON|format)\(/g, '(');
  assert.match(rest, /^(?:[\s(),!]|\d+|==|&&|\|\|)*$/, `unsupported expression: ${source}`);
  const js = source
    .replace(/'((?:[^']|'')*)'/g, (_, text) => JSON.stringify(text.replace(/''/g, "'")))
    .replace(/\bgithub((?:\.[\w-]+)+)/g, (_, props) => `get(${JSON.stringify(props.slice(1).split('.'))})`)
    .replace(/ == /g, ' === ');
  const get = (props) => props.reduce((object, prop) => object?.[prop] ?? null, github);
  const format = (text, ...args) => text.replace(/\{(\d+)\}/g, (_, i) => String(args[i]));
  return new Function('get', 'fromJSON', 'format', `return (${js});`)(get, JSON.parse, format);
}

// The expressions are pinned as written: a different form must be a deliberate
// change here, not something the evaluator above happens to read the same way.
const EXPRESSIONS = {
  group: "${{ github.event_name == 'pull_request' && format('test-pr-{0}', github.event.pull_request.number) || format('test-run-{0}', github.run_id) }}",
  cancel: "${{ github.event_name == 'pull_request' }}",
  os: "${{ github.event.pull_request.draft && fromJSON('[\"windows-latest\"]') || fromJSON('[\"ubuntu-latest\", \"windows-latest\"]') }}",
  node: "${{ github.event.pull_request.draft && fromJSON('[20]') || fromJSON('[20, 22]') }}",
  codex: '${{ !github.event.pull_request.draft }}',
};
const pr = (number, draft, run_id) => ({ event_name: 'pull_request', run_id, event: { pull_request: { number, draft } } });
const EVENTS = {
  draft: pr(24, true, 7),
  ready: pr(24, false, 8),
  push: { event_name: 'push', run_id: 9, event: {} },
  manual: { event_name: 'workflow_dispatch', run_id: 10, event: {} },
};

/** The raw lines of one job in test.yml, up to the next job. */
function jobLines(lines, name) {
  const start = lines.indexOf(`  ${name}:`);
  assert.notEqual(start, -1, `job ${name}`);
  const end = lines.findIndex((line, i) => i > start && line.trim() && !isComment(line) && indentOf(line) <= 2);
  return lines.slice(start + 1, end === -1 ? undefined : end);
}

/** The keys of a job at job level (indentation 4). */
const jobKeys = (lines, name) => jobLines(lines, name)
  .filter((line) => line.trim() && !isComment(line) && indentOf(line) === 4)
  .map((line) => key(line, `job ${name}`)[0]);

test('pull requests run again when marked ready, and a new push cancels only the run for the previous head', () => {
  const lines = readWorkflow('test.yml');
  assert.deepEqual(topBlock(lines, 'on:'), [
    'push:', 'branches: [main]',
    'pull_request:', 'types: [opened, synchronize, reopened, ready_for_review]',
    'workflow_dispatch:',
  ]);
  const concurrency = Object.fromEntries(topBlock(lines, 'concurrency:').map((line) => key(line, 'concurrency')));
  assert.deepEqual(concurrency, { group: EXPRESSIONS.group, 'cancel-in-progress': EXPRESSIONS.cancel });
  const run = (github) => [evaluate(concurrency.group, github), evaluate(concurrency['cancel-in-progress'], github)];
  assert.deepEqual(run(EVENTS.draft), ['test-pr-24', true]);
  assert.deepEqual(run(EVENTS.ready), ['test-pr-24', true], 'draft and ready runs of one PR share a group');
  assert.deepEqual(run(pr(25, false, 11)), ['test-pr-25', true], 'another PR has its own group');
  assert.deepEqual(run(EVENTS.push), ['test-run-9', false], 'a push to main is never cancelled');
  assert.deepEqual(run({ ...EVENTS.push, run_id: 12 }), ['test-run-12', false], 'nor replaced by the next push');
  assert.deepEqual(run(EVENTS.manual), ['test-run-10', false], 'a manual run is never cancelled');
});

test('a draft pull request runs Windows on Node 20 and release-toolchain; everything else runs all jobs', () => {
  const lines = readWorkflow('test.yml');
  const jobsAt = lines.indexOf('jobs:');
  assert.notEqual(jobsAt, -1, 'workflow jobs:');
  const jobsEnd = lines.findIndex((line, i) => i > jobsAt && line.trim() && !isComment(line) && indentOf(line) === 0);
  const jobs = lines.slice(jobsAt + 1, jobsEnd === -1 ? undefined : jobsEnd)
    .filter((line) => line.trim() && !isComment(line) && indentOf(line) === 2)
    .map((line) => key(line, 'jobs')[0]);
  assert.deepEqual([...jobs].sort(), ['release-toolchain', 'test', 'windows-codex'], 'the three jobs, and no other');

  // test and release-toolchain run on every event; only the matrix shrinks for drafts.
  for (const name of ['test', 'release-toolchain']) {
    const keys = jobKeys(lines, name);
    for (const k of [...SKIPS, 'needs']) assert.ok(!keys.includes(k), `${name} has no ${k}`);
  }
  const job = jobLines(lines, 'test');
  const start = job.indexOf('      matrix:');
  assert.notEqual(start, -1, 'test has a matrix');
  const end = job.findIndex((line, i) => i > start && line.trim() && !isComment(line) && indentOf(line) <= 6);
  // parseJob reads one level of nesting, so the strategy block is left out here.
  const strategy = job.indexOf('    strategy:');
  const steps = parseJob(['  test:', ...job.slice(0, strategy), ...job.slice(end)], 'test');
  assert.equal(steps.keys['runs-on'], '${{ matrix.os }}');
  for (const step of steps.steps) assert.deepEqual(skippable(step), [], 'no test step has a condition, may fail, or changes shell');
  const setup = stepIndex(steps, (step) => step.uses?.startsWith('actions/setup-node@'));
  assert.ok(setup >= 0, 'test sets up Node');
  assert.deepEqual(steps.steps[setup].with, { 'node-version': '${{ matrix.node }}' }, 'on the matrix Node');
  assert.ok(stepIndex(steps, (step) => step.run === 'npm test') > setup, 'then runs exactly "npm test"');
  const matrix = Object.fromEntries(job.slice(start + 1, end)
    .filter((line) => line.trim() && !isComment(line))
    .map((line) => {
      assert.equal(indentOf(line), 8, `unsupported YAML in the test matrix: ${line.trim()}`);
      return key(line, 'test matrix');
    }));
  assert.deepEqual(matrix, { os: EXPRESSIONS.os, node: EXPRESSIONS.node });
  const jobsFor = (github) => evaluate(matrix.os, github).flatMap((os) => evaluate(matrix.node, github).map((node) => `${os}, ${node}`));

  // windows-codex: skipped only for drafts, and otherwise unchanged.
  const codex = parseJob(lines, 'windows-codex');
  assert.equal(codex.keys.if, EXPRESSIONS.codex);
  assert.equal(codex.keys['runs-on'], 'windows-latest');
  assert.ok(!('needs' in codex.keys) && !('continue-on-error' in codex.keys), 'windows-codex has no needs and may not fail');
  for (const step of codex.steps) assert.deepEqual(skippable(step), [], 'no windows-codex step has a condition');
  assert.deepEqual(codex.steps.filter((step) => 'run' in step).map(({ run, env }) => ({ run, env })), [
    { run: 'npm install -g @openai/codex', env: undefined },
    { run: 'node ci/windows-smoke.mjs', env: { EXPECT_REAL_CODEX: "'1'" } },
  ]);

  assert.deepEqual(jobsFor(EVENTS.draft), ['windows-latest, 20']);
  assert.equal(evaluate(codex.keys.if, EVENTS.draft), false, 'windows-codex waits until the PR is ready');
  const all = ['ubuntu-latest, 20', 'ubuntu-latest, 22', 'windows-latest, 20', 'windows-latest, 22'];
  for (const name of ['ready', 'push', 'manual']) {
    assert.deepEqual(jobsFor(EVENTS[name]), all, name);
    assert.equal(evaluate(codex.keys.if, EVENTS[name]), true, name);
  }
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

test('the release version check always runs and only runs its script', () => {
  versionCheckScript();
});

// The version check only runs on a release tag; here it runs with stand-ins
// for gh and curl, under bash -e as GitHub runs a default-shell step. CI must
// have jq; only a local run without it skips.
const posixWithJq = process.platform === 'win32'
  ? { skip: 'needs bash' }
  : !process.env.CI && spawnSync('jq', ['--version']).error ? { skip: 'needs jq' } : {};

test('the release version check stops unless npm\'s latest version is read and not higher', posixWithJq, async () => {
  const dir = await tempDir();
  writeFileSync(path.join(dir, 'step.sh'), versionCheckScript());
  writeFileSync(path.join(dir, 'gh'), '#!/bin/sh\nprintf "%s\\n" "$FAKE_PACKAGE_B64"\n[ -z "$FAKE_GH_FAIL" ] || exit 1\n');
  // Like curl: on an HTTP error, --fail (-f) prints nothing and exits 22; without it the error body is printed.
  writeFileSync(path.join(dir, 'curl'), [
    '#!/bin/sh',
    'fail=',
    'for arg; do case "$arg" in --fail|--fail-with-body) fail=1 ;; --*) ;; -*f*) fail=1 ;; esac; done',
    'if [ -n "$FAKE_HTTP_ERROR" ] && [ -n "$fail" ]; then exit 22; fi',
    'printf "%s" "$FAKE_RESPONSE"',
    '[ -z "$FAKE_CURL_FAIL" ] || exit 22',
    '',
  ].join('\n'));
  for (const name of ['gh', 'curl']) chmodSync(path.join(dir, name), 0o755);

  const check = ({ tag = 'v0.4.0', version = '0.4.0', latest, response, fail = false, httpError = false, ghFail = false }) => spawnSync('bash', ['-e', path.join(dir, 'step.sh')], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${dir}${path.delimiter}${process.env.PATH}`,
      GITHUB_REF_NAME: tag,
      GH_REPO: 'owner/repo',
      FAKE_PACKAGE_B64: Buffer.from(JSON.stringify({ version })).toString('base64'),
      FAKE_RESPONSE: response ?? (latest === undefined ? '' : JSON.stringify({ version: latest })),
      FAKE_CURL_FAIL: fail ? '1' : '',
      FAKE_HTTP_ERROR: httpError ? '1' : '',
      FAKE_GH_FAIL: ghFail ? '1' : '',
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
  assert.equal(check({ response: '{"version":"0.3.0"}{"version":"0.4.0"}' }), 1, 'more than one JSON value, each usable');
  // An error page that still holds a version: only curl -f refuses it.
  assert.equal(check({ latest: '0.3.0', httpError: true }), 1, 'HTTP error from the registry');
  assert.equal(check({ latest: '0.3.0', ghFail: true }), 1, 'gh fails after printing package.json');
  assert.equal(check({ tag: 'v0.4.1', latest: '0.3.0' }), 1, 'tag does not match package.json');
  assert.equal(check({ tag: 'v0.4.0-rc.1', version: '0.4.0-rc.1', latest: '0.3.0' }), 1, 'prerelease');
});
