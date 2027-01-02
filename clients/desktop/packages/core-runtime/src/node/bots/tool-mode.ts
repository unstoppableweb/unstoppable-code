import { createHash, createHmac, randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { lstat, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';
import { botApprovalClassPhrase } from '@canopy/protocol/bots/bot-approval-phrases';
import { stableStringify } from '@canopy/protocol/plans';
import type { BotActionClass } from '@canopy/protocol/bot-decisions';
import { BOT_MODE_LABELS, type BotMode } from '@canopy/protocol/bots/bot-mode';
import type { BotId } from '@canopy/protocol/chat-targets';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import {
  BotApprovalRequestSchema,
  type BotApprovalRequest,
} from '@canopy/protocol/canopy-core';
type BotActionClassification = BotActionClass | 'unclassified';
type BotChat = BotApprovalRequest['chat'];
const BOT_MODE_REQUEST_TOOL = 'CodexRequest';
export type BotModeDecision = 'allowed' | 'needs_approval' | 'blocked';

const ALLOW = 'allowed';
const ASK = 'needs_approval';
const BLOCK = 'blocked';

function row(
  readOnly: BotModeDecision,
  asksFirst: BotModeDecision,
  decidesSmallThings: BotModeDecision,
): Readonly<Record<BotMode, BotModeDecision>> {
  return Object.freeze({
    'read-only': readOnly,
    'asks-first': asksFirst,
    'decides-small-things': decidesSmallThings,
    autopilot: ALLOW,
  });
}

export const BOT_MODE_MATRIX: Readonly<
  Record<BotActionClassification, Readonly<Record<BotMode, BotModeDecision>>>
> = Object.freeze({
  read: row(ALLOW, ALLOW, ALLOW),
  'local-change': row(BLOCK, ASK, ALLOW),
  external: row(BLOCK, ASK, ALLOW),
  merge: row(BLOCK, ASK, ASK),
  'send-message': row(BLOCK, ASK, ASK),
  'share-settings-delete': row(BLOCK, ASK, ASK),
  shell: row(BLOCK, BLOCK, BLOCK),
  unclassified: row(BLOCK, BLOCK, BLOCK),
});

export const BOT_MODE_SHELL_ROW = row(BLOCK, ASK, ASK);
export type BotModeRefusalReason =
  | 'blocked'
  | 'needs_approval'
  | 'unclassified'
  | 'mode_unavailable'
  | 'awaiting_approval'
  | 'approved_use_run'
  | 'declined'
  | 'approval_unavailable';

export function refusalMessage(
  reason: BotModeRefusalReason,
  mode: BotMode | null,
  actionClass: BotActionClassification = 'unclassified',
  approvalId = '',
  carried = false,
): string {
  const text = ownRefusalMessage(reason, mode, actionClass, approvalId);
  return carried
    ? text
        .replace('This Bot is on', 'This work is limited to')
        .replace("This Bot's mode", 'The mode of a Bot that started this work')
    : text;
}

function ownRefusalMessage(
  reason: BotModeRefusalReason,
  mode: BotMode | null,
  actionClass: BotActionClassification,
  approvalId: string,
): string {
  const label = mode === null ? '' : BOT_MODE_LABELS[mode];
  const phrase = botApprovalClassPhrase(actionClass);
  switch (reason) {
    case 'awaiting_approval':
      return `This Bot is on ${label}, so ${phrase} waits for the person's approval. Don't retry it or work around it; continue with work that doesn't depend on it, or end your turn. You'll get a message when they answer.`;
    case 'approved_use_run':
      return `The person approved ${phrase}. Call RunApprovedAction with approvalId ${approvalId} to run it once; this call didn't run.`;
    case 'declined':
      return `The person declined ${phrase}. Don't retry it; continue without it.`;
    case 'approval_unavailable':
      return `This Bot is on ${label}, so ${phrase} needs the person's approval, and the request couldn't be saved. The call didn't run; check the current state before retrying.`;
    case 'blocked':
      return `This Bot is on ${label}, which doesn't allow this action. The call didn't run.`;
    case 'needs_approval':
      return `This Bot is on ${label}, so this action needs the person's approval, and it can't be requested from here. The call didn't run; continue without it, or ask the person to do it or to change the Bot's mode.`;
    case 'unclassified':
      return `This Bot is on ${label}, and this action is allowed only on Autopilot. The call didn't run.`;
    case 'mode_unavailable':
      return "This Bot's mode couldn't be read, so only reads are allowed now. The call didn't run.";
  }
}

function hasOwn(table: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(table, key);
}

function sha256(value: unknown): string {
  return createHash('sha256').update(stableStringify(value)).digest('hex');
}

export function botApprovalContextKey(
  botId: BotId,
  chat: BotChat,
  context: WorkspaceContext,
  accountId: string | null,
): string {
  return sha256({
    botId,
    projectId: chat.projectId,
    worktreeId: chat.worktreeId,
    chatId: chat.chatId,
    context:
      context.kind === 'organization'
        ? { kind: context.kind, organizationId: context.organizationId }
        : { kind: context.kind },
    accountId,
  });
}

export function asStoredCall(value: unknown): BotApprovalRequest['call'] {
  const json = JSON.stringify(value);
  if (json === undefined) throw new Error('call is not JSON');
  return BotApprovalRequestSchema.shape.call.parse(JSON.parse(json));
}

const NATIVE_FREE_TEXT_FIELDS: Readonly<Record<string, readonly string[]>> =
  Object.freeze({ Bash: ['description'], PowerShell: ['description'] });

export function storedNativeCall(
  toolName: string,
  toolInput: unknown,
): BotApprovalRequest['call'] {
  const dropped = hasOwn(NATIVE_FREE_TEXT_FIELDS, toolName)
    ? NATIVE_FREE_TEXT_FIELDS[toolName]
    : [];
  const value =
    typeof toolInput === 'object' &&
    toolInput !== null &&
    !Array.isArray(toolInput)
      ? Object.fromEntries(
          Object.entries(toolInput).filter(
            ([field]) => !dropped.includes(field),
          ),
        )
      : (toolInput ?? {});
  return asStoredCall(value);
}

export function botCallFingerprint(key: string, storedArgs: unknown): string {
  return sha256({ toolKey: key, args: storedArgs });
}

const hiddenCallKey = randomBytes(32);

export function heldCallFingerprint(
  key: string,
  real: BotApprovalRequest['call'],
  stored: BotApprovalRequest['call'],
): string {
  return isDeepStrictEqual(real, stored)
    ? botCallFingerprint(key, stored)
    : createHmac('sha256', hiddenCallKey)
        .update(stableStringify({ toolKey: key, args: real }))
        .digest('hex');
}

const MAIL_TURN_NATIVE_READS: ReadonlySet<string> = new Set([
  'Read',
  'Grep',
  'Glob',
  'LS',
  'NotebookRead',
  'TodoWrite',
  'TaskCreate',
  'TaskList',
  'TaskGet',
  'TaskUpdate',
  'ToolSearch',
  'AskUserQuestion',
  'BashOutput',
  'TaskOutput',
  'ExitPlanMode',
  'EnterPlanMode',
  'CronList',
  'Bash',
]);

function field(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null
    ? Reflect.get(value, key)
    : undefined;
}

export function isMailTurnNativeRead(
  toolName: string,
  toolInput: unknown,
): boolean {
  if (toolName === BOT_MODE_REQUEST_TOOL) {
    const ops = field(toolInput, 'ops');
    return (
      Array.isArray(ops) &&
      ops.length > 0 &&
      ops.every((op: unknown) => {
        const tool = field(op, 'tool');
        return (
          typeof tool === 'string' &&
          tool !== BOT_MODE_REQUEST_TOOL &&
          isMailTurnNativeRead(tool, field(op, 'input'))
        );
      })
    );
  }
  if (!MAIL_TURN_NATIVE_READS.has(toolName)) return false;
  if (toolName !== 'Bash') return true;
  const background = field(toolInput, 'run_in_background');
  return background === undefined || background === false;
}

const NATIVE_TOOL_CLASSES: Readonly<Record<string, BotActionClassification>> =
  Object.freeze({
    Read: 'read',
    Grep: 'read',
    Glob: 'read',
    LS: 'read',
    NotebookRead: 'read',
    TodoWrite: 'read',
    TaskCreate: 'read',
    TaskList: 'read',
    TaskGet: 'read',
    TaskUpdate: 'read',
    ToolSearch: 'read',
    AskUserQuestion: 'read',
    BashOutput: 'read',
    TaskOutput: 'read',
    ExitPlanMode: 'read',
    EnterPlanMode: 'read',
    Agent: 'read',
    Task: 'read',
    WebSearch: 'read',
    CronList: 'read',
    ListMcpResourcesTool: 'read',
    ReadMcpResourceTool: 'read',
    KillShell: 'local-change',
    KillBash: 'local-change',
    TaskStop: 'local-change',
    Bash: 'shell',
    PowerShell: 'shell',
    Monitor: 'shell',
    Skill: 'shell',
  });

const FILE_WRITE_TOOLS: Readonly<Record<string, string>> = Object.freeze({
  Edit: 'file_path',
  Write: 'file_path',
  MultiEdit: 'file_path',
  NotebookEdit: 'notebook_path',
});

const MCP_TOOL_CLASSES: Readonly<Record<string, BotActionClassification>> =
  Object.freeze({
    slack_get_reactions: 'read',
    slack_send_message: 'send-message',
    slack_schedule_message: 'send-message',
    slack_send_message_draft: 'send-message',
    slack_add_reaction: 'send-message',
    slack_create_canvas: 'send-message',
    slack_update_canvas: 'send-message',
    slack_create_list: 'send-message',
    slack_create_conversation: 'send-message',
    create_pull_request: 'external',
    update_pull_request: 'external',
    merge_pull_request: 'merge',
    add_issue_comment: 'send-message',
    create_pull_request_review: 'send-message',
    add_comment_to_pending_review: 'send-message',
    mark_notification: 'send-message',
  });

const MCP_TOOL_PREFIXES: readonly (readonly [
  string,
  BotActionClassification,
])[] = [
  ['slack_read_', 'read'],
  ['slack_search_', 'read'],
  ['slack_list_', 'read'],
  ['slack_add_list_', 'send-message'],
  ['slack_update_list', 'send-message'],
  ['get_', 'read'],
  ['list_', 'read'],
  ['search_', 'read'],
  ['save_', 'send-message'],
  ['create_', 'send-message'],
  ['update_', 'send-message'],
  ['delete_', 'share-settings-delete'],
];

const EXECUTION_CONFIG_DIRS: ReadonlySet<string> = new Set([
  '.git',
  '.claude',
  '.cursor',
  '.codex',
  '.husky',
  '.config',
  '.vscode',
  '.opencode',
  '.gemini',
]);
const EXECUTION_CONFIG_FILES: ReadonlySet<string> = new Set([
  '.gitconfig',
  '.gitattributes',
  '.gitmodules',
  '.envrc',
  '.npmrc',
  '.mcp.json',
  '.ripgreprc',
  '.bashrc',
  '.bash_profile',
  '.profile',
  '.zshrc',
  '.zshenv',
  '.zprofile',
  '.zlogin',
  'opencode.json',
]);

function mcpToolClass(tool: string): BotActionClassification {
  if (hasOwn(MCP_TOOL_CLASSES, tool)) return MCP_TOOL_CLASSES[tool];
  const match = MCP_TOOL_PREFIXES.find(([prefix]) => tool.startsWith(prefix));
  return match ? match[1] : 'unclassified';
}

function isMissing(error: unknown): boolean {
  const code: unknown =
    typeof error === 'object' && error !== null
      ? Reflect.get(error, 'code')
      : undefined;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

async function realWriteTarget(path: string): Promise<string> {
  const rest: string[] = [];
  let current = path;
  for (;;) {
    try {
      return join(await realpath(current), ...rest);
    } catch (error) {
      const parent = dirname(current);
      if (parent === current || !isMissing(error)) throw error;
      if ((await lstat(current).catch(() => null)) !== null) throw error;
      rest.unshift(basename(current));
      current = parent;
    }
  }
}

async function classifyBotFileWrite(
  target: unknown,
  cwd: string | undefined,
): Promise<BotActionClassification> {
  if (
    typeof target !== 'string' ||
    !isAbsolute(target) ||
    !cwd ||
    !isAbsolute(cwd)
  )
    return 'shell';
  let real: string;
  try {
    real = await realWriteTarget(resolve(target));
  } catch {
    return 'shell';
  }
  const roots = await Promise.all(
    [cwd, tmpdir(), '/tmp', '/private/tmp', '/var/folders'].map((root) =>
      realpath(root).catch(() => null),
    ),
  );
  for (const root of roots) {
    if (root === null) continue;
    const inside = relative(root, real);
    if (inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside))
      continue;
    const segments = inside.toLowerCase().split(sep);
    const configPath =
      segments.some((segment) => EXECUTION_CONFIG_DIRS.has(segment)) ||
      EXECUTION_CONFIG_FILES.has(segments[segments.length - 1] ?? '');
    return configPath ? 'shell' : 'local-change';
  }
  return 'shell';
}

const READ_ONLY_SHELL_WORD = /^[A-Za-z0-9._/@:=,+%^~-]+$/;
const READ_ONLY_GIT_COMMANDS: ReadonlySet<string> = new Set([
  'status',
  'log',
  'diff',
  'show',
  'rev-parse',
]);
const READ_ONLY_GIT_BRANCH_ARGS: ReadonlySet<string> = new Set([
  '--show-current',
  '--list',
  '--all',
  '--remotes',
  '-a',
  '-r',
  '-v',
  '-vv',
]);

function isReadOnlyShellCommand(command: unknown): boolean {
  if (typeof command !== 'string') return false;
  const words = command.trim().split(/ +/);
  if (!words.every((word) => READ_ONLY_SHELL_WORD.test(word))) return false;
  const [name, sub, ...rest] = words;
  if (name === 'pwd')
    return words.slice(1).every((arg) => arg === '-L' || arg === '-P');
  if (name === 'ls') return true;
  if (name !== 'git' || sub === undefined) return false;
  if (sub === 'branch')
    return rest.every((arg) => READ_ONLY_GIT_BRANCH_ARGS.has(arg));
  return (
    READ_ONLY_GIT_COMMANDS.has(sub) &&
    rest.every(
      (arg) => !arg.startsWith('--output') && !arg.startsWith('--ext-diff'),
    )
  );
}

const BOT_CLASS_RANK: Readonly<Record<BotActionClassification, number>> =
  Object.freeze({
    read: 0,
    'local-change': 1,
    external: 1,
    merge: 2,
    'send-message': 2,
    'share-settings-delete': 2,
    shell: 2,
    unclassified: 3,
  });

async function classifyBotRequestOps(
  ops: unknown,
  cwd: string | undefined,
): Promise<BotActionClassification> {
  if (!Array.isArray(ops) || ops.length === 0) return 'unclassified';
  let strictest: BotActionClassification = 'read';
  for (const op of ops) {
    const tool: unknown =
      typeof op === 'object' && op !== null ? Reflect.get(op, 'tool') : null;
    if (typeof tool !== 'string' || tool === BOT_MODE_REQUEST_TOOL)
      return 'unclassified';
    const actionClass = await classifyBotNativeTool(
      tool,
      Reflect.get(op, 'input'),
      cwd,
    );
    if (actionClass === 'unclassified') return actionClass;
    if (BOT_CLASS_RANK[actionClass] > BOT_CLASS_RANK[strictest])
      strictest = actionClass;
  }
  return strictest;
}

export async function classifyBotNativeTool(
  toolName: string,
  toolInput: unknown,
  cwd: string | undefined,
): Promise<BotActionClassification> {
  const input =
    typeof toolInput === 'object' && toolInput !== null ? toolInput : {};
  if (toolName === BOT_MODE_REQUEST_TOOL)
    return classifyBotRequestOps(Reflect.get(input, 'ops'), cwd);
  if (
    toolName === 'Bash' &&
    isReadOnlyShellCommand(Reflect.get(input, 'command'))
  )
    return 'read';
  if (hasOwn(NATIVE_TOOL_CLASSES, toolName))
    return NATIVE_TOOL_CLASSES[toolName];
  if (hasOwn(FILE_WRITE_TOOLS, toolName))
    return classifyBotFileWrite(
      Reflect.get(input, FILE_WRITE_TOOLS[toolName]),
      cwd,
    );
  if (toolName === 'WebFetch') {
    const url: unknown = Reflect.get(input, 'url');
    if (typeof url !== 'string' || !URL.canParse(url)) return 'shell';
    const host = new URL(url).hostname.toLowerCase().replace(/\.+$/, '');
    return host === 'slack.com' || host.endsWith('.slack.com')
      ? 'send-message'
      : 'read';
  }
  const mcp = /^mcp__.+?__(.+)$/.exec(toolName);
  return mcp ? mcpToolClass(mcp[1]) : 'unclassified';
}
