import type { JsonSchemaValue } from '@canopy/protocol/tool-schemas';

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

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

export function stringifyJson(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch (error) {
    if (error instanceof RangeError) return stringifyIteratively(value);
    throw error;
  }
}

export const TOOL_SEARCH_TOOL_NAME = 'tool_search';

export const REQUEST_TOOL_SCHEMA_WORK = 500_000;

export interface ResponsesToolSchema {
  namespace: string | undefined;
  name: string;
  parameters: JsonSchemaValue;
  deferred: boolean;
}

export type ResponsesToolSchemaRewriter = (
  tool: ResponsesToolSchema,
) => JsonSchemaValue;

export interface RewriteResponsesToolSchemasOptions {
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

const TOOL_CARRYING_INPUT_TYPES: ReadonlySet<unknown> = new Set([
  'tool_search_output',
  'additional_tools',
]);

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
