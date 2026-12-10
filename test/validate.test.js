import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EXTRACTION_SCHEMA, SYNTHESIS_SCHEMA } from '../src/schemas.js';
import { schemaProblem } from '../src/validate.js';

const evidence = { file: 'a.js', line: 3, quote: 'x' };
const extraction = {
  components: [{ id: 'api:a', name: 'A', kind: 'api', description: 'd', files: ['a.js'] }],
  relations: [{ from: 'api:a', to: 'datastore:db', kind: 'writes', description: 'd', evidence }],
  entrypoints: [{ component: 'api:a', trigger: 'POST /x', evidence }],
};

test('accepts answers that match the extraction and synthesis schemas', () => {
  assert.equal(schemaProblem(EXTRACTION_SCHEMA, extraction), null);
  assert.equal(schemaProblem(EXTRACTION_SCHEMA, { components: [], relations: [], entrypoints: [] }), null);
  const synthesis = {
    overview: 'o',
    components: extraction.components,
    dependencies: [{ from: 'api:a', to: 'datastore:db', kind: 'writes', label: 'l', evidenceIds: ['e1'] }],
    flows: [{ id: 'f', title: 't', summary: 's', trigger: 'POST /x', steps: [{ component: 'api:a', action: 'a', evidenceIds: [] }], gaps: [] }],
  };
  assert.equal(schemaProblem(SYNTHESIS_SCHEMA, synthesis), null);
});

test('names the first place an answer breaks the schema', () => {
  const broken = (change) => {
    const copy = structuredClone(extraction);
    change(copy);
    return schemaProblem(EXTRACTION_SCHEMA, copy);
  };
  assert.equal(broken((x) => delete x.entrypoints), '$: missing "entrypoints"');
  assert.equal(broken((x) => { x.extra = 1; }), '$: unexpected "extra"');
  assert.equal(broken((x) => { x.components[0].kind = 'widget'; }), '$.components[0].kind: not one of the allowed values');
  assert.equal(broken((x) => { x.relations[0].evidence.line = 2.5; }), '$.relations[0].evidence.line: expected integer');
  assert.equal(broken((x) => { x.components[0].files = 'a.js'; }), '$.components[0].files: expected array');
  assert.equal(broken((x) => { x.components[0].files = [1]; }), '$.components[0].files[0]: expected string');
  assert.equal(schemaProblem(EXTRACTION_SCHEMA, null), '$: expected object');
  assert.equal(schemaProblem(EXTRACTION_SCHEMA, []), '$: expected object');
});

test('refuses schemas it cannot fully check', () => {
  assert.match(schemaProblem({ type: 'string', pattern: 'x' }, 'x'), /unsupported schema keyword "pattern"/);
  assert.match(schemaProblem({ type: 'null' }, null), /unsupported schema type "null"/);
  assert.match(schemaProblem({ type: 'object', additionalProperties: { type: 'string' } }, {}), /unsupported schema for additionalProperties/);
  assert.match(schemaProblem({ enum: [{ x: 1 }] }, { x: 1 }), /unsupported schema for enum/);
  assert.match(schemaProblem({ enum: [['a']] }, ['a']), /unsupported schema for enum/);
  assert.match(schemaProblem({ enum: 'a' }, 'a'), /unsupported schema for enum/);
  assert.match(schemaProblem({ type: 'array', items: true }, []), /\$\[\]: the schema is not an object/);
  for (const type of ['constructor', '__proto__', 'toString']) {
    assert.match(schemaProblem({ type }, {}), /unsupported schema type/, type);
  }
  // Non-string types are not coerced to a type name.
  assert.match(schemaProblem({ type: ['string'] }, 'a'), /unsupported schema type \(object\)/);
  assert.match(schemaProblem({ type: { toString: null } }, 'a'), /unsupported schema type \(object\)/);
});

test('checks numbers, booleans, primitive enums, and explicitly allowed extra properties', () => {
  const schema = {
    type: 'object',
    properties: { n: { type: 'number' }, b: { type: 'boolean' }, e: { enum: ['a', 1, null] } },
    additionalProperties: true,
  };
  assert.equal(schemaProblem(schema, { n: 1.5, b: false, e: null, extra: 'kept' }), null);
  assert.equal(schemaProblem(schema, { n: Infinity }), '$.n: expected number');
  assert.equal(schemaProblem(schema, { n: '1' }), '$.n: expected number');
  assert.equal(schemaProblem(schema, { b: 'false' }), '$.b: expected boolean');
  assert.equal(schemaProblem(schema, { e: '1' }), '$.e: not one of the allowed values');
});

test('refuses an unsupported schema part even when the answer does not reach it', () => {
  const schema = { type: 'object', properties: { list: { type: 'array', items: { type: 'string', pattern: 'x' } } } };
  assert.equal(schemaProblem(schema, { list: [] }), '$.list[]: unsupported schema keyword "pattern"');
  assert.equal(schemaProblem(schema, {}), '$.list[]: unsupported schema keyword "pattern"');
  // Malformed property lists fail the same way whether or not the answer is an object.
  const nested = (inner) => ({ type: 'object', properties: { inner } });
  for (const answer of [{}, 'x']) {
    assert.equal(schemaProblem(nested({ type: 'object', required: 'ab' }), answer), '$.inner: unsupported schema for required');
    assert.equal(schemaProblem(nested({ type: 'object', required: {} }), answer), '$.inner: unsupported schema for required');
    assert.equal(schemaProblem(nested({ type: 'object', required: [1] }), answer), '$.inner: unsupported schema for required');
    assert.equal(schemaProblem(nested({ type: 'object', properties: null }), answer), '$.inner: unsupported schema for properties');
    assert.equal(schemaProblem(nested({ type: 'object', properties: [] }), answer), '$.inner: unsupported schema for properties');
  }
});
