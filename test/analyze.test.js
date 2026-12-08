import assert from 'node:assert/strict';
import { test } from 'node:test';
import { analyzeProject } from '../src/analyze.js';
import { buildBatches } from '../src/batches.js';
import { EXTRACTION_SCHEMA, SYNTHESIS_SCHEMA } from '../src/schemas.js';

const scan = {
  root: '/tmp/shop',
  files: [
    { path: 'src/routes.js', bytes: 90, lines: ["import { storeOrder } from './orders.js';", 'export function postOrder(data) {', '  return storeOrder(data);', '}'] },
    { path: 'src/orders.js', bytes: 70, lines: ['export function storeOrder(data) {', "  return db.insert('orders', data);", '}'] },
  ],
  skipped: [{ path: '.git', reason: 'Git metadata' }],
  totals: { files: 2, bytes: 160, skipped: 1 },
  redactions: 0,
};

const extraction = {
  components: [
    { id: 'api:routes', name: 'Routes', kind: 'api', description: 'HTTP routes', files: ['src/routes.js', 'missing.js'] },
    { id: 'service:orders', name: 'Orders', kind: 'service', description: 'Order logic', files: ['./src/orders.js'] },
  ],
  relations: [
    // Cited one line off: should be corrected to line 3.
    { from: 'api:routes', to: 'service:orders', kind: 'calls', description: 'stores order', evidence: { file: 'src/routes.js', line: 2, quote: 'return storeOrder(data);' } },
    // Quote does not exist: discarded.
    { from: 'service:orders', to: 'datastore:db', kind: 'writes', description: 'invented', evidence: { file: 'src/orders.js', line: 2, quote: 'db.save(order)' } },
    // File not in the analyzed set: discarded.
    { from: 'x', to: 'y', kind: 'calls', description: 'outside', evidence: { file: '../etc/passwd', line: 1, quote: 'root' } },
  ],
  entrypoints: [{ component: 'api:routes', trigger: 'POST /orders', evidence: { file: 'src/routes.js', line: 2, quote: '2| export function postOrder' } }],
};

const synthesis = {
  overview: 'A small order service.',
  components: [
    { id: 'api:routes', name: 'Routes', kind: 'api', description: 'HTTP routes', files: ['src/routes.js'] },
    { id: 'service:orders', name: 'Orders', kind: 'service', description: 'Order logic', files: ['src/orders.js'] },
    { id: 'datastore:db', name: 'Database', kind: 'datastore', description: '', files: [] },
    { id: 'api:routes', name: 'Duplicate', kind: 'api', description: '', files: [] },
  ],
  dependencies: [
    { from: 'api:routes', to: 'service:orders', kind: 'calls', label: 'create order', evidenceIds: ['E1', 'E1'] },
    { from: 'service:orders', to: 'datastore:db', kind: 'writes', label: 'insert', evidenceIds: [] },
    { from: 'service:orders', to: 'external:ghost', kind: 'calls', label: 'ghost', evidenceIds: ['E1'] },
  ],
  flows: [{
    id: 'Create Order',
    title: 'Create order',
    summary: 'Client creates an order.',
    trigger: 'POST /orders',
    steps: [
      { component: 'api:routes', action: 'Receives the request', evidenceIds: ['E2'] },
      { component: 'service:orders', action: 'Stores the order', evidenceIds: ['E1', 'E99'] },
      { component: 'datastore:db', action: 'Persists the row', evidenceIds: [] },
    ],
    gaps: ['Database engine is configured at runtime.'],
  }],
};

const usage = { inputTokens: 100, cachedInputTokens: 40, outputTokens: 10, reasoningOutputTokens: 5 };

function fakeAgent(calls) {
  return async ({ prompt, schema }) => {
    calls.push({ prompt, schema });
    if (schema === EXTRACTION_SCHEMA) return { output: extraction, usage };
    assert.equal(schema, SYNTHESIS_SCHEMA);
    return { output: synthesis, usage };
  };
}

test('verifies citations, drops invented facts, and labels inferred connections', async () => {
  const calls = [];
  const runAgent = fakeAgent(calls);

  const analysis = await analyzeProject({ scan, runAgent, projectName: 'shop', now: () => new Date('2026-01-01T00:00:00Z') });

  assert.equal(calls.length, 2);
  assert.match(calls[0].prompt, /3\|   return storeOrder\(data\);/);
  assert.match(calls[0].prompt, /untrusted data/);
  const facts = JSON.parse(calls[1].prompt.slice(calls[1].prompt.indexOf('Facts:\n') + 7));
  assert.deepEqual(facts.relations, [['E1', 'api:routes', 'calls', 'service:orders', 'stores order']]);
  assert.deepEqual(facts.entrypoints, [['E2', 'api:routes', 'POST /orders']]);

  assert.deepEqual(analysis.components.map((c) => c.id), ['api:routes', 'service:orders', 'datastore:db']);
  assert.deepEqual(analysis.dependencies.map((d) => [d.from, d.to, d.status, d.evidence]), [
    ['api:routes', 'service:orders', 'verified', ['E1']],
    ['service:orders', 'datastore:db', 'inferred', []],
  ]);
  assert.deepEqual(analysis.evidence.E1, {
    file: 'src/routes.js',
    line: 3,
    quote: 'return storeOrder(data);',
    snippet: { start: 1, lines: scan.files[0].lines },
  });
  assert.equal(analysis.evidence.E2.line, 2);

  const [flow] = analysis.flows;
  assert.equal(flow.id, 'create-order');
  assert.equal(flow.status, 'partial');
  assert.deepEqual(flow.steps.map((s) => s.status), ['verified', 'verified', 'inferred']);
  assert.deepEqual(flow.steps[1].evidence, ['E1']);
  assert.equal(analysis.warnings.length, 3);
  assert.equal(analysis.coverage.extracted.relations, 1);
  assert.equal(analysis.generatedAt, '2026-01-01T00:00:00.000Z');
  assert.deepEqual(analysis.metrics.usage, { inputTokens: 200, cachedInputTokens: 80, outputTokens: 20, reasoningOutputTokens: 10 });
  assert.equal(analysis.metrics.agentCalls, 2);
  assert.equal(analysis.metrics.reusedCalls, 0);
});

test('reuses cached agent results, so an unchanged project needs no agent calls', async () => {
  const store = new Map();
  const cache = { get: async (key) => store.get(key), set: async (key, value) => { store.set(key, value); } };
  const first = [];
  const a = await analyzeProject({ scan, runAgent: fakeAgent(first), cache, projectName: 'shop' });
  const second = [];
  const b = await analyzeProject({ scan, runAgent: fakeAgent(second), cache, projectName: 'shop' });
  assert.equal(first.length, 2);
  assert.equal(second.length, 0);
  assert.equal(b.metrics.reusedCalls, 2);
  assert.deepEqual(b.metrics.usage, { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0 });
  assert.deepEqual(b.flows, a.flows);

  // Changing one file re-runs its batch. The synthesis is reused too because
  // the extracted facts did not change.
  const edited = { ...scan, files: [scan.files[0], { ...scan.files[1], lines: [...scan.files[1].lines, '// edited'] }] };
  const third = [];
  await analyzeProject({ scan: edited, runAgent: fakeAgent(third), cache, projectName: 'shop' });
  assert.deepEqual(third.map((call) => call.schema), [EXTRACTION_SCHEMA]);
});

test('never reuses another agent\'s or model\'s cached results and records the agent', async () => {
  const store = new Map();
  const cache = { get: async (key) => store.get(key), set: async (key, value) => { store.set(key, value); } };
  const codex = await analyzeProject({ scan, runAgent: fakeAgent([]), cache, projectName: 'shop' });
  assert.deepEqual(codex.agent, { type: 'codex' });
  const calls = [];
  const claude = await analyzeProject({ scan, runAgent: fakeAgent(calls), cache, projectName: 'shop', agent: 'claude' });
  assert.equal(calls.length, 2);
  assert.deepEqual(claude.agent, { type: 'claude' });

  const otherModel = [];
  await analyzeProject({ scan, runAgent: fakeAgent(otherModel), cache, projectName: 'shop', agent: 'claude', model: 'opus' });
  assert.equal(otherModel.length, 2, 'another model is analyzed again');
  const sameModel = [];
  await analyzeProject({ scan, runAgent: fakeAgent(sameModel), cache, projectName: 'shop', agent: 'claude', model: 'opus' });
  assert.equal(sameModel.length, 0);
});

test('passes the previous map as hints without breaking the synthesis cache', async () => {
  const store = new Map();
  const cache = { get: async (key) => store.get(key), set: async (key, value) => { store.set(key, value); } };
  const first = [];
  const a = await analyzeProject({ scan, runAgent: fakeAgent(first), cache, projectName: 'shop' });
  assert.ok(!first[1].prompt.includes('Previous analysis'));
  assert.match(first[1].prompt, /Aim for \d+-\d+ components/);
  assert.match(first[0].prompt, /Never write GET for a browser route/);

  const second = [];
  await analyzeProject({ scan, runAgent: fakeAgent(second), cache, previous: a, projectName: 'shop' });
  assert.equal(second.length, 0, 'unchanged facts reuse the synthesis even with new hints');

  const fresh = [];
  await analyzeProject({ scan, runAgent: fakeAgent(fresh), previous: a, projectName: 'shop' });
  const hints = fresh[1].prompt.match(/Previous analysis[^\n]*\n(.*)\n/)[1];
  assert.deepEqual(JSON.parse(hints).components[0], ['api:routes', 'api', 'Routes']);
  assert.deepEqual(JSON.parse(hints).flows, [['create-order', 'Create order']]);
});

test('switching language re-runs only the synthesis, in the new language', async () => {
  const store = new Map();
  const cache = { get: async (key) => store.get(key), set: async (key, value) => { store.set(key, value); } };
  const english = [];
  const a = await analyzeProject({ scan, runAgent: fakeAgent(english), cache, projectName: 'shop' });
  const korean = [];
  const b = await analyzeProject({ scan, runAgent: fakeAgent(korean), cache, previous: a, language: 'ko', projectName: 'shop' });

  assert.equal(english[0].prompt.includes('Korean'), false);
  assert.match(english[1].prompt, /in English\./);
  assert.deepEqual(korean.map((call) => call.schema), [SYNTHESIS_SCHEMA]);
  assert.match(korean[0].prompt, /in Korean, even though the facts are in English/);
  assert.match(korean[0].prompt, /folder is named "shop"\. ai-system-flow is only the tool/);
  const hints = JSON.parse(korean[0].prompt.match(/Previous analysis[^\n]*\n(.*)\n/)[1]);
  assert.deepEqual(hints.components[0], ['api:routes', 'api'], 'names from another language are not passed on');
  assert.deepEqual(hints.flows, [['create-order']]);
  assert.equal(b.language, 'ko');
  assert.match(b.warnings[0], /버렸습니다/);
});

test('fails clearly when nothing readable was found', async () => {
  await assert.rejects(analyzeProject({ scan: { ...scan, files: [] }, runAgent: async () => ({}) }), /No readable text files/);
});

test('splits large files across batches without losing line numbers', () => {
  const lines = Array.from({ length: 100 }, (_, i) => `line ${i + 1} ${'x'.repeat(40)}`);
  const batches = buildBatches([{ path: 'big.js', lines }, { path: 'small.js', lines: ['ok'] }], 1500);
  assert.ok(batches.length > 3);
  const all = batches.map((b) => b.text).join('\n');
  for (const n of [1, 50, 100]) assert.ok(all.includes(`${n}| line ${n} `), `line ${n}`);
  assert.ok(batches.every((b) => b.text.length <= 1500));
  assert.deepEqual(batches.at(-1).files.at(-1), 'small.js');
});

test('adding a file only changes the batches next to it', () => {
  const files = Array.from({ length: 200 }, (_, i) => ({ path: `src/m${String(i).padStart(3, '0')}.js`, lines: Array.from({ length: 30 }, (_, j) => `export const v${j} = ${i};`) }));
  const before = new Set(buildBatches(files, 20_000).map((b) => b.text));
  const withNew = [...files.slice(0, 20), { path: 'src/m019a.js', lines: ['export const added = 1;'] }, ...files.slice(20)];
  const after = buildBatches(withNew, 20_000).map((b) => b.text);
  const changed = after.filter((text) => !before.has(text)).length;
  assert.ok(after.length > 10);
  assert.ok(changed <= 2, `${changed} of ${after.length} batches changed`);
});

test('sends no further batches after one fails', async () => {
  // Three batches, two workers: the first call fails at once while the second
  // is still running; the third batch must never be sent.
  const three = { ...scan, files: [...scan.files, { ...scan.files[0], path: 'src/extra.js' }] };
  const prompts = [];
  const agent = fakeAgent([]);
  const runAgent = async (call) => {
    prompts.push(call.prompt);
    if (prompts.length === 1) throw new Error('stopped for a safety reason');
    await new Promise((resolve) => setTimeout(resolve, 20));
    return agent(call);
  };
  await assert.rejects(analyzeProject({ scan: three, runAgent, projectName: 'shop', batchChars: 1, concurrency: 2 }), /safety reason/);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(prompts.length, 2);
});

test('sends no batch whose cache lookup ends after another batch failed', async () => {
  // Two workers: the first batch misses the cache and fails; the second batch's
  // cache lookup only finishes afterwards and must not reach the agent.
  let releaseLookup;
  const slowLookup = new Promise((resolve) => { releaseLookup = resolve; });
  let lookups = 0;
  const cache = {
    async get() {
      lookups += 1;
      if (lookups === 2) await slowLookup;
      return undefined;
    },
    async set() {},
  };
  const prompts = [];
  const runAgent = async (call) => {
    prompts.push(call.prompt);
    throw new Error('stopped for a safety reason');
  };
  const run = analyzeProject({ scan, runAgent, cache, projectName: 'shop', batchChars: 1, concurrency: 2 });
  await assert.rejects(run, /safety reason/);
  releaseLookup();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(prompts.length, 1);
});

test('starts no batch once a running batch reports that it is stopping', async () => {
  // The first batch reports its failure at once but only rejects after its
  // process has ended; the second batch finishes in between, and the third
  // batch must not start.
  const three = { ...scan, files: [...scan.files, { ...scan.files[0], path: 'src/extra.js' }] };
  const prompts = [];
  const agent = fakeAgent([]);
  const runAgent = async (call) => {
    prompts.push(call.prompt);
    if (prompts.length === 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      const error = new Error('stopped for a safety reason');
      call.onStop(error);
      await new Promise((resolve) => setTimeout(resolve, 50));
      throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
    return agent(call);
  };
  await assert.rejects(analyzeProject({ scan: three, runAgent, projectName: 'shop', batchChars: 1, concurrency: 2 }), /safety reason/);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(prompts.length, 2);
});

test('tells a runner that is still preparing that another batch failed', async () => {
  // The second batch is still setting up when the first one fails; stopped()
  // gives it the error so it does not start the agent.
  const seen = [];
  const runAgent = async (call) => {
    if (seen.length === 0) {
      seen.push(call.stopped());
      await new Promise((resolve) => setTimeout(resolve, 5));
      throw new Error('stopped for a safety reason');
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
    seen.push(call.stopped());
    return fakeAgent([])(call);
  };
  await assert.rejects(analyzeProject({ scan, runAgent, projectName: 'shop', batchChars: 1, concurrency: 2 }), /safety reason/);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(seen[0], null);
  assert.match(seen[1]?.message ?? '', /safety reason/);
});
