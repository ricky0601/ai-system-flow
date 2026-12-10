// A JSON Schema check for the subset src/schemas.js uses, so agent output that
// was not validated by the agent itself is checked before it is cached or used.
// Any other keyword makes the check fail instead of being ignored.
const KEYWORDS = new Set(['type', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'description']);

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

const TYPES = {
  object: isObject,
  array: Array.isArray,
  string: (value) => typeof value === 'string',
  integer: Number.isInteger,
  number: (value) => typeof value === 'number' && Number.isFinite(value),
  boolean: (value) => typeof value === 'boolean',
};

// The whole schema is checked before any value, so an unsupported part fails
// every time instead of only when an answer happens to reach it.
function definitionProblem(schema, at) {
  if (!isObject(schema)) return `${at}: the schema is not an object`;
  for (const key of Object.keys(schema)) {
    if (!KEYWORDS.has(key)) return `${at}: unsupported schema keyword "${key}"`;
  }
  if (schema.type !== undefined && (typeof schema.type !== 'string' || !Object.hasOwn(TYPES, schema.type))) {
    return `${at}: unsupported schema type ${typeof schema.type === 'string' ? `"${schema.type}"` : `(${typeof schema.type})`}`;
  }
  // Values are compared with ===, so only primitive enum members can match.
  if (schema.enum !== undefined && (!Array.isArray(schema.enum) || schema.enum.some((member) => member !== null && typeof member === 'object'))) {
    return `${at}: unsupported schema for enum`;
  }
  if (schema.additionalProperties !== undefined && typeof schema.additionalProperties !== 'boolean') {
    return `${at}: unsupported schema for additionalProperties`;
  }
  if (schema.properties !== undefined && !isObject(schema.properties)) return `${at}: unsupported schema for properties`;
  if (schema.required !== undefined && (!Array.isArray(schema.required) || schema.required.some((key) => typeof key !== 'string'))) {
    return `${at}: unsupported schema for required`;
  }
  if (schema.items !== undefined) {
    const problem = definitionProblem(schema.items, `${at}[]`);
    if (problem) return problem;
  }
  for (const [key, child] of Object.entries(schema.properties ?? {})) {
    const problem = definitionProblem(child, `${at}.${key}`);
    if (problem) return problem;
  }
  return null;
}

function valueProblem(schema, value, at) {
  if (schema.type !== undefined && !TYPES[schema.type](value)) return `${at}: expected ${schema.type}`;
  if (schema.enum !== undefined && !schema.enum.includes(value)) return `${at}: not one of the allowed values`;
  if (Array.isArray(value) && schema.items !== undefined) {
    for (let i = 0; i < value.length; i += 1) {
      const problem = valueProblem(schema.items, value[i], `${at}[${i}]`);
      if (problem) return problem;
    }
  }
  if (isObject(value)) {
    const properties = schema.properties ?? {};
    for (const key of schema.required ?? []) {
      if (!Object.hasOwn(value, key)) return `${at}: missing "${key}"`;
    }
    for (const [key, item] of Object.entries(value)) {
      if (Object.hasOwn(properties, key)) {
        const problem = valueProblem(properties[key], item, `${at}.${key}`);
        if (problem) return problem;
      } else if (schema.additionalProperties === false) {
        return `${at}: unexpected "${key}"`;
      }
    }
  }
  return null;
}

/** Returns the first problem as "<path>: <reason>", or null when value matches schema. */
export function schemaProblem(schema, value) {
  return definitionProblem(schema, '$') ?? valueProblem(schema, value, '$');
}
