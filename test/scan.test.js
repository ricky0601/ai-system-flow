import assert from 'node:assert/strict';
import { symlink } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { validateConfig } from '../src/config.js';
import { createExcludeMatcher, redactSecrets, ScanError, scanProject } from '../src/scan.js';
import { tempDir, writeTree } from './helpers.js';

const TOKEN = `ghp_${'a'.repeat(36)}`;

test('reads only regular text files inside the folder and reports what it skipped', async () => {
  const root = await tempDir();
  const outside = await tempDir();
  await writeTree(outside, { 'secret.js': 'outside' });
  await writeTree(root, {
    'src/app.js': `const token = "${TOKEN}";\nconsole.log(token);\n`,
    'src/empty.js': '',
    '.git/config': '[core]',
    'node_modules/pkg/index.js': 'module.exports = 1;',
    '.env': 'SECRET=1',
    '.env.example': 'SECRET=',
    'deploy/key.pem': 'pem',
    'image.bin': Buffer.from([1, 0, 2]),
    'big.txt': 'x'.repeat(2000),
    'latin1.txt': Buffer.from([0xe9, 0x41]),
    'ai-system-flow.config.json': '{}',
    '.ai-system-flow/analysis.json': '{}',
  });
  await symlink(outside, path.join(root, 'linked-dir'));
  await symlink(path.join(outside, 'secret.js'), path.join(root, 'src/linked.js'));

  const scan = await scanProject(root, validateConfig({ include: ['.', 'src'], limits: { maxFileBytes: 1000 } }));
  assert.deepEqual(scan.files.map((file) => file.path), ['.env.example', 'src/app.js']);
  assert.equal(scan.files[1].lines[0], 'const token = "[REDACTED]";');
  assert.equal(scan.redactions, 1);

  const reasons = Object.fromEntries(scan.skipped.map((item) => [item.path, item.reason]));
  assert.deepEqual(reasons, {
    '.env': 'possible secret file',
    '.ai-system-flow': 'ai-system-flow file',
    '.git': 'Git metadata',
    'big.txt': 'larger than limits.maxFileBytes',
    'deploy/key.pem': 'possible secret file',
    'ai-system-flow.config.json': 'ai-system-flow file',
    'image.bin': 'binary file',
    'latin1.txt': 'not UTF-8 text',
    'linked-dir': 'symlink not followed',
    'node_modules': 'excluded by config',
    'src/empty.js': 'empty file',
    'src/linked.js': 'symlink not followed',
  });
});

test('refuses include paths that go through symlinks or into .git', async () => {
  const root = await tempDir();
  const outside = await tempDir();
  await writeTree(outside, { 'a.js': 'a' });
  await symlink(outside, path.join(root, 'escape'));
  await assert.rejects(scanProject(root, validateConfig({ include: ['escape'] })), ScanError);
  await assert.rejects(scanProject(root, validateConfig({ include: ['.git'] })), /Git metadata/);
});

test('reads a project whose own path goes through a symlink', async () => {
  // On macOS the temp folder already sits behind /var -> /private/var; this
  // makes the same case explicit so it is covered on every platform.
  const root = await tempDir();
  await writeTree(root, { 'src/app.js': 'export const a = 1;' });
  const link = path.join(await tempDir(), 'project');
  await symlink(root, link);
  const scan = await scanProject(link, validateConfig({ include: ['.', 'src'] }));
  assert.deepEqual(scan.files.map((file) => file.path), ['src/app.js']);
});

test('stops reading at the total byte limit', async () => {
  const root = await tempDir();
  await writeTree(root, { 'a.js': 'a'.repeat(60), 'b.js': 'b'.repeat(60) });
  const scan = await scanProject(root, validateConfig({ limits: { maxTotalBytes: 100 } }));
  assert.deepEqual(scan.files.map((file) => file.path), ['a.js']);
  assert.deepEqual(scan.skipped, [{ path: 'b.js', reason: 'limits.maxTotalBytes reached' }]);
});

test('exclude matcher handles names, globs, and paths', () => {
  const excluded = createExcludeMatcher(['dist', '*.min.js', 'docs/generated']);
  assert.equal(excluded('packages/web/dist'), true);
  assert.equal(excluded('public/app.min.js'), true);
  assert.equal(excluded('docs/generated/api.md'), true);
  assert.equal(excluded('docs/guide.md'), false);
  assert.equal(excluded('src/distance.js'), false);
});

test('default excludes skip tests, docs, and assets at any depth but keep code and READMEs', () => {
  const excluded = createExcludeMatcher(validateConfig({}).exclude);
  for (const rel of [
    'src/a/b/Foo.test.tsx', 'packages/web/src/__tests__', 'apps/x/__mocks__', 'Foo.spec.js', 'pkg/user_test.go',
    'tests/test_user.py', 'test', 'src/FooTest.java', 'Foo.Tests.cs', 'cypress', 'web/e2e', 'src/a.cy.ts',
    'docs', 'packages/api/docs', 'LICENSE.md', 'CHANGELOG.md', 'public/images/icon.svg',
    'Cargo.lock', 'poetry.lock', 'go.sum', 'src/__generated__', 'lib/api.g.dart', 'Migrations/Init.Designer.cs',
    'src/styles/app.scss', 'src/Button.stories.tsx', 'AGENTS.md', '.cursor', '.github/copilot-instructions.md',
    'eslint.config.js', '.prettierrc', '.github/ISSUE_TEMPLATE', 'Assets/Player.cs.meta',
  ]) {
    assert.equal(excluded(rel), true, rel);
  }
  for (const rel of [
    'src/components/Button.tsx', 'src/testing-utils.ts', 'README.md', 'packages/api/README.md', 'src/latest/index.ts',
    'bin/cli.js', 'lib/index.js', 'scripts/deploy.sh', 'public/index.php', 'db/migrations/001_init.sql',
    'package.json', '.github/workflows/deploy.yml', 'Dockerfile', 'src/styles.ts',
  ]) {
    assert.equal(excluded(rel), false, rel);
  }
});

test('respects .gitignore files at every level without running Git', async () => {
  const root = await tempDir();
  await writeTree(root, {
    '.gitignore': 'generated/\n*.log\n!keep.log\n/local.js\n',
    'generated/api.js': 'x',
    'src/a.js': 'a',
    'src/debug.log': 'log',
    'src/keep.log': 'keep',
    'local.js': 'local',
    'src/local.js': 'nested local is not anchored',
    'src/.gitignore': 'private/\n',
    'src/private/secret.js': 'p',
  });
  const scan = await scanProject(root, validateConfig({}));
  assert.deepEqual(scan.files.map((f) => f.path), ['.gitignore', 'src/.gitignore', 'src/a.js', 'src/keep.log', 'src/local.js']);
  const ignored = scan.skipped.filter((s) => s.reason === 'ignored by .gitignore').map((s) => s.path);
  assert.deepEqual(ignored, ['generated', 'local.js', 'src/debug.log', 'src/private']);

  const all = await scanProject(root, validateConfig({ respectGitignore: false }));
  assert.ok(all.files.some((f) => f.path === 'generated/api.js'));

  const nested = await scanProject(root, validateConfig({ include: ['src'] }));
  assert.ok(!nested.files.some((f) => f.path === 'src/debug.log'), 'root .gitignore applies to nested include');
});

test('skips generated and minified files', async () => {
  const root = await tempDir();
  await writeTree(root, {
    'src/schema.ts': '// Code generated by protoc. DO NOT EDIT.\nexport type A = 1;\n',
    'src/client.ts': '/* @generated */\nexport const c = 1;\n',
    'public/bundle.js': `!function(){${'var a=1;'.repeat(1000)}}();`,
    'src/app.ts': '// Do not edit without reading the docs\nexport const app = 1;\n',
  });
  const scan = await scanProject(root, validateConfig({}));
  assert.deepEqual(scan.files.map((f) => f.path), ['src/app.ts']);
  const reasons = Object.fromEntries(scan.skipped.map((s) => [s.path, s.reason]));
  assert.equal(reasons['src/schema.ts'], 'generated file');
  assert.equal(reasons['src/client.ts'], 'generated file');
  assert.equal(reasons['public/bundle.js'], 'minified or bundled');
});

test('redaction keeps line numbers stable', () => {
  const key = '-----BEGIN RSA PRIVATE KEY-----\nabc\ndef\n-----END RSA PRIVATE KEY-----';
  const { text, count } = redactSecrets(`a\n${key}\nb`);
  assert.equal(count, 1);
  assert.deepEqual(text.split('\n'), ['a', '[REDACTED PRIVATE KEY]', '', '', '', 'b']);
});
