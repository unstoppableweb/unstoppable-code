import type { JsonSchemaValue } from '@canopy/protocol/tool-schemas';
import { isJsonSchemaValue } from './responses-tool-schemas';

/**
 * Locates every JSON Schema an Anthropic Messages request advertises for a
 * tool, so the proxy can project those schemas into a provider's dialect.
 */

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export interface MessagesToolSchema {
  name: string;
  inputSchema: JsonSchemaValue;
}

/** Return the replacement input schema for one tool. */
export type MessagesToolSchemaRewriter = (
  tool: MessagesToolSchema,
) => JsonSchemaValue;

/**
 * Replace, in place, the `input_schema` of every custom tool in a Messages
 * request's top-level `tools[]`: an entry with a string `name`, an object
 * `input_schema` of plain JSON, and no `type` or `type: 'custom'`. Typed tools
 * (`web_search_*`, `bash_*`, `text_editor_*`, …) are defined by the provider
 * and carry no schema of ours, so they and malformed entries are left as they
 * are.
 */
export function rewriteMessagesToolSchemas(
  payload: JsonRecord,
  rewrite: MessagesToolSchemaRewriter,
): void {
  if (!Array.isArray(payload.tools)) return;
  for (const tool of payload.tools) {
    if (!isRecord(tool)) continue;
    if (tool.type !== undefined && tool.type !== 'custom') continue;
    const inputSchema = tool.input_schema;
    if (
      typeof tool.name !== 'string' ||
      !isRecord(inputSchema) ||
      !isJsonSchemaValue(inputSchema)
    ) {
      continue;
    }
    tool.input_schema = rewrite({ name: tool.name, inputSchema });
  }
}
