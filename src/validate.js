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

/** Returns the first problem as "<path>: <reason>", or null when value matches schema. */
export function schemaProblem(schema, value, at = '$') {
  if (!isObject(schema)) return `${at}: the schema is not an object`;
  for (const key of Object.keys(schema)) {
    if (!KEYWORDS.has(key)) return `${at}: unsupported schema keyword "${key}"`;
  }
  if (schema.additionalProperties !== undefined && typeof schema.additionalProperties !== 'boolean') {
    return `${at}: unsupported schema for additionalProperties`;
  }
  if (schema.type !== undefined) {
    const matches = TYPES[schema.type];
    if (!matches) return `${at}: unsupported schema type "${schema.type}"`;
    if (!matches(value)) return `${at}: expected ${schema.type}`;
  }
  if (schema.enum !== undefined && !schema.enum.includes(value)) return `${at}: not one of the allowed values`;
  if (Array.isArray(value) && schema.items !== undefined) {
    for (let i = 0; i < value.length; i += 1) {
      const problem = schemaProblem(schema.items, value[i], `${at}[${i}]`);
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
        const problem = schemaProblem(properties[key], item, `${at}.${key}`);
        if (problem) return problem;
      } else if (schema.additionalProperties === false) {
        return `${at}: unexpected "${key}"`;
      }
    }
  }
  return null;
}
