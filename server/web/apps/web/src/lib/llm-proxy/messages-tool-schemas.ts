import type { JsonSchemaValue } from '@canopy/protocol/tool-schemas';
import { isJsonSchemaValue } from './responses-tool-schemas';

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export interface MessagesToolSchema {
  name: string;
  inputSchema: JsonSchemaValue;
}

export type MessagesToolSchemaRewriter = (
  tool: MessagesToolSchema,
) => JsonSchemaValue;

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
