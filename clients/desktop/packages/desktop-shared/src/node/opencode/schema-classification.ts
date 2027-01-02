import Ajv, { type Options } from 'ajv';
import Ajv2019 from 'ajv/dist/2019';
import Ajv2020 from 'ajv/dist/2020';
import draft7MetaSchema from 'ajv/dist/refs/json-schema-draft-07.json';
import { fullFormats } from 'ajv-formats/dist/formats';
import {
  SUBSCHEMA_KEYWORDS,
  SUBSCHEMA_MAP_KEYWORDS,
} from '../../json-schema-positions';

export type McpSchemaInputClassification =
  | 'valid'
  | 'invalid'
  | 'unsupported'
  | 'error';

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function ajvForDialect(declared: unknown): Ajv | undefined {
  const dialect =
    typeof declared === 'string' ? declared.replace(/#$/, '') : declared;
  const options: Options = {
    allErrors: false,
    strict: false,
    strictSchema: 'log',
    logger: false,
    ownProperties: true,
  };
  let ajv: Ajv | undefined;
  if (
    dialect === undefined ||
    dialect === 'https://json-schema.org/draft/2020-12/schema'
  )
    ajv = new Ajv2020(options);
  else if (dialect === 'https://json-schema.org/draft/2019-09/schema')
    ajv = new Ajv2019(options);
  else if (
    dialect === 'http://json-schema.org/draft-07/schema' ||
    dialect === 'https://json-schema.org/draft-07/schema'
  )
    ajv = new Ajv(options);
  if (!ajv) return undefined;
  if (dialect === 'https://json-schema.org/draft-07/schema')
    ajv.addMetaSchema(
      draft7MetaSchema,
      'https://json-schema.org/draft-07/schema',
    );
  for (const [name, format] of Object.entries(fullFormats))
    ajv.addFormat(name, format);
  return ajv;
}

const PCRE_IDENTITY_ESCAPE = new Set('"#%&\';@_`~');
class PatternCollision extends Error {}

function defineEntry(
  target: Record<string, unknown>,
  key: string,
  value: unknown,
): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function normalizePattern(pattern: string): string {
  return pattern.replace(/\\([\s\S])/g, (escape: string, next: string) =>
    PCRE_IDENTITY_ESCAPE.has(next) ? next : escape,
  );
}

function normalizePatternKeys(
  map: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, schema] of Object.entries(map)) {
    const key = normalizePattern(name);
    if (Object.prototype.hasOwnProperty.call(out, key))
      throw new PatternCollision();
    defineEntry(out, key, normalizeSchema(schema));
  }
  return out;
}

function normalizeSchemaMap(
  map: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, schema] of Object.entries(map))
    defineEntry(out, name, normalizeSchema(schema));
  return out;
}

function normalizeKeyword(key: string, value: unknown): unknown {
  if (key === 'pattern' && typeof value === 'string')
    return normalizePattern(value);
  if (key === 'patternProperties' && record(value))
    return normalizePatternKeys(value);
  if (SUBSCHEMA_MAP_KEYWORDS.has(key) && record(value))
    return normalizeSchemaMap(value);
  if (SUBSCHEMA_KEYWORDS.has(key))
    return Array.isArray(value)
      ? value.map(normalizeSchema)
      : normalizeSchema(value);
  return value;
}

function normalizeSchema(value: unknown): unknown {
  if (!record(value)) return value;
  const copy: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value))
    defineEntry(copy, key, normalizeKeyword(key, child));
  return copy;
}

export function classifyMcpSchemaInput(
  request: unknown,
): McpSchemaInputClassification {
  if (
    !record(request) ||
    typeof request.schema !== 'string' ||
    typeof request.input !== 'string'
  )
    return 'error';
  let schema: unknown;
  let input: unknown;
  try {
    schema = JSON.parse(request.schema);
    input = JSON.parse(request.input);
  } catch {
    return 'error';
  }
  if (!record(schema) && typeof schema !== 'boolean') return 'unsupported';
  const ajv = ajvForDialect(record(schema) ? schema.$schema : undefined);
  if (!ajv) return 'unsupported';
  let compiled: unknown = schema;
  try {
    if (request.lenientPatterns === true) compiled = normalizeSchema(schema);
  } catch {
    return 'unsupported';
  }
  let check: ReturnType<typeof ajv.compile>;
  try {
    if (!record(compiled) && typeof compiled !== 'boolean')
      return 'unsupported';
    check = ajv.compile(compiled);
  } catch {
    return 'unsupported';
  }
  if ('$async' in check && check.$async) return 'unsupported';
  try {
    return check(input) === true ? 'valid' : 'invalid';
  } catch {
    return 'error';
  }
}
