import { redactToolCallInputText } from '@canopy/agent-transcript/lib/tool-call-input-redaction';

export type JsonRecord = Readonly<Record<string, unknown>>;

export function isJsonRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function withField<T extends JsonRecord>(
  record: T,
  key: string,
  next: unknown,
): T {
  return record[key] === next ? record : { ...record, [key]: next };
}

export function maskTextField<T extends JsonRecord>(record: T, key: string): T {
  const value = record[key];
  return typeof value === 'string'
    ? withField(record, key, redactToolCallInputText(value))
    : record;
}

export function maskCoreAgentTaskRow<T>(row: T): T {
  if (!isJsonRecord(row)) return row;
  return maskTextField(
    maskTextField(maskTextField(row, 'title'), 'description'),
    'prompt',
  );
}

export function maskCoreTaskUserMessage<T>(
  row: T,
  options: { readonly inTask: boolean },
): T {
  if (!isJsonRecord(row) || row.role !== 'USER') return row;
  const inTask =
    options.inTask || (typeof row.taskId === 'string' && row.taskId !== '');
  if (!inTask) return row;
  const content = maskTextField(row, 'content');
  return maskTextParts(maskTextParts(content, 'content'), 'contentBlocks');
}

function maskTextParts<T extends JsonRecord>(record: T, key: string): T {
  const parts = record[key];
  if (!Array.isArray(parts)) return record;
  let changed = false;
  const masked = parts.map((part: unknown) => {
    const next =
      isJsonRecord(part) && part.type === 'text'
        ? maskTextField(part, 'text')
        : part;
    if (next !== part) changed = true;
    return next;
  });
  return changed ? withField(record, key, masked) : record;
}

function maskConversationChange<T>(change: T): T {
  if (!isJsonRecord(change)) return change;
  switch (change.type) {
    case 'task.upsert':
      return withField(change, 'task', maskCoreAgentTaskRow(change.task));
    case 'message.upsert':
      return withField(
        change,
        'message',
        maskCoreTaskUserMessage(change.message, { inTask: false }),
      );
    default:
      return change;
  }
}

export function maskConversationChangedPayload<T>(payload: T): T {
  if (!isJsonRecord(payload) || !Array.isArray(payload.changes)) return payload;
  let changed = false;
  const changes = payload.changes.map((change: unknown) => {
    const next = maskConversationChange(change);
    if (next !== change) changed = true;
    return next;
  });
  return changed ? withField(payload, 'changes', changes) : payload;
}
