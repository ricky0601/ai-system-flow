import { createHash } from 'node:crypto';
import { buildBatches } from './batches.js';
import { normalizeFilePath, verifyEvidence } from './evidence.js';
import { componentTarget, extractionPrompt, synthesisPrompt } from './prompts.js';
import { COMPONENT_KINDS, EXTRACTION_SCHEMA, RELATION_KINDS, SYNTHESIS_SCHEMA } from './schemas.js';

export const ANALYSIS_VERSION = 1;
const MAX_SYNTHESIS_CHARS = 600_000;

export class AnalysisError extends Error {
  constructor(message) {
    super(message);
    this.name = 'AnalysisError';
  }
}

const EMPTY_USAGE = Object.freeze({ inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0 });

function addUsage(total, usage) {
  const sum = { ...total };
  for (const key of Object.keys(EMPTY_USAGE)) sum[key] += Number(usage?.[key]) || 0;
  return sum;
}

export function formatDuration(ms) {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s`;
}

/**
 * Calls the agent unless the same agent and model answered the same prompt and
 * schema before. Answers from different agents or models never share an entry.
 * Results are cached as soon as they arrive, so a failed run resumes where it
 * stopped.
 */
async function callAgent({ prompt, schema, runAgent, cache, now, agent, model, keySource = prompt, stop = null }) {
  const key = createHash('sha256').update(JSON.stringify({ agent, model, prompt: keySource, schema })).digest('hex');
  const cached = cache ? await cache.get(key) : undefined;
  if (cached !== undefined) return { output: cached, reused: true, durationMs: 0, usage: { ...EMPTY_USAGE } };
  // Another call may have failed while the cache was read.
  if (stop?.error) throw stop.error;
  const started = now().getTime();
  const onStop = stop ? (error) => { stop.error ??= error; } : undefined;
  const stopped = stop ? () => stop.error : undefined;
  const { output, usage } = await runAgent({ prompt, schema, onStop, stopped });
  if (cache) await cache.set(key, output);
  return { output, reused: false, durationMs: now().getTime() - started, usage: addUsage(EMPTY_USAGE, usage) };
}

/**
 * Two-stage analysis: every batch of files is turned into cited facts, the
 * citations are checked against the source, then the agent synthesizes the
 * architecture and workflows from the verified facts only.
 *
 * runAgent({ prompt, schema, onStop, stopped }) resolves to { output, usage }; it
 * may call onStop(error) as soon as it knows it will fail, before it has cleaned
 * up, and must not start the agent once stopped() returns an error.
 * cache, when given, is { get(key), set(key, value) }.
 * previous is the last saved analysis; its names guide the synthesis so the
 * map stays stable between runs.
 */
export async function analyzeProject({
  scan,
  runAgent,
  projectName,
  cache = null,
  previous = null,
  language = 'en',
  agent = 'codex',
  model = undefined,
  onProgress = () => {},
  batchChars = 150_000,
  concurrency = 4,
  now = () => new Date(),
}) {
  const startedAt = now().getTime();
  const batches = buildBatches(scan.files, batchChars);
  if (batches.length === 0) throw new AnalysisError('No readable text files were found in the configured include paths.');
  const fileIndex = new Map(scan.files.map((file) => [file.path, file]));

  onProgress(`Extracting facts from ${batches.length} batch(es)...`);
  let completed = 0;
  const stop = { error: null };
  const calls = await mapLimit(batches, concurrency, stop, async (batch) => {
    const call = await callAgent({ prompt: extractionPrompt(batch), schema: EXTRACTION_SCHEMA, runAgent, cache, now, agent, model, stop });
    completed += 1;
    onProgress(`  batch ${completed}/${batches.length} ${call.reused ? 'reused from cache' : `done in ${formatDuration(call.durationMs)}`}`);
    return call;
  });

  const facts = collectFacts(batches, calls.map((call) => call.output), fileIndex);
  const factsJson = compactFacts(scan.files, facts);
  if (factsJson.length > MAX_SYNTHESIS_CHARS) {
    throw new AnalysisError('The project produced too many facts to synthesize in one pass. Narrow "include" or extend "exclude" in ai-system-flow.config.json.');
  }

  onProgress('Synthesizing architecture and workflows...');
  const target = componentTarget(scan.files.length);
  // The cache key ignores the continuity hints: unchanged facts reuse the
  // previous synthesis instead of re-running it only because the hints moved.
  const synthesis = await callAgent({
    prompt: synthesisPrompt(factsJson, { target, language, projectName, previous: continuityHints(previous, language) }),
    keySource: synthesisPrompt(factsJson, { target, language, projectName }),
    schema: SYNTHESIS_SCHEMA,
    runAgent,
    cache,
    now,
    agent,
    model,
  });
  onProgress(`  synthesis ${synthesis.reused ? 'reused from cache' : `done in ${formatDuration(synthesis.durationMs)}`}`);

  const all = [...calls, synthesis];
  const metrics = {
    durationMs: now().getTime() - startedAt,
    agentCalls: all.filter((call) => !call.reused).length,
    reusedCalls: all.filter((call) => call.reused).length,
    usage: all.reduce((sum, call) => addUsage(sum, call.usage), { ...EMPTY_USAGE }),
    batches: batches.map((batch, index) => ({
      files: batch.files.length,
      chars: batch.text.length,
      reused: calls[index].reused,
      durationMs: calls[index].durationMs,
      usage: calls[index].usage,
    })),
    synthesis: { chars: factsJson.length, reused: synthesis.reused, durationMs: synthesis.durationMs, usage: synthesis.usage },
  };
  return finalizeAnalysis({ synthesis: synthesis.output, facts, scan, projectName, language, agent, batchCount: batches.length, generatedAt: now().toISOString(), metrics });
}

// Names from a run in another language would pull the new run back to that
// language, so only the ids carry over then.
function continuityHints(previous, language) {
  if (previous?.version !== ANALYSIS_VERSION || !Array.isArray(previous.components) || previous.components.length === 0) return null;
  const sameLanguage = (previous.language ?? 'en') === language;
  return {
    components: previous.components.map((c) => (sameLanguage ? [c.id, c.kind, c.name] : [c.id, c.kind])),
    flows: list(previous.flows).map((f) => (sameLanguage ? [f.id, f.title] : [f.id])),
  };
}

const WARNINGS = {
  en: {
    discarded: (n) => `${n} extracted fact(s) were discarded because the cited source line did not match.`,
    droppedDependencies: (n) => `${n} connection(s) referenced undefined components and were removed.`,
    unknownEvidence: (n) => `${n} evidence reference(s) did not match any verified fact and were removed.`,
    unknownComponents: (n) => `${n} workflow step(s) reference an undefined component.`,
  },
  ko: {
    discarded: (n) => `인용한 코드 줄이 실제와 맞지 않아 추출된 사실 ${n}건을 버렸습니다.`,
    droppedDependencies: (n) => `정의되지 않은 구성 요소를 가리키는 연결 ${n}건을 제거했습니다.`,
    unknownEvidence: (n) => `확인된 사실과 맞지 않는 근거 참조 ${n}건을 제거했습니다.`,
    unknownComponents: (n) => `워크플로우 단계 ${n}개가 정의되지 않은 구성 요소를 가리킵니다.`,
  },
};

function collectFacts(batches, extractions, fileIndex) {
  const evidence = new Map();
  const components = new Map();
  const relations = [];
  const entrypoints = [];
  let discarded = 0;

  const addEvidence = (raw, allowedFiles) => {
    const verified = verifyEvidence(raw, fileIndex, allowedFiles);
    if (!verified) {
      discarded += 1;
      return null;
    }
    const id = `E${evidence.size + 1}`;
    evidence.set(id, verified);
    return id;
  };

  batches.forEach((batch, index) => {
    const output = extractions[index] ?? {};
    const allowedFiles = new Set(batch.files);

    for (const raw of list(output.components)) {
      const id = text(raw.id);
      if (!id) continue;
      const files = list(raw.files).map(normalizeFilePath).filter((file) => fileIndex.has(file));
      const existing = components.get(id);
      if (existing) {
        for (const file of files) existing.files.add(file);
        if (!existing.description) existing.description = text(raw.description);
      } else {
        components.set(id, { id, name: text(raw.name) || id, kind: oneOf(raw.kind, COMPONENT_KINDS, 'module'), description: text(raw.description), files: new Set(files) });
      }
    }
    for (const raw of list(output.relations)) {
      const evidenceId = addEvidence(raw.evidence, allowedFiles);
      if (evidenceId) relations.push({ evidenceId, from: text(raw.from), to: text(raw.to), kind: oneOf(raw.kind, RELATION_KINDS, 'calls'), description: text(raw.description) });
    }
    for (const raw of list(output.entrypoints)) {
      const evidenceId = addEvidence(raw.evidence, allowedFiles);
      if (evidenceId) entrypoints.push({ evidenceId, component: text(raw.component), trigger: text(raw.trigger) });
    }
  });

  return { evidence, components, relations, entrypoints, discarded };
}

function compactFacts(files, facts) {
  return JSON.stringify({
    files: files.map((file) => file.path),
    components: [...facts.components.values()].map((c) => [c.id, c.kind, c.name, truncate(c.description, 200)]),
    relations: facts.relations.map((r) => [r.evidenceId, r.from, r.kind, r.to, truncate(r.description, 160)]),
    entrypoints: facts.entrypoints.map((e) => [e.evidenceId, e.component, truncate(e.trigger, 160)]),
  });
}

function finalizeAnalysis({ synthesis, facts, scan, projectName, language, agent, batchCount, generatedAt, metrics }) {
  const say = WARNINGS[language] ?? WARNINGS.en;
  const knownFiles = new Set(scan.files.map((file) => file.path));
  const warnings = [];
  const usedEvidence = new Set();
  let unknownEvidence = 0;
  let unknownComponents = 0;

  const pickEvidence = (ids) => {
    const picked = [];
    for (const raw of list(ids)) {
      const id = text(raw);
      if (!facts.evidence.has(id)) {
        unknownEvidence += 1;
      } else if (!picked.includes(id)) {
        picked.push(id);
        usedEvidence.add(id);
      }
    }
    return picked;
  };

  const components = [];
  const componentIds = new Set();
  for (const raw of list(synthesis?.components)) {
    const id = text(raw.id);
    if (!id || componentIds.has(id)) continue;
    componentIds.add(id);
    components.push({
      id,
      name: text(raw.name) || id,
      kind: oneOf(raw.kind, COMPONENT_KINDS, 'module'),
      description: text(raw.description),
      files: [...new Set(list(raw.files).map(normalizeFilePath).filter((file) => knownFiles.has(file)))],
    });
  }

  const dependencies = [];
  let droppedDependencies = 0;
  for (const raw of list(synthesis?.dependencies)) {
    const from = text(raw.from);
    const to = text(raw.to);
    if (!componentIds.has(from) || !componentIds.has(to)) {
      droppedDependencies += 1;
      continue;
    }
    const evidence = pickEvidence(raw.evidenceIds);
    dependencies.push({ from, to, kind: oneOf(raw.kind, RELATION_KINDS, 'calls'), label: text(raw.label), evidence, status: evidence.length ? 'verified' : 'inferred' });
  }

  const flows = [];
  const flowIds = new Set();
  list(synthesis?.flows).forEach((raw, index) => {
    let id = slug(text(raw.id)) || `flow-${index + 1}`;
    while (flowIds.has(id)) id = `${id}-${index + 1}`;
    flowIds.add(id);
    const steps = list(raw.steps).map((step) => {
      const componentId = text(step.component);
      const component = componentIds.has(componentId) ? componentId : null;
      if (!component) unknownComponents += 1;
      const evidence = pickEvidence(step.evidenceIds);
      return { component, action: text(step.action), evidence, status: evidence.length ? 'verified' : 'inferred' };
    });
    const verified = steps.filter((step) => step.status === 'verified').length;
    flows.push({
      id,
      title: text(raw.title) || `Workflow ${index + 1}`,
      summary: text(raw.summary),
      trigger: text(raw.trigger),
      steps,
      gaps: list(raw.gaps).map(text).filter(Boolean),
      status: steps.length > 0 && verified === steps.length ? 'verified' : verified > 0 ? 'partial' : 'inferred',
    });
  });

  if (facts.discarded) warnings.push(say.discarded(facts.discarded));
  if (droppedDependencies) warnings.push(say.droppedDependencies(droppedDependencies));
  if (unknownEvidence) warnings.push(say.unknownEvidence(unknownEvidence));
  if (unknownComponents) warnings.push(say.unknownComponents(unknownComponents));

  return {
    version: ANALYSIS_VERSION,
    generatedAt,
    language,
    project: { name: projectName },
    agent: { type: agent },
    overview: text(synthesis?.overview),
    components,
    dependencies,
    flows,
    evidence: Object.fromEntries([...usedEvidence].map((id) => [id, facts.evidence.get(id)])),
    coverage: {
      files: scan.files.map((file) => ({ path: file.path, bytes: file.bytes, lines: file.lines.length })),
      skipped: scan.skipped,
      totals: scan.totals,
      redactions: scan.redactions,
      batches: batchCount,
      extracted: { components: facts.components.size, relations: facts.relations.length, entrypoints: facts.entrypoints.length },
    },
    warnings,
    metrics,
  };
}

async function mapLimit(items, limit, stop, fn) {
  const results = new Array(items.length);
  let next = 0;
  // After a failure no further item starts: a run stopped for a safety reason
  // must not send the remaining batches.
  const worker = async () => {
    while (!stop.error && next < items.length) {
      const index = next;
      next += 1;
      try {
        results[index] = await fn(items[index], index);
      } catch (error) {
        stop.error ??= error;
        throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

function list(value) {
  return Array.isArray(value) ? value : [];
}

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function oneOf(value, allowed, fallback) {
  return allowed.includes(value) ? value : fallback;
}

function truncate(value, max) {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

function slug(value) {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}
