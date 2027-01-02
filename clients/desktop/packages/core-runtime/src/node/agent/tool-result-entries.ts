import { isRecord } from '../type-guards';

export interface ToolResultEntry {
  toolUseId: string;
  isError: boolean;
}

function isUnknownArray(value: unknown): value is unknown[] {
  return Array.isArray(value);
}

export function readMessageContent(event: unknown): unknown[] | null {
  if (!isRecord(event)) return null;
  const message = event.message;
  if (!isRecord(message)) return null;
  const content = message.content;
  return isUnknownArray(content) ? content : null;
}

export interface CodexDynamicToolItem {
  phase: 'item.started' | 'item.completed';
  toolUseId: string;
  tool: string;
  status: string;
  success: boolean | null;
}

export function readCodexDynamicToolItem(
  event: unknown,
): CodexDynamicToolItem | null {
  if (!isRecord(event) || event.type !== 'codex') return null;
  const inner = event.event;
  if (!isRecord(inner)) return null;
  const phase = inner.type;
  if (phase !== 'item.started' && phase !== 'item.completed') return null;
  const item = inner.item;
  if (!isRecord(item) || item.type !== 'dynamic_tool_call') return null;
  const { id, tool, status, success } = item;
  if (typeof id !== 'string' || id.length === 0) return null;
  if (typeof tool !== 'string' || tool.length === 0) return null;
  return {
    phase,
    toolUseId: `codex-${id}`,
    tool,
    status: typeof status === 'string' ? status : '',
    success: typeof success === 'boolean' ? success : null,
  };
}

export function readToolResultEntries(event: unknown): ToolResultEntry[] {
  const codexItem = readCodexDynamicToolItem(event);
  if (codexItem) {
    if (codexItem.phase !== 'item.completed') return [];
    return [
      {
        toolUseId: codexItem.toolUseId,
        isError: codexItem.success === false || codexItem.status === 'failed',
      },
    ];
  }

  const content = readMessageContent(event);
  if (!content) return [];

  const out: ToolResultEntry[] = [];
  for (const entry of content) {
    if (!isRecord(entry)) continue;
    if (entry.type !== 'tool_result') continue;
    const toolUseId = entry.tool_use_id;
    if (typeof toolUseId !== 'string') continue;
    out.push({ toolUseId, isError: entry.is_error === true });
  }
  return out;
}

export function hasErroredToolResult(event: unknown): boolean {
  return readToolResultEntries(event).some((entry) => entry.isError);
}
