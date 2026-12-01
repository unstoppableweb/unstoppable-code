import type { JsonSchemaValue } from '@canopy/protocol/tool-schemas';

/**
 * Locates every JSON Schema a Responses request advertises for a tool, so the
 * proxy can project those schemas into a provider's dialect.
 */

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Whether a value is plain JSON. Walks without recursion, so a value nested
 * any depth is checked without risking the call stack; converters bound depth
 * themselves.
 */
export function isJsonSchemaValue(value: unknown): value is JsonSchemaValue {
  const seen = new Set<object>();
  const pending: unknown[] = [value];
  while (pending.length > 0) {
    const node = pending.pop();
    if (
      node === null ||
      typeof node === 'string' ||
      typeof node === 'boolean' ||
      (typeof node === 'number' && Number.isFinite(node))
    ) {
      continue;
    }
    if (typeof node !== 'object' || node === undefined) return false;
    if (seen.has(node)) return false;
    seen.add(node);
    const children = Array.isArray(node) ? node : Object.values(node);
    for (const child of children) pending.push(child);
  }
  return true;
}

interface SerializerFrame {
  open: boolean;
  entries: [string | undefined, unknown][];
  index: number;
  close: string;
}

/** Serialize plain JSON data with an explicit stack instead of recursion. */
function stringifyIteratively(value: unknown): string {
  const out: string[] = [];
  const stack: SerializerFrame[] = [];
  const write = (item: unknown): void => {
    if (item === null || typeof item !== 'object') {
      out.push(JSON.stringify(item) ?? 'null');
    } else if (Array.isArray(item)) {
      out.push('[');
      stack.push({
        open: true,
        entries: item.map((element): [undefined, unknown] => [
          undefined,
          element,
        ]),
        index: 0,
        close: ']',
      });
    } else {
      out.push('{');
      stack.push({
        open: true,
        entries: Object.entries(item).filter(
          ([, member]) => member !== undefined && typeof member !== 'function',
        ),
        index: 0,
        close: '}',
      });
    }
  };
  write(value);
  for (let frame = stack.at(-1); frame !== undefined; frame = stack.at(-1)) {
    const entry = frame.entries[frame.index];
    if (entry === undefined) {
      out.push(frame.close);
      stack.pop();
      continue;
    }
    if (!frame.open) out.push(',');
    frame.open = false;
    frame.index += 1;
    const [key, member] = entry;
    if (key !== undefined) out.push(`${JSON.stringify(key)}:`);
    write(member);
  }
  return out.join('');
}

/**
 * `JSON.stringify` for plain JSON data, falling back to an iterative
 * serializer when the value is nested too deeply for the call stack. Request
 * and response bodies come from clients and models, so any depth must
 * serialize.
 */
export function stringifyJson(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch (error) {
    if (error instanceof RangeError) return stringifyIteratively(value);
    throw error;
  }
}

/**
 * Codex's `tool_search` tool is a client-executed tool with no `name`; the
 * gateway declares it to the provider as a function under this name.
 */
export const TOOL_SEARCH_TOOL_NAME = 'tool_search';

/**
 * Conversion work allowed for all the tool schemas in one request. The full
 * desktop Codex tool set spends about 8,900 units converting for Gemini and
 * 18,300 for strict schemas; each schema is also capped at
 * `MAX_TOOL_SCHEMA_WORK`. A schema converted after the budget runs out is
 * forwarded unchanged.
 */
export const REQUEST_TOOL_SCHEMA_WORK = 500_000;

export interface ResponsesToolSchema {
  /** The `namespace` container the tool sits in, if any. */
  namespace: string | undefined;
  name: string;
  parameters: JsonSchemaValue;
  /**
   * The tool came from an input item (`tool_search_output`), which providers
   * receive as a function response rather than a declared tool.
   */
  deferred: boolean;
}

/** Return the replacement parameters schema for one tool. */
export type ResponsesToolSchemaRewriter = (
  tool: ResponsesToolSchema,
) => JsonSchemaValue;

export interface RewriteResponsesToolSchemasOptions {
  /** Remove `custom` (freeform grammar) tools, which the provider rejects. */
  dropCustomTools?: boolean;
  onDroppedTool?: (name: string) => void;
}

function toolSchema(
  tool: JsonRecord,
  namespace: string | undefined,
  deferred: boolean,
): ResponsesToolSchema | undefined {
  const parameters = tool.parameters;
  if (!isRecord(parameters) || !isJsonSchemaValue(parameters)) {
    return undefined;
  }
  if (tool.type === 'function' && typeof tool.name === 'string') {
    return { namespace, name: tool.name, parameters, deferred };
  }
  if (tool.type === 'tool_search') {
    return {
      namespace,
      name: typeof tool.name === 'string' ? tool.name : TOOL_SEARCH_TOOL_NAME,
      parameters,
      deferred,
    };
  }
  return undefined;
}

function rewriteToolList(
  tools: readonly unknown[],
  namespace: string | undefined,
  deferred: boolean,
  rewrite: ResponsesToolSchemaRewriter,
  options: RewriteResponsesToolSchemasOptions,
): unknown[] {
  const kept: unknown[] = [];
  for (const tool of tools) {
    if (!isRecord(tool)) {
      kept.push(tool);
      continue;
    }
    if (tool.type === 'custom' && options.dropCustomTools) {
      options.onDroppedTool?.(
        typeof tool.name === 'string' ? tool.name : 'custom',
      );
      continue;
    }
    if (tool.type === 'namespace' && typeof tool.name === 'string') {
      // Namespaces do not nest; a nested one is left as it is.
      if (namespace === undefined && Array.isArray(tool.tools)) {
        tool.tools = rewriteToolList(
          tool.tools,
          tool.name,
          deferred,
          rewrite,
          options,
        );
      }
    } else {
      const schema = toolSchema(tool, namespace, deferred);
      if (schema !== undefined) tool.parameters = rewrite(schema);
    }
    kept.push(tool);
  }
  return kept;
}

/** `input[]` item types whose `tools[]` carry tool definitions. */
const TOOL_CARRYING_INPUT_TYPES: ReadonlySet<unknown> = new Set([
  'tool_search_output',
  'additional_tools',
]);

/**
 * Replace, in place, the parameters schema of every function tool and of the
 * `tool_search` tool in a Responses request: top-level `tools[]` (including
 * `namespace` containers) and the `tools[]` of `tool_search_output` and
 * `additional_tools` input items. Other tool types are left untouched unless
 * `dropCustomTools` removes `custom` tools.
 */
export function rewriteResponsesToolSchemas(
  payload: JsonRecord,
  rewrite: ResponsesToolSchemaRewriter,
  options: RewriteResponsesToolSchemasOptions = {},
): void {
  if (Array.isArray(payload.tools)) {
    payload.tools = rewriteToolList(
      payload.tools,
      undefined,
      false,
      rewrite,
      options,
    );
  }
  if (!Array.isArray(payload.input)) return;
  for (const item of payload.input) {
    if (
      isRecord(item) &&
      TOOL_CARRYING_INPUT_TYPES.has(item.type) &&
      Array.isArray(item.tools)
    ) {
      item.tools = rewriteToolList(
        item.tools,
        undefined,
        true,
        rewrite,
        options,
      );
    }
  }
}
