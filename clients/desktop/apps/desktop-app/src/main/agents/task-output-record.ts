/**
 * Each background task's output file in one chat's session, as its own
 * provider reported it (CAN-8752), so a read names only the task. The file
 * comes from the launch receipt or the final `task_notification`; a receipt
 * counts only for the task the provider started for that tool use and only
 * when it names that task.
 */
const MAX_RECORDS = 64;
const MAX_RECEIPT_CHARS = 4096;
const RECEIPT =
  /ID: ([A-Za-z0-9](?:[\w.-]*[\w-])?)\)?[^\n]*?Output is being written to:? ((?:[A-Za-z]:\\|\/)[^\n]*)/g;
/** The provider's whole closing sentence, only where it ends the line. */
const CLOSING =
  /^([^\n]*)\s+You will be notified (?:automatically )?when it completes\.?\s*$/;

/** The path: up to that sentence, or the whole line, less a final period. */
const receiptPath = (rest: string): string =>
  (CLOSING.exec(rest)?.[1] ?? rest).trimEnd().replace(/\.$/, '');

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value: unknown, key: string): string | undefined => {
  const field = record(value) ? value[key] : undefined;
  return typeof field === 'string' && field !== '' ? field : undefined;
};

/** The first value for a key wins, unless `replace` (a task's own report). */
function remember<T>(
  map: Map<string, T>,
  key: string,
  value: T,
  replace = false,
): void {
  if (map.has(key) && !replace) return;
  map.set(key, value);
  const oldest = map.keys().next().value;
  if (map.size > MAX_RECORDS && oldest !== undefined) map.delete(oldest);
}

/** The last launch receipt in a tool result: its task id and output file. */
function lastReceipt(block: Record<string, unknown>): [string, string] | null {
  const { content } = block;
  const body = Array.isArray(content)
    ? content.map((part) => text(part, 'text') ?? '').join('\n')
    : typeof content === 'string'
      ? content
      : '';
  let last: [string, string] | null = null;
  for (const match of body.slice(-MAX_RECEIPT_CHARS).matchAll(RECEIPT))
    last = [match[1] ?? '', receiptPath(match[2] ?? '')];
  return last;
}

export class TaskOutputRecords {
  private readonly byTask = new Map<string, string>();
  /** Receipts whose task the provider hasn't started yet, by tool use. */
  private readonly byToolUse = new Map<string, [string, string]>();

  /** The recorded output file of one task. */
  get(taskId: string): string | undefined {
    return this.byTask.get(taskId);
  }

  /** Notes one provider event, after the session's live tasks took it. */
  note(
    data: unknown,
    backgroundTaskOf: (toolUseId: string) => string | undefined,
  ): void {
    if (!record(data)) return;
    const taskId = text(data, 'task_id');
    if (data.type === 'system' && taskId !== undefined) {
      const toolUseId = text(data, 'tool_use_id');
      const pending = toolUseId ? this.byToolUse.get(toolUseId) : undefined;
      if (toolUseId && pending && backgroundTaskOf(toolUseId) === taskId) {
        this.byToolUse.delete(toolUseId);
        if (pending[0] === taskId) remember(this.byTask, taskId, pending[1]);
      }
      const outputFile = text(data, 'output_file');
      if (data.subtype === 'task_notification' && outputFile)
        remember(this.byTask, taskId, outputFile, true);
      return;
    }
    const message = record(data.message) ? data.message : undefined;
    if (data.type !== 'user' || !Array.isArray(message?.content)) return;
    for (const block of message.content) {
      const toolUseId = text(block, 'tool_use_id');
      if (!toolUseId || !record(block) || block.type !== 'tool_result')
        continue;
      const receipt = lastReceipt(block);
      if (!receipt) continue;
      const task = backgroundTaskOf(toolUseId);
      if (task === undefined) remember(this.byToolUse, toolUseId, receipt);
      else if (task === receipt[0]) remember(this.byTask, task, receipt[1]);
    }
  }
}
