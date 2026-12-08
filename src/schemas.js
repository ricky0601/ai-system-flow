export const COMPONENT_KINDS = Object.freeze([
  'entrypoint', 'ui', 'api', 'service', 'module', 'worker', 'job',
  'datastore', 'queue', 'external', 'config', 'infrastructure',
]);

export const RELATION_KINDS = Object.freeze([
  'calls', 'imports', 'routes_to', 'publishes', 'subscribes', 'reads',
  'writes', 'triggers', 'renders', 'configures', 'deploys',
]);

const string = { type: 'string' };
const strings = { type: 'array', items: string };

function object(properties) {
  return { type: 'object', properties, required: Object.keys(properties), additionalProperties: false };
}

const evidence = object({ file: string, line: { type: 'integer' }, quote: string });
const component = object({
  id: string,
  name: string,
  kind: { type: 'string', enum: [...COMPONENT_KINDS] },
  description: string,
  files: strings,
});
const relationKind = { type: 'string', enum: [...RELATION_KINDS] };

export const EXTRACTION_SCHEMA = object({
  components: { type: 'array', items: component },
  relations: { type: 'array', items: object({ from: string, to: string, kind: relationKind, description: string, evidence }) },
  entrypoints: { type: 'array', items: object({ component: string, trigger: string, evidence }) },
});

export const SYNTHESIS_SCHEMA = object({
  overview: string,
  components: { type: 'array', items: component },
  dependencies: { type: 'array', items: object({ from: string, to: string, kind: relationKind, label: string, evidenceIds: strings }) },
  flows: {
    type: 'array',
    items: object({
      id: string,
      title: string,
      summary: string,
      trigger: string,
      steps: { type: 'array', items: object({ component: string, action: string, evidenceIds: strings }) },
      gaps: strings,
    }),
  },
});
