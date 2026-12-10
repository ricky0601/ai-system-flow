import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { tempDir } from './helpers.js';

const workflow = (name) => readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), 'utf8');
const isComment = (line) => /^\s*#/.test(line);

/** The lines of one top-level job, up to the next job; comment lines never end it. */
function job(text, name) {
  const lines = text.split(/\r?\n/);
  const start = lines.indexOf(`  ${name}:`);
  assert.notEqual(start, -1, `job ${name}`);
  const end = lines.findIndex((line, i) => i > start && /^ {2}\S/.test(line) && !isComment(line));
  return lines.slice(start + 1, end === -1 ? undefined : end);
}

/** The entries of a mapping that starts at the line equal to header, as trimmed lines. */
function mapping(lines, header) {
  const start = lines.indexOf(header);
  assert.notEqual(start, -1, header);
  const indent = header.length - header.trimStart().length;
  const entries = [];
  for (const line of lines.slice(start + 1)) {
    if (isComment(line) || !line.trim()) continue;
    if (line.length - line.trimStart().length <= indent) break;
    entries.push(line.trim());
  }
  return entries;
}

/**
 * Each step of a job as its sorted lines, without comments, names, or the list
 * dash, so key order and step names do not matter.
 */
function steps(jobLines) {
  const start = jobLines.indexOf('    steps:');
  assert.notEqual(start, -1, 'steps');
  const result = [];
  for (const line of jobLines.slice(start + 1)) {
    if (isComment(line) || !line.trim()) continue;
    if (/^ {6}- /.test(line)) result.push([]);
    else if (!/^ {8}/.test(line)) break;
    const entry = line.trim().replace(/^- /, '');
    if (!entry.startsWith('name: ')) result.at(-1).push(entry);
  }
  return result.map((step) => step.sort());
}

const actionSteps = (all) => all.filter((step) => step.some((entry) => entry.startsWith('uses: ')));
const indexOf = (all, entry) => all.findIndex((step) => step.some((line) => line === entry || line.startsWith(entry)));

test('the release-toolchain check sets up the same actions and Node as the publish job', () => {
  const publish = steps(job(workflow('publish.yaml'), 'publish'));
  const check = steps(job(workflow('test.yml'), 'release-toolchain'));
  assert.ok(indexOf(publish, "node-version: '") >= 0, 'the publish job sets an exact Node version');
  // Every action step, in order, with all of its inputs.
  assert.deepEqual(actionSteps(check), actionSteps(publish));
  // The tests and the pack run on that Node.
  const setup = indexOf(check, 'uses: actions/setup-node@');
  assert.ok(setup >= 0 && indexOf(check, 'run: npm test') > setup && indexOf(check, 'run: npm pack --dry-run') > setup);
});

test('the release-toolchain check is read-only and does not publish', () => {
  const lines = job(workflow('test.yml'), 'release-toolchain');
  assert.deepEqual(mapping(lines, '    permissions:'), ['contents: read']);
  assert.deepEqual(mapping(workflow('test.yml').split(/\r?\n/), 'permissions:'), ['contents: read']);
  assert.equal(steps(lines).flat().some((entry) => /id-token|npm publish/.test(entry)), false);
});

// The "Check the version" step of release-draft, run with stand-ins for gh and curl.
const posixWithJq = process.platform === 'win32' || spawnSync('jq', ['--version']).error
  ? { skip: 'needs bash and jq' }
  : {};

test('the release version check stops unless npm\'s latest version is read and not higher', posixWithJq, async () => {
  const lines = job(workflow('publish.yaml'), 'release-draft');
  const run = lines.indexOf('        run: |', lines.indexOf('      - name: Check the version'));
  const script = [];
  for (const line of lines.slice(run + 1)) {
    if (line.trim() && !line.startsWith(' '.repeat(10))) break;
    script.push(line.slice(10));
  }
  const dir = await tempDir();
  writeFileSync(path.join(dir, 'step.sh'), `${script.join('\n')}\n`);
  writeFileSync(path.join(dir, 'gh'), '#!/bin/sh\nprintf "%s\\n" "$FAKE_PACKAGE_B64"\n');
  writeFileSync(path.join(dir, 'curl'), '#!/bin/sh\nprintf "%s" "$FAKE_LATEST"\n[ -z "$FAKE_CURL_FAIL" ] || exit 22\n');
  for (const name of ['gh', 'curl']) chmodSync(path.join(dir, name), 0o755);

  const check = ({ tag = 'v0.4.0', version = '0.4.0', latest, fail = false }) => spawnSync('bash', ['-e', path.join(dir, 'step.sh')], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${dir}${path.delimiter}${process.env.PATH}`,
      GITHUB_REF_NAME: tag,
      GH_REPO: 'owner/repo',
      FAKE_PACKAGE_B64: Buffer.from(JSON.stringify({ version })).toString('base64'),
      FAKE_LATEST: latest === undefined ? '' : JSON.stringify({ version: latest }),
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
  assert.equal(check({ tag: 'v0.4.1', latest: '0.3.0' }), 1, 'tag does not match package.json');
  assert.equal(check({ tag: 'v0.4.0-rc.1', version: '0.4.0-rc.1', latest: '0.3.0' }), 1, 'prerelease');
});
