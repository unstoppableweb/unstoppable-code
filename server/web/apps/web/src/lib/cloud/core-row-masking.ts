/**
 * Credential masking of Agentic Core's task text (CAN-9899, CAN-9901): a
 * task row's title, description and prompt (Core's copy of the spawn call's
 * arguments), and a subagent's USER messages (the spawn prompt and the
 * parent agent's later messages). Every web reader of these rows masks them
 * with the browser's tool-input rule (`redactToolCallInputText`, CAN-9881):
 * the task readers and the conversation stream on the server before a row
 * leaves it, and the shared parsers on the server and in the browser.
 *
 * Masking a masked value changes nothing, and a row with nothing to mask is
 * returned as the same object. It is a heuristic: a credential the shared
 * vocabulary does not recognise, or a row in a shape not read here, passes
 * through. Browser-safe: no server imports.
 */
import { redactToolCallInputText } from '@canopy/agent-transcript/lib/tool-call-input-redaction';

export type JsonRecord = Readonly<Record<string, unknown>>;

export function isJsonRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * `record` with `key` replaced, or `record` itself when it is unchanged. The
 * callers only ever put back a masked copy of the same value (a string for a
 * string, a record or array of the same shape), so the type holds.
 */
export function withField<T extends JsonRecord>(
  record: T,
  key: string,
  next: unknown,
): T {
  return record[key] === next ? record : { ...record, [key]: next };
}

/** `record` with its string `key` masked; any other value is kept. */
export function maskTextField<T extends JsonRecord>(record: T, key: string): T {
  const value = record[key];
  return typeof value === 'string'
    ? withField(record, key, redactToolCallInputText(value))
    : record;
}

/**
 * A Core task row, raw or parsed, with its string title, description and
 * prompt masked (an empty string stays empty, null stays null).
 */
export function maskCoreAgentTaskRow<T>(row: T): T {
  if (!isJsonRecord(row)) return row;
  return maskTextField(
    maskTextField(maskTextField(row, 'title'), 'description'),
    'prompt',
  );
}

/**
 * A Core message row with its text masked when it is a USER message of a
 * subagent task: one with a `taskId`, or any row of a task transcript
 * (`inTask`). A string `content` is masked whole; in an array `content`,
 * each `text` part's string `text`, and likewise in `contentBlocks` (the
 * task fold renders them for any role). Other parts and fields are kept.
 */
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

/** `record` with each `text` part's string `text` in its array `key` masked. */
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

/** One `conversation.changed` change with its task row or message masked. */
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

/**
 * A Core `conversation.changed` payload with each `task.upsert` task row and
 * each subagent `message.upsert` USER message masked; other changes and
 * fields are kept.
 */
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
