import { isDispatchActionToolName } from '../chat/tool-display';

/** What kind of work a DispatchAction call started. */
export type WorkStartKind = 'task' | 'chat' | 'worktree' | 'workflow-run';

/**
 * The work one DispatchAction call started, read from its input and its
 * result: enough for the transcript's work card to name it and open it.
 * Every id is what the call or its receipt said; nothing is looked up.
 */
export interface WorkStart {
  readonly kind: WorkStartKind;
  /** The action type, e.g. `projects.create_task`. */
  readonly actionType: string;
  /** Task title, message preview, branch or workflow name, when given. */
  readonly title: string | null;
  /**
   * The title is a name the work was given (a Task or chat's `title`, a
   * worktree receipt's applied `name`), not a message preview, branch or
   * reference standing in for one (CAN-10391).
   */
  readonly titleGiven: boolean;
  /** The owning project (a code or Cowork project), when known. */
  readonly projectId: string | null;
  /** The owning Bot, for a Bot's own Task. */
  readonly botId: string | null;
  /** The Task (a worktree or Work Entry), when the receipt names it. */
  readonly taskId: string | null;
  readonly chatId: string | null;
  readonly branch: string | null;
  readonly pipelineId: string | null;
  readonly executionId: string | null;
  /** What the receipt said: `queued` for a queued first message or run. */
  readonly receiptStatus: 'started' | 'queued';
}

const TASK_ACTIONS: ReadonlySet<string> = new Set([
  'projects.create_task',
  'bots.create_task',
]);
const CHAT_ACTIONS: ReadonlySet<string> = new Set([
  'projects.create_task_chat',
  'bots.create_task_chat',
  // A message handed to an existing chat starts work there too, so it gets
  // the same card with that chat's live status.
  'projects.send_message',
  'bots.send_message',
]);
const WORKTREE_ACTIONS: ReadonlySet<string> = new Set([
  'worktree.create',
  'worktree.create_from_link',
  'worktree.create_from',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * The result object of a DispatchAction call: the bare receipt, or one
 * wrapped in `result` / `data`, or the first JSON object in a text answer.
 */
function readResultObject(output: string): Record<string, unknown> {
  let parsed = parseJson(output);
  if (!isRecord(parsed)) {
    const start = output.indexOf('{');
    const end = output.lastIndexOf('}');
    parsed =
      start >= 0 && end > start
        ? parseJson(output.slice(start, end + 1))
        : null;
  }
  if (!isRecord(parsed)) return {};
  for (const key of ['result', 'data', 'receipt', 'value']) {
    const inner = parsed[key];
    if (isRecord(inner)) return { ...parsed, ...inner };
  }
  return parsed;
}

function firstString(
  records: readonly Record<string, unknown>[],
  keys: readonly string[],
): string | null {
  for (const record of records) {
    for (const key of keys) {
      const value = str(record[key]);
      if (value !== null) return value;
    }
  }
  return null;
}

function preview(text: string | null): string | null {
  if (text === null) return null;
  const line = text.trim().split('\n')[0]?.trim() ?? '';
  if (line === '') return null;
  return line.length > 80 ? `${line.slice(0, 79)}…` : line;
}

/**
 * The work a successful DispatchAction call started (a Task, a chat, a
 * worktree or a workflow run), or null for any other call, an error, or a
 * call still running.
 */
export function readWorkStartToolCall(
  toolName: string,
  input: string,
  result: { readonly output: string; readonly isError: boolean } | undefined,
  trustedMcpNamespace: string,
): WorkStart | null {
  if (!result || result.isError) return null;
  if (!isDispatchActionToolName(toolName, { trustedMcpNamespace })) return null;
  const parsed = parseJson(input);
  if (!isRecord(parsed) || !isRecord(parsed.action)) return null;
  const action = parsed.action;
  const actionType = str(action.type);
  if (actionType === null) return null;
  const kind: WorkStartKind | null = TASK_ACTIONS.has(actionType)
    ? 'task'
    : CHAT_ACTIONS.has(actionType)
      ? 'chat'
      : WORKTREE_ACTIONS.has(actionType)
        ? 'worktree'
        : actionType === 'pipeline.run'
          ? 'workflow-run'
          : null;
  if (kind === null) return null;

  const receipt = readResultObject(result.output);
  const address = isRecord(receipt.address) ? receipt.address : {};
  const worktree = isRecord(receipt.worktree) ? receipt.worktree : {};
  const execution = isRecord(receipt.execution) ? receipt.execution : {};
  const inputReceipt = isRecord(receipt.input) ? receipt.input : {};
  const sources = [address, worktree, execution, receipt, action];

  const projectId = firstString(sources, ['projectId', 'workspaceId']);
  const botId = firstString([address, action], ['botId']);
  const taskId =
    kind === 'worktree'
      ? firstString([worktree, receipt], ['worktreeId', 'id', 'taskId'])
      : kind === 'workflow-run'
        ? firstString([execution, receipt, action], ['worktreeId', 'taskId'])
        : firstString([address, receipt, action], ['taskId', 'worktreeId']);
  const chatId = firstString([address, receipt], ['chatId']);
  const branch = firstString(
    [worktree, receipt, action],
    ['branch', 'branchName', 'newBranch'],
  );
  const pipelineId = firstString([execution, receipt, action], ['pipelineId']);
  const executionId = firstString(
    [execution, receipt],
    ['executionId', 'runId', 'id'],
  );
  const pipelineName = firstString(
    [execution, receipt],
    ['pipelineName', 'name', 'title'],
  );

  // A worktree's name is the one its receipt says was applied (CAN-10391):
  // the action's asked title may not have been set.
  const givenTitle =
    kind === 'workflow-run'
      ? null
      : kind === 'worktree'
        ? firstString([worktree, receipt], ['name', 'title'])
        : firstString([action], ['title']);
  const title =
    givenTitle ??
    (kind === 'workflow-run'
      ? (pipelineName ?? pipelineId)
      : kind === 'worktree'
        ? (branch ?? firstString([action], ['reference', 'url', 'link']))
        : preview(
            firstString([action], ['initialMessage', 'message', 'text']),
          ));

  const queued =
    str(inputReceipt.disposition) === 'queued' ||
    str(receipt.disposition) === 'queued' ||
    str(receipt.status) === 'queued' ||
    str(execution.status) === 'queued';

  return {
    kind,
    actionType,
    title,
    titleGiven: givenTitle !== null,
    projectId,
    botId,
    taskId,
    chatId,
    branch,
    pipelineId,
    executionId: kind === 'workflow-run' ? executionId : null,
    receiptStatus: queued ? 'queued' : 'started',
  };
}
