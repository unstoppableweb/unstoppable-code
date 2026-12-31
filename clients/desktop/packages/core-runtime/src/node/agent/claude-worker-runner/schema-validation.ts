import {
  canopyJsonValueSchemaWithin,
  WORKER_AGENT_CLAUDE_WORKER_RESULT_MAX_TEXT,
  type CanopyJsonValue,
} from '@canopy/protocol/canopy-core';

const MAX_DEPTH = 32;
const MAX_SCHEMA_NODES = 512;
const MAX_VALIDATION_STEPS = 10_000;
const STRING_SCAN_CHUNK_UNITS = 1_024;
const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const VALID_JSON_TYPES = new Set([
  'null',
  'boolean',
  'string',
  'number',
  'integer',
  'array',
  'object',
]);
const ALLOWED_KEYWORDS = new Set([
  '$schema',
  'title',
  'description',
  'default',
  'type',
  'const',
  'enum',
  'minLength',
  'maxLength',
  'minimum',
  'maximum',
  'minItems',
  'maxItems',
  'items',
  'properties',
  'required',
  'additionalProperties',
  'anyOf',
  'oneOf',
  'allOf',
]);

/** Wire-aligned 256 KiB UTF-8 JSON schema for `ReportStructuredResult`. */
export const CLAUDE_WORKER_STRUCTURED_RESULT_JSON_SCHEMA =
  canopyJsonValueSchemaWithin(WORKER_AGENT_CLAUDE_WORKER_RESULT_MAX_TEXT);

export type StructuredOutputValidation =
  | { readonly ok: true }
  | { readonly ok: false; readonly error: string };

export type StructuredOutputReportValidation =
  | { readonly ok: true; readonly value: CanopyJsonValue }
  | { readonly ok: false; readonly error: string };

type Subschema = Record<string, unknown> | boolean;
interface Budget {
  steps: number;
  readonly maxSteps: number;
  readonly codePointLengths: Map<string, number>;
}
type FailureOutcome = {
  readonly ok: false;
  readonly error: string;
  readonly exhausted?: true;
};
type Outcome = { readonly ok: true } | FailureOutcome;

const isPlainObject = (v: unknown): v is Record<string, unknown> => {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const proto: unknown = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};

const isNonNegInt = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

function charge(
  budget: Budget,
  path: string,
  units = 1,
): FailureOutcome | null {
  budget.steps += units;
  return budget.steps > budget.maxSteps
    ? {
        ok: false,
        error: `${path}: structured output validation work budget exceeded`,
        exhausted: true,
      }
    : null;
}

function measureCodePointLength(
  value: string,
  path: string,
  budget: Budget,
): { readonly ok: true; readonly length: number } | FailureOutcome {
  const cached = budget.codePointLengths.get(value);
  if (cached !== undefined) return { ok: true, length: cached };
  const cost = Math.max(1, Math.ceil(value.length / STRING_SCAN_CHUNK_UNITS));
  const over = charge(budget, path, cost);
  if (over) return over;
  let count = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i += 1;
    }
    count += 1;
  }
  budget.codePointLengths.set(value, count);
  return { ok: true, length: count };
}

function checkSafeKeys(
  value: unknown,
  depth: number,
  budget: Budget,
): 'ok' | 'unsafe' | 'exhausted' {
  if (depth > MAX_DEPTH) return 'unsafe';
  budget.steps += 1;
  if (budget.steps > budget.maxSteps) return 'exhausted';
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const res = checkSafeKeys(value[i], depth + 1, budget);
      if (res !== 'ok') return res;
    }
    return 'ok';
  }
  if (typeof value !== 'object' || value === null) {
    return value === null ||
      typeof value === 'boolean' ||
      typeof value === 'string' ||
      (typeof value === 'number' && Number.isFinite(value))
      ? 'ok'
      : 'unsafe';
  }
  if (!isPlainObject(value)) return 'unsafe';
  for (const key in value) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
    budget.steps += 1;
    if (budget.steps > budget.maxSteps) return 'exhausted';
    if (PROTOTYPE_KEYS.has(key)) return 'unsafe';
    const res = checkSafeKeys(value[key], depth + 1, budget);
    if (res !== 'ok') return res;
  }
  return 'ok';
}

function isValidSubschema(
  candidate: unknown,
  depth: number,
  budget: Budget,
  isRoot: boolean,
): candidate is Subschema {
  if (depth > MAX_DEPTH) return false;
  budget.steps += 1;
  if (budget.steps > budget.maxSteps) return false;
  if (typeof candidate === 'boolean') return !isRoot;
  if (!isPlainObject(candidate)) return false;

  // MCP `tools/list` (`ToolSchema.shape.inputSchema`) requires root `type: "object"`
  // and plain-object entries directly under root `properties` (never booleans).
  if (isRoot && candidate.type !== 'object') return false;

  for (const key in candidate) {
    if (!Object.prototype.hasOwnProperty.call(candidate, key)) continue;
    budget.steps += 1;
    if (
      budget.steps > budget.maxSteps ||
      PROTOTYPE_KEYS.has(key) ||
      !ALLOWED_KEYWORDS.has(key)
    )
      return false;
    const val = candidate[key];
    switch (key) {
      case '$schema':
      case 'title':
      case 'description':
        if (typeof val !== 'string') return false;
        break;
      case 'default':
      case 'const':
        if (checkSafeKeys(val, depth + 1, budget) !== 'ok') return false;
        break;
      case 'type':
        if (typeof val === 'string') {
          if (!VALID_JSON_TYPES.has(val)) return false;
        } else if (!isRoot && Array.isArray(val) && val.length > 0) {
          for (const entry of val) {
            budget.steps += 1;
            if (
              budget.steps > budget.maxSteps ||
              typeof entry !== 'string' ||
              !VALID_JSON_TYPES.has(entry)
            )
              return false;
          }
        } else {
          return false;
        }
        break;
      case 'enum':
        if (!Array.isArray(val) || val.length === 0) return false;
        for (const item of val) {
          if (checkSafeKeys(item, depth + 1, budget) !== 'ok') return false;
        }
        break;
      case 'minLength':
      case 'maxLength':
      case 'minItems':
      case 'maxItems':
        if (!isNonNegInt(val)) return false;
        break;
      case 'minimum':
      case 'maximum':
        if (typeof val !== 'number' || !Number.isFinite(val)) return false;
        break;
      case 'items':
      case 'additionalProperties':
        if (!isValidSubschema(val, depth + 1, budget, false)) return false;
        break;
      case 'required':
        if (!Array.isArray(val)) return false;
        for (const req of val) {
          budget.steps += 1;
          if (
            budget.steps > budget.maxSteps ||
            typeof req !== 'string' ||
            PROTOTYPE_KEYS.has(req)
          )
            return false;
        }
        break;
      case 'properties':
        if (!isPlainObject(val)) return false;
        for (const propKey in val) {
          if (!Object.prototype.hasOwnProperty.call(val, propKey)) continue;
          if (PROTOTYPE_KEYS.has(propKey)) return false;
          const propSchema = val[propKey];
          if (isRoot && !isPlainObject(propSchema)) return false;
          if (!isValidSubschema(propSchema, depth + 1, budget, false))
            return false;
        }
        break;
      case 'anyOf':
      case 'oneOf':
      case 'allOf':
        if (!Array.isArray(val) || val.length === 0) return false;
        for (const branch of val) {
          if (!isValidSubschema(branch, depth + 1, budget, false)) return false;
        }
        break;
      default:
        return false;
    }
  }
  return true;
}

/** Checks that `candidate` is an MCP-advertisable closed-dialect root schema. */
export function isValidStructuredOutputRootSchema(
  candidate: unknown,
): candidate is Record<string, unknown> {
  if (!isPlainObject(candidate)) return false;
  return isValidSubschema(
    candidate,
    0,
    { steps: 0, maxSteps: MAX_SCHEMA_NODES, codePointLengths: new Map() },
    true,
  );
}

/** Parses and validates a JSON-encoded structured output root schema. */
export function parseStructuredOutputSchema(
  jsonText: string,
): Record<string, unknown> | null {
  if (
    typeof jsonText !== 'string' ||
    Buffer.byteLength(jsonText, 'utf8') >
      WORKER_AGENT_CLAUDE_WORKER_RESULT_MAX_TEXT
  )
    return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return null;
  }
  return isValidStructuredOutputRootSchema(parsed) ? parsed : null;
}

function matchesType(typeName: string, value: unknown): boolean {
  switch (typeName) {
    case 'null':
      return value === null;
    case 'boolean':
      return typeof value === 'boolean';
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'array':
      return Array.isArray(value);
    case 'object':
      return isPlainObject(value);
    default:
      return false;
  }
}

function deepEqual(
  left: unknown,
  right: unknown,
  depth: number,
  budget: Budget,
): 'equal' | 'not_equal' | 'exhausted' {
  if (depth > MAX_DEPTH) return 'not_equal';
  budget.steps += 1;
  if (budget.steps > budget.maxSteps) return 'exhausted';
  if (left === right) return 'equal';
  if (Array.isArray(left) && Array.isArray(right)) {
    if (left.length !== right.length) return 'not_equal';
    for (let i = 0; i < left.length; i += 1) {
      const cmp = deepEqual(left[i], right[i], depth + 1, budget);
      if (cmp !== 'equal') return cmp;
    }
    return 'equal';
  }
  if (isPlainObject(left) && isPlainObject(right)) {
    let leftCount = 0;
    for (const key in left) {
      if (!Object.prototype.hasOwnProperty.call(left, key)) continue;
      budget.steps += 1;
      if (budget.steps > budget.maxSteps) return 'exhausted';
      leftCount += 1;
      if (!Object.prototype.hasOwnProperty.call(right, key)) return 'not_equal';
      const cmp = deepEqual(left[key], right[key], depth + 1, budget);
      if (cmp !== 'equal') return cmp;
    }
    let rightCount = 0;
    for (const key in right) {
      if (!Object.prototype.hasOwnProperty.call(right, key)) continue;
      budget.steps += 1;
      if (budget.steps > budget.maxSteps) return 'exhausted';
      rightCount += 1;
      if (rightCount > leftCount) return 'not_equal';
    }
    return rightCount === leftCount ? 'equal' : 'not_equal';
  }
  return 'not_equal';
}

function validateNode(
  schema: Subschema,
  value: unknown,
  path: string,
  depth: number,
  budget: Budget,
): Outcome {
  if (depth > MAX_DEPTH)
    return { ok: false, error: `${path}: exceeds maximum nesting depth` };
  const over = charge(budget, path);
  if (over) return over;
  if (typeof schema === 'boolean') {
    return schema
      ? { ok: true }
      : { ok: false, error: `${path}: disallowed by boolean schema` };
  }

  if (Object.prototype.hasOwnProperty.call(schema, 'const')) {
    const cmp = deepEqual(value, schema.const, 0, budget);
    if (cmp === 'exhausted')
      return {
        ok: false,
        error: `${path}: structured output validation work budget exceeded`,
        exhausted: true,
      };
    if (cmp !== 'equal')
      return { ok: false, error: `${path}: does not match const value` };
  }

  if (Array.isArray(schema.enum)) {
    let found = false;
    for (const candidate of schema.enum) {
      const cmp = deepEqual(value, candidate, 0, budget);
      if (cmp === 'exhausted')
        return {
          ok: false,
          error: `${path}: structured output validation work budget exceeded`,
          exhausted: true,
        };
      if (cmp === 'equal') {
        found = true;
        break;
      }
    }
    if (!found) return { ok: false, error: `${path}: value is not in enum` };
  }

  if (typeof schema.type === 'string') {
    if (!matchesType(schema.type, value))
      return { ok: false, error: `${path}: expected type ${schema.type}` };
  } else if (Array.isArray(schema.type)) {
    let ok = false;
    for (const entry of schema.type) {
      const lim = charge(budget, path);
      if (lim) return lim;
      if (typeof entry === 'string' && matchesType(entry, value)) {
        ok = true;
        break;
      }
    }
    if (!ok) return { ok: false, error: `${path}: unexpected type` };
  }

  if (typeof value === 'string') {
    if (
      typeof schema.minLength === 'number' ||
      typeof schema.maxLength === 'number'
    ) {
      const measured = measureCodePointLength(value, path, budget);
      if (!measured.ok) return measured;
      if (
        typeof schema.minLength === 'number' &&
        measured.length < schema.minLength
      )
        return { ok: false, error: `${path}: string shorter than minLength` };
      if (
        typeof schema.maxLength === 'number' &&
        measured.length > schema.maxLength
      )
        return { ok: false, error: `${path}: string longer than maxLength` };
    }
  }

  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum)
      return { ok: false, error: `${path}: number below minimum` };
    if (typeof schema.maximum === 'number' && value > schema.maximum)
      return { ok: false, error: `${path}: number above maximum` };
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems)
      return { ok: false, error: `${path}: array shorter than minItems` };
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems)
      return { ok: false, error: `${path}: array longer than maxItems` };
    if (typeof schema.items === 'boolean' || isPlainObject(schema.items)) {
      const itemSchema: Subschema = schema.items;
      for (let i = 0; i < value.length; i += 1) {
        const res = validateNode(
          itemSchema,
          value[i],
          `${path}[${i}]`,
          depth + 1,
          budget,
        );
        if (!res.ok) return res;
      }
    }
  }

  if (isPlainObject(value)) {
    const props = isPlainObject(schema.properties)
      ? schema.properties
      : undefined;
    if (Array.isArray(schema.required)) {
      for (const req of schema.required) {
        const lim = charge(budget, path);
        if (lim) return lim;
        if (
          typeof req === 'string' &&
          !Object.prototype.hasOwnProperty.call(value, req)
        )
          return {
            ok: false,
            error: `${path}: missing required property "${req}"`,
          };
      }
    }
    for (const key in value) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
      const lim = charge(budget, path);
      if (lim) return lim;
      if (PROTOTYPE_KEYS.has(key))
        return { ok: false, error: `${path}: disallowed property name` };
      const entryVal = value[key];
      if (props && Object.prototype.hasOwnProperty.call(props, key)) {
        const propSchema = props[key];
        if (typeof propSchema === 'boolean' || isPlainObject(propSchema)) {
          const res = validateNode(
            propSchema,
            entryVal,
            `${path}.${key}`,
            depth + 1,
            budget,
          );
          if (!res.ok) return res;
        }
      } else if (schema.additionalProperties === false) {
        // Redact payload-defined key names so retry errors never leak them.
        return {
          ok: false,
          error: `${path}.<property>: additional property is not allowed`,
        };
      } else if (isPlainObject(schema.additionalProperties)) {
        const res = validateNode(
          schema.additionalProperties,
          entryVal,
          `${path}.<property>`,
          depth + 1,
          budget,
        );
        if (!res.ok) return res;
      }
    }
  }

  if (Array.isArray(schema.allOf)) {
    for (const sub of schema.allOf) {
      if (typeof sub !== 'boolean' && !isPlainObject(sub))
        return { ok: false, error: `${path}: invalid allOf subschema` };
      const res = validateNode(sub, value, path, depth + 1, budget);
      if (!res.ok) return res;
    }
  }

  if (Array.isArray(schema.anyOf)) {
    let matched = false;
    for (const sub of schema.anyOf) {
      if (typeof sub !== 'boolean' && !isPlainObject(sub))
        return { ok: false, error: `${path}: invalid anyOf subschema` };
      const res = validateNode(sub, value, path, depth + 1, budget);
      if (res.ok) {
        matched = true;
        break;
      }
      if (res.exhausted) return res;
    }
    if (!matched) return { ok: false, error: `${path}: did not match anyOf` };
  }

  if (Array.isArray(schema.oneOf)) {
    let matches = 0;
    for (const sub of schema.oneOf) {
      if (typeof sub !== 'boolean' && !isPlainObject(sub))
        return { ok: false, error: `${path}: invalid oneOf subschema` };
      const res = validateNode(sub, value, path, depth + 1, budget);
      if (res.ok) {
        matches += 1;
        if (matches > 1) break;
      } else if (res.exhausted) {
        return res;
      }
    }
    if (matches !== 1)
      return {
        ok: false,
        error: `${path}: value must match exactly one oneOf branch`,
      };
  }

  return { ok: true };
}

/** Validates a value against a validated structured output root schema. */
export function validateStructuredOutputValue(
  schema: Record<string, unknown>,
  value: unknown,
  maxSteps: number = MAX_VALIDATION_STEPS,
): StructuredOutputValidation {
  if (!isValidStructuredOutputRootSchema(schema))
    return { ok: false, error: 'Structured output schema is invalid.' };
  if (!isNonNegInt(maxSteps) || maxSteps === 0)
    return { ok: false, error: 'Invalid validation work budget.' };
  const budget: Budget = {
    steps: 0,
    maxSteps,
    codePointLengths: new Map(),
  };
  const keyCheck = checkSafeKeys(value, 0, budget);
  if (keyCheck === 'exhausted')
    return {
      ok: false,
      error: '$: structured output validation work budget exceeded',
    };
  if (keyCheck === 'unsafe')
    return {
      ok: false,
      error: 'Structured output contains disallowed keys or exceeds limits.',
    };
  const res = validateNode(schema, value, '$', 0, budget);
  return res.ok ? { ok: true } : { ok: false, error: res.error };
}

/**
 * Validates a `ReportStructuredResult` payload against the 256 KiB wire JSON
 * limit BEFORE walking schema branches, then checks the staged root schema.
 */
export function validateStructuredOutputReport(
  schema: Record<string, unknown>,
  payload: unknown,
  maxSteps: number = MAX_VALIDATION_STEPS,
): StructuredOutputReportValidation {
  const jsonParsed =
    CLAUDE_WORKER_STRUCTURED_RESULT_JSON_SCHEMA.safeParse(payload);
  if (!jsonParsed.success) {
    return {
      ok: false,
      error:
        'Structured result is invalid JSON or exceeds the 256 KiB wire limit.',
    };
  }
  const checked = validateStructuredOutputValue(
    schema,
    jsonParsed.data,
    maxSteps,
  );
  return checked.ok
    ? { ok: true, value: jsonParsed.data }
    : { ok: false, error: checked.error };
}
