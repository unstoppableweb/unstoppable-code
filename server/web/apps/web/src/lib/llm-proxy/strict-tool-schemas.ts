import {
  stripStrictNulls,
  toStrictToolSchema,
  ToolSchemaWorkBudget,
  type JsonSchemaValue,
} from '@canopy/protocol/tool-schemas';
import {
  isJsonSchemaValue,
  REQUEST_TOOL_SCHEMA_WORK,
  rewriteResponsesToolSchemas,
  stringifyJson,
  TOOL_SEARCH_TOOL_NAME,
} from './responses-tool-schemas';

/**
 * Responses-API plumbing for models flagged `strictToolSchemas`: rewrite the
 * request's function tool schemas into strict form, clean the `null`s the
 * model then sends for optional arguments back out of its function calls, and
 * respell the whole numbers it writes as floats (`10000.0`) as integers.
 */

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const NAMESPACE_SEPARATOR = '\u0000';

interface NamespacedToolName {
  namespace: string;
  name: string;
}

/**
 * Original (pre-strict) parameter schemas keyed by tool name, so a function
 * call can be cleaned against the schema its tool declared. Codex nests tools
 * in `namespace` containers, and a call may name its tool by namespace plus
 * name, by the flat `<namespace>__<name>` form (with or without a namespace
 * field), or by its bare name. Flat aliases and bare names that more than one
 * tool could claim resolve to nothing rather than to a guess. A tool
 * registered again under the same name is cleaned against its last schema.
 *
 * Some models also flatten a namespaced call into a dotted name with no
 * namespace field (`mcp__linear.get_user`); {@link resolveDottedName} maps
 * such a name back to its registered namespace and tool.
 */
export class StrictToolSchemaIndex {
  private readonly byQualifiedName = new Map<string, JsonSchemaValue>();
  private readonly byFlatAlias = new Map<string, Set<string>>();
  private readonly byBareName = new Map<string, Set<string>>();
  private readonly byDottedName = new Map<string, Set<string>>();
  private readonly namespacedTools = new Map<string, NamespacedToolName>();

  get size(): number {
    return this.byQualifiedName.size;
  }

  register(
    namespace: string | undefined,
    name: string,
    schema: JsonSchemaValue,
  ): void {
    const key = qualifiedKey(namespace, name);
    this.byQualifiedName.set(key, schema);
    claim(this.byBareName, name, key);
    if (namespace) {
      claim(this.byFlatAlias, `${namespace}__${name}`, key);
      claim(this.byDottedName, `${namespace}.${name}`, key);
      this.namespacedTools.set(key, { namespace, name });
    }
  }

  /**
   * The registered namespace and tool a `<namespace>.<tool>` name denotes.
   * Namespaces may themselves contain dots, so the name is matched against
   * registered pairs rather than split. Undefined when no pair matches, when
   * more than one pair could claim the name, or when a top-level tool is
   * literally named that way.
   */
  resolveDottedName(name: string): NamespacedToolName | undefined {
    if (this.byQualifiedName.has(qualifiedKey(undefined, name))) {
      return undefined;
    }
    const claimants = this.byDottedName.get(name);
    if (claimants === undefined || claimants.size !== 1) return undefined;
    const [key] = claimants;
    return key === undefined ? undefined : this.namespacedTools.get(key);
  }

  find(
    namespace: string | undefined,
    name: string,
  ): JsonSchemaValue | undefined {
    const exact = this.byQualifiedName.get(qualifiedKey(namespace, name));
    if (exact !== undefined) return exact;
    const flatName = namespace ? `${namespace}__${name}` : name;
    if (namespace) {
      const topLevel = this.byQualifiedName.get(
        qualifiedKey(undefined, flatName),
      );
      if (topLevel !== undefined) return topLevel;
    }
    const alias = this.byFlatAlias.get(flatName);
    if (alias !== undefined) return this.single(alias);
    const bare = this.byBareName.get(name);
    return bare === undefined ? undefined : this.single(bare);
  }

  private single(keys: ReadonlySet<string>): JsonSchemaValue | undefined {
    if (keys.size !== 1) return undefined;
    const [key] = keys;
    return key === undefined ? undefined : this.byQualifiedName.get(key);
  }
}

function qualifiedKey(namespace: string | undefined, name: string): string {
  return `${namespace ?? ''}${NAMESPACE_SEPARATOR}${name}`;
}

/** Record which tools claim a lookup name; more than one makes it ambiguous. */
function claim(
  names: Map<string, Set<string>>,
  name: string,
  key: string,
): void {
  const claimants = names.get(name) ?? new Set<string>();
  claimants.add(key);
  names.set(name, claimants);
}

export interface StrictToolSchemaLossyReport {
  tool: string;
  path: string;
  reason: string;
}

/**
 * Rewrite, in place, every tool parameters schema in a Responses request body
 * into strict form: function tools (including those in `namespace`
 * containers and in `tool_search_output` input items) and Codex's
 * `tool_search` tool. Freeform `custom` tools are removed, because strict
 * providers declare every tool as a function and reject them. Returns the
 * index of original parameter schemas.
 */
export function rewriteResponsesRequestTools(
  payload: JsonRecord,
  onLossy: (report: StrictToolSchemaLossyReport) => void,
): StrictToolSchemaIndex {
  const index = new StrictToolSchemaIndex();
  const budget = new ToolSchemaWorkBudget(REQUEST_TOOL_SCHEMA_WORK);
  rewriteResponsesToolSchemas(
    payload,
    ({ namespace, name, parameters }) => {
      const qualified = namespace ? `${namespace}.${name}` : name;
      index.register(namespace, name, parameters);
      return toStrictToolSchema(parameters, {
        budget,
        onLossy: (path, reason) => onLossy({ tool: qualified, path, reason }),
      });
    },
    {
      dropCustomTools: true,
      onDroppedTool: (name) =>
        onLossy({
          tool: name,
          path: '#',
          reason: 'removed a custom tool the provider does not accept',
        }),
    },
  );
  return index;
}

const JSON_NUMBER = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
const NUMBER_PARTS = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/;
const MAX_INTEGER_DIGITS = 32;

/**
 * The plain integer spelling of a JSON number token whose exact value is a
 * whole number written with a fraction or exponent (`10000.0`, `1e4`), or
 * undefined when the token is already an integer or is not whole.
 */
function integerSpelling(token: string): string | undefined {
  const parts = NUMBER_PARTS.exec(token);
  if (parts === null) return undefined;
  const [, sign = '', whole = '', fraction, exponentText] = parts;
  if (fraction === undefined && exponentText === undefined) return undefined;
  const digits = whole + (fraction ?? '');
  if (/^0+$/.test(digits)) return '0';
  const point = whole.length + Number(exponentText ?? '0');
  if (point <= 0 || point > MAX_INTEGER_DIGITS) return undefined;
  if (/[1-9]/.test(digits.slice(point))) return undefined;
  const integer = digits
    .slice(0, point)
    .padEnd(point, '0')
    .replace(/^0+(?=\d)/, '');
  return sign + integer;
}

/**
 * Respell whole numbers in valid JSON text as plain integers, leaving every
 * other byte as written. Strict-schema models emit integers as `10000.0`,
 * which consumers deserializing into integer types (Codex's `u64`) reject.
 */
function withIntegerSpellings(json: string): string {
  let result = '';
  let copiedTo = 0;
  let position = 0;
  while (position < json.length) {
    const char = json[position];
    if (char === '"') {
      position += 1;
      while (position < json.length && json[position] !== '"') {
        position += json[position] === '\\' ? 2 : 1;
      }
      position += 1;
      continue;
    }
    const startsNumber =
      char === '-' || (char !== undefined && char >= '0' && char <= '9');
    if (!startsNumber) {
      position += 1;
      continue;
    }
    JSON_NUMBER.lastIndex = position;
    const token = JSON_NUMBER.exec(json)?.[0];
    if (token === undefined) {
      position += 1;
      continue;
    }
    const integer = integerSpelling(token);
    if (integer !== undefined) {
      result += json.slice(copiedTo, position) + integer;
      copiedTo = position + token.length;
    }
    position += token.length;
  }
  return copiedTo === 0 ? json : result + json.slice(copiedTo);
}

/**
 * The arguments a strict-schema model's function call should carry, or
 * undefined when the raw text is already right. Whole numbers are respelled
 * as integers for every call; `null`s are stripped only for a declared tool.
 */
function cleanedArguments(
  index: StrictToolSchemaIndex,
  namespace: unknown,
  name: unknown,
  argumentsText: unknown,
): string | undefined {
  if (typeof argumentsText !== 'string') return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(argumentsText);
  } catch {
    return undefined;
  }
  const respelled = withIntegerSpellings(argumentsText);
  const schema =
    typeof name === 'string'
      ? index.find(typeof namespace === 'string' ? namespace : undefined, name)
      : undefined;
  if (schema !== undefined && isJsonSchemaValue(parsed)) {
    // Strict-schema models send the string "null" for optional string
    // arguments they mean to omit, so the stripper drops those too.
    const stripped = stripStrictNulls(parsed, schema, {
      nullStringPlaceholders: true,
    });
    if (stripped !== parsed) {
      const text = stringifyJson(stripped);
      if (text !== stringifyJson(parsed)) return text;
    }
  }
  return respelled === argumentsText ? undefined : respelled;
}

function lacksNamespace(namespace: unknown): boolean {
  return namespace === undefined || namespace === null || namespace === '';
}

/**
 * Route a call the model named `<namespace>.<tool>` without a namespace field
 * back to its registered namespace and tool, in place. True when it changed.
 */
function routeDottedCall(
  index: StrictToolSchemaIndex,
  call: JsonRecord,
): boolean {
  if (!lacksNamespace(call.namespace) || typeof call.name !== 'string') {
    return false;
  }
  const routed = index.resolveDottedName(call.name);
  if (routed === undefined) return false;
  call.name = routed.name;
  call.namespace = routed.namespace;
  return true;
}

function isFunctionCallItem(item: unknown): item is JsonRecord {
  return isRecord(item) && item.type === 'function_call';
}

/**
 * Strip the `null`s from a `tool_search_call`, whose `arguments` arrive as an
 * object rather than JSON text. True when it changed.
 */
function cleanToolSearchCallItem(
  index: StrictToolSchemaIndex,
  item: JsonRecord,
): boolean {
  const schema = index.find(undefined, TOOL_SEARCH_TOOL_NAME);
  const args = item.arguments;
  if (schema === undefined || !isRecord(args) || !isJsonSchemaValue(args)) {
    return false;
  }
  const stripped = stripStrictNulls(args, schema, {
    nullStringPlaceholders: true,
  });
  if (stripped === args || stringifyJson(stripped) === stringifyJson(args)) {
    return false;
  }
  item.arguments = stripped;
  return true;
}

/**
 * Clean one `function_call` or `tool_search_call` output item in place. True
 * when it changed.
 */
function cleanFunctionCallItem(
  index: StrictToolSchemaIndex,
  item: unknown,
): boolean {
  if (isRecord(item) && item.type === 'tool_search_call') {
    return cleanToolSearchCallItem(index, item);
  }
  if (!isFunctionCallItem(item)) return false;
  const routed = routeDottedCall(index, item);
  const cleaned = cleanedArguments(
    index,
    item.namespace,
    item.name,
    item.arguments,
  );
  if (cleaned === undefined) return routed;
  item.arguments = cleaned;
  return true;
}

function cleanOutputArray(
  index: StrictToolSchemaIndex,
  output: unknown,
): boolean {
  if (!Array.isArray(output)) return false;
  let changed = false;
  for (const item of output) {
    if (cleanFunctionCallItem(index, item)) changed = true;
  }
  return changed;
}

/**
 * Clean the function calls in a non-streaming Responses JSON body. Returns the
 * original text unchanged when nothing needed cleaning or it is not JSON.
 */
export function cleanResponsesJsonBody(
  index: StrictToolSchemaIndex,
  text: string,
): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return text;
  }
  if (!isRecord(parsed)) return text;
  const changed = isRecord(parsed.response)
    ? cleanOutputArray(index, parsed.response.output)
    : cleanOutputArray(index, parsed.output);
  return changed ? stringifyJson(parsed) : text;
}

const SSE_EVENT_MARKERS = [
  'response.output_item.',
  'response.function_call_arguments.done',
  'response.completed',
  'response.incomplete',
] as const;

interface FunctionCallIdentity {
  namespace: unknown;
  name: unknown;
}

class StrictSseRewriter {
  private readonly callsByItemId = new Map<string, FunctionCallIdentity>();

  constructor(private readonly index: StrictToolSchemaIndex) {}

  /** Rewrite one SSE line (without its terminator), or return it unchanged. */
  rewriteLine(line: string): string {
    if (
      !line.startsWith('data:') ||
      !SSE_EVENT_MARKERS.some((marker) => line.includes(marker))
    ) {
      return line;
    }
    let event: unknown;
    try {
      event = JSON.parse(line.slice('data:'.length));
    } catch {
      return line;
    }
    if (!isRecord(event)) return line;
    return this.rewriteEvent(event) ? `data: ${stringifyJson(event)}` : line;
  }

  private rewriteEvent(event: JsonRecord): boolean {
    switch (event.type) {
      case 'response.output_item.added': {
        const routed =
          isFunctionCallItem(event.item) &&
          routeDottedCall(this.index, event.item);
        this.remember(event.item);
        return routed;
      }
      case 'response.output_item.done': {
        const changed = cleanFunctionCallItem(this.index, event.item);
        this.remember(event.item);
        return changed;
      }
      case 'response.function_call_arguments.done': {
        const routed = routeDottedCall(this.index, event);
        const known =
          typeof event.item_id === 'string'
            ? this.callsByItemId.get(event.item_id)
            : undefined;
        const cleaned = cleanedArguments(
          this.index,
          event.namespace ?? known?.namespace,
          event.name ?? known?.name,
          event.arguments,
        );
        if (cleaned === undefined) return routed;
        event.arguments = cleaned;
        return true;
      }
      case 'response.completed':
      case 'response.incomplete':
        return (
          isRecord(event.response) &&
          cleanOutputArray(this.index, event.response.output)
        );
      default:
        return false;
    }
  }

  private remember(item: unknown): void {
    if (
      isRecord(item) &&
      item.type === 'function_call' &&
      typeof item.id === 'string'
    ) {
      this.callsByItemId.set(item.id, {
        namespace: item.namespace,
        name: item.name,
      });
    }
  }
}

/**
 * Rewrite function-call `arguments` in a Responses SSE stream. Lines are
 * forwarded as soon as they are complete, so argument deltas still stream;
 * only completed-call events are re-serialized, and every other byte passes
 * through as received.
 */
export function createStrictResponsesSseTransform(
  index: StrictToolSchemaIndex,
): TransformStream<Uint8Array, Uint8Array> {
  const rewriter = new StrictSseRewriter(index);
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let pending = '';
  const rewriteText = (text: string): string =>
    text
      .split('\n')
      .map((line) =>
        line.endsWith('\r')
          ? `${rewriter.rewriteLine(line.slice(0, -1))}\r`
          : rewriter.rewriteLine(line),
      )
      .join('\n');
  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      pending += decoder.decode(chunk, { stream: true });
      const lastNewline = pending.lastIndexOf('\n');
      if (lastNewline === -1) return;
      const complete = pending.slice(0, lastNewline + 1);
      pending = pending.slice(lastNewline + 1);
      controller.enqueue(encoder.encode(rewriteText(complete)));
    },
    flush(controller) {
      pending += decoder.decode();
      if (pending) controller.enqueue(encoder.encode(rewriteText(pending)));
    },
  });
}

/** Buffer a non-streaming Responses JSON body and clean its function calls. */
export function createStrictResponsesJsonTransform(
  index: StrictToolSchemaIndex,
): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder();
  let text = '';
  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk) {
      text += decoder.decode(chunk, { stream: true });
    },
    flush(controller) {
      text += decoder.decode();
      controller.enqueue(
        new TextEncoder().encode(cleanResponsesJsonBody(index, text)),
      );
    },
  });
}

export class RequestBodyTooLargeError extends Error {
  constructor() {
    super('LLM proxy request body is too large');
    this.name = 'RequestBodyTooLargeError';
  }
}

/** Read a request body to text, failing past `maxBytes`. */
export async function readBodyText(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
): Promise<string> {
  if (!body) return '';
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) throw new RequestBodyTooLargeError();
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    void reader.cancel().catch(() => {});
  }
}
