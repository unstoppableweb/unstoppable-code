import type { JsonSchemaValue, StrictToolSchemaOptions } from './index';
import {
  CHARS_PER_WORK_UNIT,
  copyCost,
  jsonWorkUnits,
  MAX_TOOL_SCHEMA_DEPTH,
  measureJson,
  toolSchemaWorkLimit,
} from './work-budget';

type JsonSchemaObject = { [key in string]?: JsonSchemaValue };

const UNION_KEYWORDS = ['anyOf', 'oneOf'] as const;

const DEFINITION_KEYWORDS: ReadonlySet<string> = new Set([
  '$defs',
  'definitions',
  '$schema',
  '$id',
]);

const OBJECT_KEYWORDS: ReadonlySet<string> = new Set([
  'properties',
  'patternProperties',
  'additionalProperties',
  'unevaluatedProperties',
  'propertyNames',
  'required',
  'minProperties',
  'maxProperties',
  'dependentRequired',
  'dependentSchemas',
]);

const PROPERTY_ANNOTATING_APPLICATORS = [
  'allOf',
  '$ref',
  '$dynamicRef',
  'if',
  'then',
  'else',
] as const;

const UNEVALUATED_KEYWORDS = [
  'unevaluatedProperties',
  'unevaluatedItems',
] as const;

const SCHEMA_MAP_KEYWORDS: ReadonlySet<string> = new Set([
  'properties',
  'patternProperties',
  '$defs',
  'definitions',
  'dependentSchemas',
]);

const SCHEMA_LIST_KEYWORDS: ReadonlySet<string> = new Set([
  'anyOf',
  'oneOf',
  'allOf',
  'prefixItems',
]);

const SINGLE_SCHEMA_KEYWORDS: ReadonlySet<string> = new Set([
  'items',
  'additionalItems',
  'additionalProperties',
  'unevaluatedProperties',
  'unevaluatedItems',
  'not',
  'if',
  'then',
  'else',
  'contains',
  'propertyNames',
]);

const UNSUPPORTED_KEYWORDS = [
  '$anchor',
  '$dynamicAnchor',
  '$dynamicRef',
  '$recursiveAnchor',
  '$recursiveRef',
] as const;

const MAX_DEPTH = 64;

const WORK_BUDGET_BASE = 20_000;
const WORK_PER_INPUT_UNIT = 8;

const MAX_LOSSY_REPORTS = 20;

export interface GeminiToolSchemaOptions extends StrictToolSchemaOptions {
  inlineRefs?: boolean;
}

interface SchemaPath {
  readonly parent: SchemaPath | undefined;
  readonly key: string;
}

interface GeminiContext {
  reports: [string, string][];
  unreported: number;
  remaining: number;
  unevaluatedItems: boolean;
  sources: Map<object, JsonSchemaObject> | undefined;
  refNodes: JsonSchemaObject[];
}

class GeminiConversionAborted extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = 'GeminiConversionAborted';
  }
}

function spend(context: GeminiContext, units = 1): void {
  context.remaining -= units;
  if (context.remaining < 0) {
    throw new GeminiConversionAborted('work budget exceeded');
  }
}

function spendCopy(context: GeminiContext, value: JsonSchemaValue): void {
  spend(context, copyCost(value, context.remaining + 1));
}

function isJsonObject(value: JsonSchemaValue): value is JsonSchemaObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOwn(target: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(target, key);
}

function setOwn(
  target: JsonSchemaObject,
  key: string,
  value: JsonSchemaValue,
): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function definedEntries(node: JsonSchemaObject): [string, JsonSchemaValue][] {
  const entries: [string, JsonSchemaValue][] = [];
  for (const [key, value] of Object.entries(node)) {
    if (value !== undefined) entries.push([key, value]);
  }
  return entries;
}

function escapeSegment(key: string): string {
  return key.replace(/~/g, '~0').replace(/\//g, '~1');
}

function childPath(parent: SchemaPath | undefined, key: string): SchemaPath {
  return { parent, key };
}

function formatPath(
  path: SchemaPath | undefined,
  context: GeminiContext,
): string {
  let segments = 0;
  let chars = 1;
  for (let at = path; at !== undefined; at = at.parent) {
    segments += 1;
    chars += at.key.length + 1;
  }
  spend(context, segments + Math.ceil(chars / CHARS_PER_WORK_UNIT));
  const keys: string[] = [];
  for (let at = path; at !== undefined; at = at.parent) {
    keys.push(escapeSegment(at.key));
  }
  return ['#', ...keys.reverse()].join('/');
}

function reportLossy(
  context: GeminiContext,
  path: SchemaPath | undefined,
  reason: string,
): void {
  if (context.reports.length >= MAX_LOSSY_REPORTS) {
    spend(context);
    context.unreported += 1;
    return;
  }
  context.reports.push([formatPath(path, context), reason]);
}

function isTypedObject(schema: JsonSchemaObject): boolean {
  const type = schema.type;
  return Array.isArray(type) ? type.includes('object') : type === 'object';
}

function stringList(value: JsonSchemaValue | undefined): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
}

function refSegments(ref: string, context: GeminiContext): string[] {
  spend(context, 1 + Math.ceil(ref.length / CHARS_PER_WORK_UNIT));
  if (ref === '#') return [];
  const segments = ref
    .slice(2)
    .split('/')
    .map((segment) => segment.replace(/~1/g, '/').replace(/~0/g, '~'));
  spend(context, segments.length);
  return segments;
}

function resolveSegments(
  root: JsonSchemaValue,
  segments: readonly string[],
): JsonSchemaValue | undefined {
  let current: JsonSchemaValue | undefined = root;
  for (const segment of segments) {
    if (Array.isArray(current) && /^(0|[1-9][0-9]*)$/.test(segment)) {
      current = current[Number(segment)];
    } else if (
      current !== undefined &&
      isJsonObject(current) &&
      hasOwn(current, segment)
    ) {
      current = current[segment];
    } else {
      return undefined;
    }
  }
  return current;
}

function isLocalRef(ref: string): boolean {
  return ref === '#' || ref.startsWith('#/');
}

function isSubschemaPointer(segments: readonly string[]): boolean {
  let index = 0;
  while (index < segments.length) {
    const key = segments[index] ?? '';
    const member = segments[index + 1];
    if (
      SCHEMA_MAP_KEYWORDS.has(key) ||
      SCHEMA_LIST_KEYWORDS.has(key) ||
      (key === 'items' && member !== undefined && /^[0-9]+$/.test(member))
    ) {
      if (member === undefined) return false;
      index += 2;
    } else if (SINGLE_SCHEMA_KEYWORDS.has(key)) {
      index += 1;
    } else {
      return false;
    }
  }
  return true;
}

function pushChildSchemas(
  node: JsonSchemaObject,
  pending: JsonSchemaValue[],
): void {
  for (const [key, value] of definedEntries(node)) {
    if (SCHEMA_MAP_KEYWORDS.has(key) && isJsonObject(value)) {
      for (const [, member] of definedEntries(value)) pending.push(member);
    } else if (
      (SCHEMA_LIST_KEYWORDS.has(key) || key === 'items') &&
      Array.isArray(value)
    ) {
      for (const member of value) pending.push(member);
    } else if (SINGLE_SCHEMA_KEYWORDS.has(key)) {
      pending.push(value);
    }
  }
}

function unsupportedKeyword(
  node: JsonSchemaObject,
  isRoot: boolean,
  context: GeminiContext,
): string | undefined {
  for (const key of UNSUPPORTED_KEYWORDS) {
    if (node[key] !== undefined) return key;
  }
  if (!isRoot && node.$id !== undefined) return '$id';
  const ref = node.$ref;
  if (
    typeof ref === 'string' &&
    !(
      ref === '#' ||
      (ref.startsWith('#/') &&
        !ref.includes('%') &&
        !ref.includes('#', 1) &&
        isSubschemaPointer(refSegments(ref, context)))
    )
  ) {
    return '$ref';
  }
  const dependencies = node.dependencies;
  if (
    dependencies !== undefined &&
    isJsonObject(dependencies) &&
    definedEntries(dependencies).some(([, value]) => !Array.isArray(value))
  ) {
    return 'dependencies';
  }
  return undefined;
}

function checkSubset(schema: JsonSchemaValue, context: GeminiContext): boolean {
  let unevaluatedItems = false;
  const seen = new Set<object>();
  const pending: JsonSchemaValue[] = [schema];
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    if (!isJsonObject(node) || seen.has(node)) continue;
    seen.add(node);
    const keyword = unsupportedKeyword(node, node === schema, context);
    if (keyword !== undefined) {
      throw new GeminiConversionAborted(`unsupported keyword "${keyword}"`);
    }
    if (node.unevaluatedItems !== undefined) unevaluatedItems = true;
    pushChildSchemas(node, pending);
  }
  return unevaluatedItems;
}

type NodeRole = 'root' | 'conjunct' | 'plain';

function childRole(key: string, role: NodeRole): NodeRole {
  if (key === 'allOf') return 'conjunct';
  return (key === 'anyOf' || key === 'oneOf') && role === 'conjunct'
    ? 'conjunct'
    : 'plain';
}

function unionKeywords(node: JsonSchemaObject): ('anyOf' | 'oneOf')[] {
  return UNION_KEYWORDS.filter((keyword) => Array.isArray(node[keyword]));
}

function hasSiblingKeys(node: JsonSchemaObject): boolean {
  return Object.keys(node).some(
    (key) =>
      node[key] !== undefined &&
      key !== 'anyOf' &&
      key !== 'oneOf' &&
      !DEFINITION_KEYWORDS.has(key),
  );
}

function hasUnevaluatedKeyword(node: JsonSchemaObject): boolean {
  return UNEVALUATED_KEYWORDS.some((key) => node[key] !== undefined);
}

function rewritesUnion(node: JsonSchemaObject, role: NodeRole): boolean {
  const unions = unionKeywords(node).length;
  return unions > 0 && (role === 'root' || unions > 1 || hasSiblingKeys(node));
}

function movedKeywords(
  node: JsonSchemaObject,
  role: NodeRole,
): ReadonlySet<string> {
  if (role === 'conjunct') return new Set();
  if (role !== 'root' && !isTypedObject(node)) {
    const moved = new Set(
      Object.keys(node).filter(
        (key) => node[key] !== undefined && OBJECT_KEYWORDS.has(key),
      ),
    );
    if (moved.has('unevaluatedProperties')) {
      for (const key of PROPERTY_ANNOTATING_APPLICATORS) {
        if (node[key] !== undefined) moved.add(key);
      }
    }
    return moved;
  }
  const properties = node.properties;
  const declared =
    properties !== undefined && isJsonObject(properties) ? properties : {};
  return stringList(node.required).some((name) => !hasOwn(declared, name))
    ? new Set(['required'])
    : new Set();
}

function isBareNull(member: JsonSchemaValue): boolean {
  return (
    isJsonObject(member) &&
    member.type === 'null' &&
    Object.keys(member).every((key) => key === 'type' || key === 'description')
  );
}

function wrapsNull(members: readonly JsonSchemaValue[]): boolean {
  return (
    members.some(isBareNull) &&
    members.some(
      (member) =>
        isJsonObject(member) &&
        !isBareNull(member) &&
        (member.type === undefined || rewritesUnion(member, 'plain')),
    )
  );
}

interface InlineScope {
  root: JsonSchemaValue;
  expanding: Set<string>;
  context: GeminiContext;
}

function inlineTarget(
  ref: string,
  path: SchemaPath | undefined,
  depth: number,
  scope: InlineScope,
): JsonSchemaValue {
  const { context, expanding } = scope;
  if (expanding.has(ref)) {
    reportLossy(
      context,
      path,
      'replaced a recursive "$ref" with an unconstrained schema',
    );
    return {};
  }
  const resolved = resolveSegments(scope.root, refSegments(ref, context));
  if (resolved === undefined) {
    reportLossy(context, path, 'replaced an unresolvable "$ref" with {}');
    return {};
  }
  spendCopy(context, resolved);
  expanding.add(ref);
  const target = inlineLocalRefs(resolved, path, depth + 1, scope);
  expanding.delete(ref);
  return target;
}

function inlineKeyword(
  key: string,
  value: JsonSchemaValue,
  path: SchemaPath,
  depth: number,
  scope: InlineScope,
): JsonSchemaValue {
  if (SCHEMA_MAP_KEYWORDS.has(key) && isJsonObject(value)) {
    const members: JsonSchemaObject = {};
    for (const [name, member] of definedEntries(value)) {
      setOwn(
        members,
        name,
        inlineLocalRefs(member, childPath(path, name), depth + 1, scope),
      );
    }
    return members;
  }
  if (
    (SCHEMA_LIST_KEYWORDS.has(key) || key === 'items') &&
    Array.isArray(value)
  ) {
    return value.map((member, index) =>
      inlineLocalRefs(member, childPath(path, String(index)), depth + 1, scope),
    );
  }
  return SINGLE_SCHEMA_KEYWORDS.has(key)
    ? inlineLocalRefs(value, path, depth + 1, scope)
    : value;
}

function inlineLocalRefs(
  node: JsonSchemaValue,
  path: SchemaPath | undefined,
  depth: number,
  scope: InlineScope,
): JsonSchemaValue {
  if (!isJsonObject(node)) return node;
  if (depth > MAX_TOOL_SCHEMA_DEPTH) {
    throw new GeminiConversionAborted('schema nested too deeply');
  }
  const entries = definedEntries(node);
  spend(scope.context, 1 + entries.length);
  const ref = node.$ref;
  if (typeof ref === 'string' && isLocalRef(ref)) {
    const target = inlineTarget(ref, path, depth, scope);
    const rest: JsonSchemaObject = {};
    for (const [key, value] of entries) {
      if (key !== '$ref') setOwn(rest, key, value);
    }
    if (Object.keys(rest).length === 0) return target;
    const inlinedRest = inlineLocalRefs(rest, path, depth + 1, scope);
    return isJsonObject(inlinedRest)
      ? withConjuncts(inlinedRest, [target])
      : inlinedRest;
  }
  const result: JsonSchemaObject = {};
  for (const [key, value] of entries) {
    if (key === '$defs' || key === 'definitions') continue;
    setOwn(
      result,
      key,
      inlineKeyword(key, value, childPath(path, key), depth, scope),
    );
  }
  return result;
}

function transformKeyword(
  key: string,
  value: JsonSchemaValue,
  depth: number,
  parentRole: NodeRole,
  context: GeminiContext,
): JsonSchemaValue {
  if (SCHEMA_MAP_KEYWORDS.has(key) && isJsonObject(value)) {
    const result: JsonSchemaObject = {};
    for (const [name, member] of definedEntries(value)) {
      setOwn(result, name, transform(member, depth + 1, 'plain', context));
    }
    return result;
  }
  if (SCHEMA_LIST_KEYWORDS.has(key) && Array.isArray(value)) {
    const role = childRole(key, parentRole);
    const wrapNull = (key === 'anyOf' || key === 'oneOf') && wrapsNull(value);
    return value.map((member) =>
      wrapNull && isBareNull(member)
        ? { allOf: [member] }
        : transform(member, depth + 1, role, context),
    );
  }
  if (SINGLE_SCHEMA_KEYWORDS.has(key) && !Array.isArray(value)) {
    return transform(value, depth + 1, 'plain', context);
  }
  return value;
}

function withConjuncts(
  node: JsonSchemaObject,
  conjuncts: readonly JsonSchemaValue[],
): JsonSchemaObject {
  if (conjuncts.length === 0) return node;
  const allOf = node.allOf;
  setOwn(node, 'allOf', [...(Array.isArray(allOf) ? allOf : []), ...conjuncts]);
  return node;
}

function normalizeTuple(
  node: JsonSchemaObject,
  context: GeminiContext,
): JsonSchemaObject {
  const items = node.items;
  const added: JsonSchemaValue | undefined = context.unevaluatedItems
    ? undefined
    : {};
  if (Array.isArray(items)) {
    const result: JsonSchemaObject = {};
    for (const [key, value] of definedEntries(node)) {
      if (key === 'additionalItems') continue;
      if (key === 'items') {
        setOwn(result, 'prefixItems', value);
        const rest = node.additionalItems ?? added;
        if (rest !== undefined) setOwn(result, 'items', rest);
      } else {
        setOwn(result, key, value);
      }
    }
    return result;
  }
  if (
    Array.isArray(node.prefixItems) &&
    items === undefined &&
    added !== undefined
  ) {
    return { ...node, items: added };
  }
  return node;
}

function noteRef(node: JsonSchemaObject, context: GeminiContext): void {
  if (typeof node.$ref === 'string') context.refNodes.push(node);
}

function transformNode(
  input: JsonSchemaObject,
  depth: number,
  role: NodeRole,
  context: GeminiContext,
  result: JsonSchemaObject = {},
): JsonSchemaObject {
  const moved = movedKeywords(input, role);
  const typedObject = role === 'root' || isTypedObject(input);
  const conjunct: JsonSchemaObject = {};
  for (const [key, value] of definedEntries(normalizeTuple(input, context))) {
    const transformed = transformKeyword(key, value, depth, role, context);
    if (!moved.has(key)) {
      setOwn(result, key, transformed);
    } else if (key === 'required' && typedObject) {
      const properties = input.properties;
      const declared =
        properties !== undefined && isJsonObject(properties) ? properties : {};
      const names = stringList(transformed);
      const kept = names.filter((name) => hasOwn(declared, name));
      if (kept.length > 0) setOwn(result, key, kept);
      setOwn(
        conjunct,
        key,
        names.filter((name) => !hasOwn(declared, name)),
      );
    } else {
      setOwn(conjunct, key, transformed);
    }
  }
  enumTypedByValues(result);
  noteRef(result, context);
  noteRef(conjunct, context);
  return moved.size === 0 ? result : withConjuncts(result, [conjunct]);
}

function sharedPrimitiveType(
  values: readonly JsonSchemaValue[],
): string | undefined {
  if (values.length === 0) return undefined;
  if (values.every((value) => typeof value === 'string')) return 'string';
  if (values.every((value) => typeof value === 'boolean')) return 'boolean';
  if (
    values.every((value) => typeof value === 'number' && Number.isFinite(value))
  ) {
    return values.every((value) => Number.isInteger(value))
      ? 'integer'
      : 'number';
  }
  return undefined;
}

function enumTypedByValues(node: JsonSchemaObject): void {
  const type = node.type;
  if (type === undefined) return;
  const values = Array.isArray(node.enum)
    ? node.enum
    : hasOwn(node, 'const')
      ? [node.const ?? null]
      : undefined;
  if (values === undefined) return;
  const present = values.filter((value) => value !== null);
  const types = Array.isArray(type) ? type : [type];
  const accepted = (value: JsonSchemaValue): boolean =>
    types.includes(typeof value) ||
    (typeof value === 'number' &&
      Number.isInteger(value) &&
      types.includes('integer'));
  if (present.some(accepted)) return;
  const valueType = sharedPrimitiveType(present);
  if (valueType === undefined) return;
  setOwn(
    node,
    'type',
    types.includes('null') ? [valueType, 'null'] : valueType,
  );
}

function transformUnionNode(
  input: JsonSchemaObject,
  depth: number,
  role: NodeRole,
  context: GeminiContext,
): JsonSchemaObject {
  const siblings: JsonSchemaObject = {};
  const kept: JsonSchemaObject = {};
  for (const [key, value] of definedEntries(input)) {
    if (key === 'anyOf' || key === 'oneOf') continue;
    setOwn(DEFINITION_KEYWORDS.has(key) ? kept : siblings, key, value);
  }
  const unions = unionKeywords(input).map((keyword): JsonSchemaObject => {
    const list = input[keyword];
    const branches = (Array.isArray(list) ? list : []).map((member) =>
      transform(member, depth + 1, 'conjunct', context),
    );
    const union: JsonSchemaObject = {};
    setOwn(union, keyword, branches);
    return union;
  });
  const result: JsonSchemaObject = {};
  for (const [key, value] of definedEntries(kept)) {
    setOwn(result, key, transformKeyword(key, value, depth, 'plain', context));
  }
  if (role === 'root') {
    return withConjuncts(
      transformNode(siblings, depth, role, context, result),
      unions,
    );
  }
  if (!hasSiblingKeys(input)) return withConjuncts(result, unions);
  const own = transform(siblings, depth + 1, 'conjunct', context);
  if (hasUnevaluatedKeyword(siblings) && isJsonObject(own)) {
    return withConjuncts(result, [withConjuncts(own, unions)]);
  }
  return withConjuncts(result, [own, ...unions]);
}

function transform(
  input: JsonSchemaValue,
  depth: number,
  role: NodeRole,
  context: GeminiContext,
): JsonSchemaValue {
  if (!isJsonObject(input)) return input;
  if (depth > MAX_DEPTH) {
    throw new GeminiConversionAborted('schema nested too deeply');
  }
  spend(context, 1 + Object.keys(input).length);
  const output = rewritesUnion(input, role)
    ? transformUnionNode(input, depth, role, context)
    : transformNode(input, depth, role, context);
  context.sources?.set(output, input);
  return output;
}

function uniqueName(
  base: string,
  taken: Set<string>,
  next: Map<string, number>,
  context: GeminiContext,
): string {
  const cost = 1 + Math.ceil(base.length / CHARS_PER_WORK_UNIT);
  spend(context, cost);
  let name = base;
  let suffix = next.get(base) ?? 2;
  while (taken.has(name)) {
    spend(context, cost);
    name = `${base}_${String(suffix)}`;
    suffix += 1;
  }
  next.set(base, suffix);
  taken.add(name);
  return name;
}

function stabilizeRefs(
  root: JsonSchemaValue,
  output: JsonSchemaValue,
  context: GeminiContext,
): void {
  const sources = context.sources;
  context.sources = undefined;
  if (!isJsonObject(output) || context.refNodes.length === 0) return;
  const existing = output.$defs;
  const taken = new Set<string>(
    existing !== undefined && isJsonObject(existing)
      ? Object.keys(existing)
      : [],
  );
  spend(context, taken.size);
  const targets = new Map<string, string>();
  const moved: { ref: string; segments: string[]; target: JsonSchemaValue }[] =
    [];
  const classify = (ref: string): void => {
    if (targets.has(ref) || !isLocalRef(ref) || ref === '#') return;
    const segments = refSegments(ref, context);
    const target = resolveSegments(root, segments);
    if (target === undefined) {
      const [first, name] = segments;
      if (first === '$defs' && name !== undefined) taken.add(name);
      targets.set(ref, ref);
      return;
    }
    const placed = resolveSegments(output, segments);
    const stayed =
      placed !== undefined &&
      (isJsonObject(target)
        ? isJsonObject(placed) && sources?.get(placed) === target
        : placed === target);
    if (stayed) {
      targets.set(ref, ref);
      return;
    }
    targets.set(ref, ref);
    moved.push({ ref, segments, target });
  };
  let classified = 0;
  const classifyNew = (): void => {
    for (; classified < context.refNodes.length; classified += 1) {
      const ref = context.refNodes[classified]?.$ref;
      if (typeof ref === 'string') classify(ref);
    }
  };
  classifyNew();
  if (moved.length === 0) return;
  if (existing !== undefined && !isJsonObject(existing)) {
    throw new GeminiConversionAborted('a moved "$ref" needs a root "$defs"');
  }
  const definitions: JsonSchemaObject = existing ?? {};
  const suffixes = new Map<string, number>();
  for (let index = 0; index < moved.length; index += 1) {
    const entry = moved[index];
    if (entry === undefined) continue;
    const name = uniqueName(entry.segments.join('.'), taken, suffixes, context);
    spendCopy(context, entry.target);
    setOwn(definitions, name, transform(entry.target, 0, 'plain', context));
    targets.set(entry.ref, `#/$defs/${escapeSegment(name)}`);
    classifyNew();
  }
  if (existing === undefined) setOwn(output, '$defs', definitions);
  for (const node of context.refNodes) {
    const ref = node.$ref;
    const target = typeof ref === 'string' ? targets.get(ref) : undefined;
    if (target !== undefined && target !== ref) setOwn(node, '$ref', target);
  }
}

function typedAsObject(schema: JsonSchemaObject): JsonSchemaObject {
  const result: JsonSchemaObject = { type: 'object' };
  for (const [key, value] of definedEntries(schema)) {
    if (key !== 'type') setOwn(result, key, value);
  }
  return result;
}

export function toGeminiToolSchema(
  schema: JsonSchemaValue,
  options: GeminiToolSchemaOptions = {},
): JsonSchemaValue {
  const shape = measureJson(schema);
  if (shape.depth > MAX_TOOL_SCHEMA_DEPTH) {
    options.onLossy?.('#', 'schema nested too deeply; schema left unchanged');
    return schema;
  }
  const size = jsonWorkUnits(shape);
  const limit = toolSchemaWorkLimit(
    WORK_BUDGET_BASE + WORK_PER_INPUT_UNIT * size,
    options.budget,
  );
  const context: GeminiContext = {
    reports: [],
    unreported: 0,
    remaining: limit,
    unevaluatedItems: false,
    sources: new Map(),
    refNodes: [],
  };
  let result: JsonSchemaValue;
  try {
    spend(context, size);
    context.unevaluatedItems = checkSubset(schema, context);
    let root = schema;
    if (isJsonObject(root) && !isTypedObject(root)) {
      reportLossy(
        context,
        childPath(undefined, 'type'),
        'typed the root as an object, which Vertex AI requires',
      );
      root = typedAsObject(root);
    }
    if (options.inlineRefs) {
      root = inlineLocalRefs(root, undefined, 0, {
        root,
        expanding: new Set(),
        context,
      });
    }
    result = transform(root, 0, 'root', context);
    stabilizeRefs(root, result, context);
  } catch (error) {
    if (!(error instanceof GeminiConversionAborted)) throw error;
    options.budget?.consume(limit - Math.max(0, context.remaining));
    options.onLossy?.('#', `${error.reason}; schema left unchanged`);
    return schema;
  }
  options.budget?.consume(limit - context.remaining);
  for (const [path, reason] of context.reports) options.onLossy?.(path, reason);
  if (context.unreported > 0) {
    options.onLossy?.(
      '#',
      `${String(context.unreported)} more lossy changes not reported`,
    );
  }
  return result;
}
