// CAN-9905: shared native/MCP classification and approval identity. The
// tool's input never supplies the Bot, workspace context, mode or account.
import { createHash } from 'node:crypto';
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

/**
 * What each mode does with each class (CAN-10150). Autopilot allows every
 * class. `shell` is the one seam for S4 (CAN-10155): until it supplies its
 * decision by argument, arbitrary commands run only on Autopilot.
 */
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

/**
 * The `shell` row while shell enforcement is on (CAN-10155): every shell call
 * below Autopilot needs the person's approval, and Read-only blocks it.
 */
export const BOT_MODE_SHELL_ROW = row(BLOCK, ASK, ASK);
export type BotModeRefusalReason =
  | 'blocked'
  /** No request can be made from here (CAN-10415 R7). */
  | 'needs_approval'
  | 'unclassified'
  | 'mode_unavailable'
  /** CAN-10157: the call waits for the person's answer. */
  | 'awaiting_approval'
  /** CAN-10157: approved; RunApprovedAction runs the stored call. */
  | 'approved_use_run'
  | 'declined'
  /** CAN-10157: the request couldn't be saved or read. */
  | 'approval_unavailable';

/**
 * One fixed sentence per reason, built only from the mode's label, the
 * closed class phrase table and a store-generated approval id. `carried`
 * (CAN-10162): the mode that decided is a Bot's that started this work.
 */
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

/**
 * R4: the chat and context a grant applies in. Computed only from main's
 * own sources (the route's destination, the selected workspace context and
 * the signed-in account), never from call input.
 */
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

/** Through JSON once, as the store keeps it; the schema bounds its size. */
export function asStoredCall(value: unknown): BotApprovalRequest['call'] {
  const json = JSON.stringify(value);
  if (json === undefined) throw new Error('call is not JSON');
  return BotApprovalRequestSchema.shape.call.parse(JSON.parse(json));
}

/**
 * Free-text fields a model writes anew on each try of the same native call
 * (CAN-10415 R2): left out of its stored call, so a retry matches its grant.
 * None of them changes what runs.
 */
const NATIVE_FREE_TEXT_FIELDS: Readonly<Record<string, readonly string[]>> =
  Object.freeze({ Bash: ['description'], PowerShell: ['description'] });

/** R2: a native or MCP call's stored call: its input, less free text. */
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

/**
 * R3: the hash a request and its grant are matched by. `key` is a Canopy
 * tool key, or a native call's tool name (CAN-10415).
 */
export function botCallFingerprint(key: string, storedArgs: unknown): string {
  return sha256({ toolKey: key, args: storedArgs });
}

/**
 * Native tools that stay reads. ToolSearch only loads the schema of a tool
 * already enabled, which is gated again when called; CronList only lists.
 * Bash is a read only for the gate's closed read-only command list.
 */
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

/**
 * Whether a native or MCP read stays a read in a mail turn. Bash only in the
 * foreground: background work outlives the turn. A provider request with
 * several effects only when every op does.
 */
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
    // A skill may run shell lines as it loads, outside any tool hook.
    Skill: 'shell',
  });

/** The input field naming each file write's target. */
const FILE_WRITE_TOOLS: Readonly<Record<string, string>> = Object.freeze({
  Edit: 'file_path',
  Write: 'file_path',
  MultiEdit: 'file_path',
  NotebookEdit: 'notebook_path',
});

/** MCP tools by exact name, which wins over {@link MCP_TOOL_PREFIXES}. */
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

/** Directories and files a later command or hook would run from. */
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

/**
 * The real path a write to `path` lands on: the longest existing ancestor's
 * real path, plus the missing rest. A dangling symlink throws, since the
 * write would follow it.
 */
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

/**
 * A file write: `local-change` inside the session folder or a temp root,
 * else `shell`. Execution-config paths, and a target whose real path can't
 * be read, are `shell` everywhere.
 */
async function classifyBotFileWrite(
  target: unknown,
  cwd: string | undefined,
): Promise<BotActionClassification> {
  // Claude expands `~` and resolves a relative path against its live shell
  // folder, so only an absolute path is known.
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

/**
 * A shell word a read-only command may carry: no quote, glob, expansion,
 * redirect, pipe, separator, comment or escape. Spaces split words; any
 * other whitespace, a newline included, fails it.
 */
const READ_ONLY_SHELL_WORD = /^[A-Za-z0-9._/@:=,+%^~-]+$/;
const READ_ONLY_GIT_COMMANDS: ReadonlySet<string> = new Set([
  'status',
  'log',
  'diff',
  'show',
  'rev-parse',
]);
/** The arguments with which `git branch` only lists. */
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

/**
 * Whether a Bash command is one read-only command from a closed list:
 * `pwd`, `ls`, or `git status|log|diff|show|rev-parse` and a listing `git
 * branch`, with no option before git's command and no option that writes
 * a file or runs an external diff. Anything else is `shell`. Like the Read
 * tool, these may read outside the session folder.
 *
 * What is guaranteed: no chaining, expansion, redirect or second command,
 * and a Bot below Autopilot can't change git's configuration (`.git`,
 * `.gitattributes` and the other execution config are `shell` to write).
 * Not guaranteed: a filter, textconv driver or hook the person already
 * configured runs as git normally runs it, so a script it names in the
 * folder, which a Bot may edit, can run; and `git status` may refresh the
 * index.
 */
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

/**
 * Classes from least to most held. The order is the same in every mode
 * below Autopilot while shell enforcement is on (the matrix with
 * {@link BOT_MODE_SHELL_ROW}), so a request's strictest op decides it.
 */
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

/**
 * A provider request with several effects (CAN-10459): its strictest op's
 * class. No ops, or an op that is itself such a request, is unclassified.
 */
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
    // Nothing is stricter: a later op that throws can't soften it.
    if (actionClass === 'unclassified') return actionClass;
    if (BOT_CLASS_RANK[actionClass] > BOT_CLASS_RANK[strictest])
      strictest = actionClass;
  }
  return strictest;
}

/** A native or MCP tool call's class, by the closed tables above. */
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
