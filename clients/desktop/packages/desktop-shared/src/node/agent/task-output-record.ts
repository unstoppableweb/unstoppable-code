/**
 * Each background task's output file in one chat's session, as its own
 * provider reported it (CAN-8752), so a read names only the task. The file
 * comes from the launch receipt, a `task_updated` patch or the final
 * `task_notification`, the last two being the task's own report; a receipt
 * counts only for the task the provider started for that tool use and only
 * when it names that task.
 */
const MAX_RECORDS = 64;
const MAX_RECEIPT_CHARS = 4096;
const RECEIPT =
  /ID: ([A-Za-z0-9](?:[\w.-]*[\w-])?)\)?[^\n]*?Output is being written to:? ((?:[A-Za-z]:\\|\/)[^\n]*)/g;
/**
 * The provider's closing sentence, with whatever its current wording adds
 * after it on the line ("To check interim output, ..."), the last one taken.
 */
const CLOSING =
  /^([^\n]*)\s+You will be notified (?:automatically )?when it completes\.?(?:\s[^\n]*)?$/;

/** The path: up to that sentence, or the whole line, less a final period. */
const receiptPath = (rest: string): string =>
  (CLOSING.exec(rest)?.[1] ?? rest).trimEnd().replace(/\.$/, '');

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value: unknown, key: string): string | undefined => {
  const field = record(value) ? value[key] : undefined;
  return typeof field === 'string' && field !== '' ? field : undefined;
};

/**
 * The first value for a key wins, unless `replace` (a task's own report).
 * Past the cap, the oldest key that isn't `live` goes first, even the one
 * just added, so a finished task never displaces a running one.
 */
function remember<T>(
  map: Map<string, T>,
  key: string,
  value: T,
  replace = false,
  live: (key: string) => boolean = () => false,
): void {
  if (map.has(key) && !replace) return;
  map.set(key, value);
  if (map.size <= MAX_RECORDS) return;
  const keys = Array.from(map.keys());
  map.delete(keys.find((old) => !live(old)) ?? keys[0]);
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
    running: (taskId: string) => boolean = () => false,
  ): void {
    const keep = (taskId: string, outputFile: string, replace = false): void =>
      remember(this.byTask, taskId, outputFile, replace, running);
    if (!record(data)) return;
    const taskId = text(data, 'task_id');
    if (data.type === 'system' && taskId !== undefined) {
      const toolUseId = text(data, 'tool_use_id');
      const pending = toolUseId ? this.byToolUse.get(toolUseId) : undefined;
      if (toolUseId && pending && backgroundTaskOf(toolUseId) === taskId) {
        this.byToolUse.delete(toolUseId);
        if (pending[0] === taskId) keep(taskId, pending[1]);
      }
      const patch = record(data.patch) ? data.patch : undefined;
      const outputFile =
        text(data, 'output_file') ??
        text(patch, 'output_file') ??
        text(patch, 'outputFile');
      const own =
        data.subtype === 'task_notification' || data.subtype === 'task_updated';
      if (own && outputFile) keep(taskId, outputFile, true);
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
      else if (task === receipt[0]) keep(task, receipt[1]);
    }
  }
}
