import {
  SUBSCHEMA_KEYWORDS,
  SUBSCHEMA_MAP_KEYWORDS,
} from '@canopy/desktop-shared/json-schema-positions';
import { agyAcceptsPattern } from './re2-pattern';
import type { JsonValue } from '@canopy/execution-engine/node/codex-runtime/generated/serde_json/JsonValue';

function unsupportedPattern(value: JsonValue | undefined): boolean {
  return typeof value === 'string' && !agyAcceptsPattern(value);
}

type JsonObject = { [key: string]: JsonValue };

function isObject(value: JsonValue | undefined): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

interface Projected {
  readonly value: JsonValue;
  readonly changed: boolean;
}

type ChangedRefs = boolean;

const REFERENCE_KEYWORDS = new Set(['$ref', '$dynamicRef', '$recursiveRef']);

function projectArray(items: JsonValue[], refs: ChangedRefs): Projected {
  const projected = items.map((item) => project(item, refs));
  return {
    value: projected.map((item) => item.value),
    changed: projected.some((item) => item.changed),
  };
}

function projectMap(
  key: string,
  map: JsonObject,
  refs: ChangedRefs,
): Projected & { readonly droppedNames: boolean } {
  let changed = false;
  let droppedNames = false;
  const out: JsonObject = {};
  for (const [name, child] of Object.entries(map)) {
    if (child === undefined) continue;
    if (key === 'patternProperties' && unsupportedPattern(name)) {
      changed = droppedNames = true;
      continue;
    }
    const projected = project(child, refs);
    changed ||= projected.changed;
    out[name] = projected.value;
  }
  return { value: out, changed, droppedNames };
}

function relax(
  out: JsonObject,
  changedKeys: ReadonlySet<string>,
  droppedPatternNames: boolean,
): void {
  if (changedKeys.has('not')) delete out.not;
  if (changedKeys.has('oneOf')) {
    if (out.anyOf === undefined) out.anyOf = out.oneOf;
    delete out.oneOf;
  }
  if (changedKeys.has('if')) {
    delete out.if;
    delete out.then;
    delete out.else;
  }
  if (changedKeys.has('contains')) delete out.maxContains;
  if (droppedPatternNames) delete out.additionalProperties;
  delete out.unevaluatedProperties;
  delete out.unevaluatedItems;
}

function project(schema: JsonValue, refs: ChangedRefs): Projected {
  if (Array.isArray(schema)) return projectArray(schema, refs);
  if (!isObject(schema)) return { value: schema, changed: false };
  const out: JsonObject = {};
  const changedKeys = new Set<string>();
  let droppedPatternNames = false;
  for (const [key, value] of Object.entries(schema)) {
    if (value === undefined) continue;
    if (key === 'pattern' && unsupportedPattern(value)) {
      changedKeys.add(key);
      continue;
    }
    let projected: Projected = { value, changed: false };
    if (SUBSCHEMA_KEYWORDS.has(key)) projected = project(value, refs);
    else if (SUBSCHEMA_MAP_KEYWORDS.has(key) && isObject(value)) {
      const map = projectMap(key, value, refs);
      droppedPatternNames ||= map.droppedNames;
      projected = map;
    } else if (refs && REFERENCE_KEYWORDS.has(key))
      projected = { value, changed: true };
    if (projected.changed) changedKeys.add(key);
    out[key] = projected.value;
  }
  if (changedKeys.size === 0) return { value: schema, changed: false };
  relax(out, changedKeys, droppedPatternNames);
  return { value: out, changed: true };
}

export function antigravityAdvertisedSchema(schema: JsonValue): JsonValue {
  const first = project(schema, false);
  return first.changed ? project(schema, true).value : schema;
}
