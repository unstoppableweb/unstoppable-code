import type {
  ApprovalCheck,
  ApprovalMode,
} from '@canopy/protocol/approval-policy';
import type {
  ApprovalRequestDetails,
  ApprovalRuleTarget,
} from '@canopy/protocol/approvals';
import { isRecord } from '../../type-guards';
import { commandInCodexShellOrAsSent } from './codex-shell-command';

export const CODEX_COMMAND_APPROVAL_METHOD =
  'item/commandExecution/requestApproval';
export const CODEX_FILE_CHANGE_APPROVAL_METHOD =
  'item/fileChange/requestApproval';
export const CODEX_PERMISSIONS_APPROVAL_METHOD =
  'item/permissions/requestApproval';
export const CODEX_MCP_APPROVAL_METHOD = 'mcpServer/elicitation/request';
export const CODEX_TOOL_CALL_METHOD = 'item/tool/call';

export interface CodexApprovalRequirement {
  check: ApprovalCheck;
  display: {
    title: string;
    description?: string;
    details: ApprovalRequestDetails;
    suggestedTarget?: ApprovalRuleTarget;
    toolUseId?: string;
  };
}

export type CodexApprovalCall =
  | {
      readonly kind: 'command';
      readonly command?: string;
      readonly cwd?: string;
      readonly network?: string;
      readonly permissions?: unknown;
    }
  | { readonly kind: 'write-stdin' }
  | { readonly kind: 'checks' };

export interface CodexApprovalAsk {
  readonly requirements: readonly CodexApprovalRequirement[];
  readonly call: CodexApprovalCall;
}

export interface CodexPermissionsAsk extends CodexApprovalAsk {
  readonly permissions: Record<string, unknown>;
}

function readString(
  record: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = record[key];
  return typeof value === 'string' ? value : undefined;
}

function readRecord(
  record: Record<string, unknown>,
  key: string,
): Record<string, unknown> | null {
  const value = record[key];
  return isRecord(value) ? value : null;
}

export function codexToolUseId(itemId: string | undefined): string | undefined {
  return itemId ? `codex-${itemId}` : undefined;
}

export const CODEX_READ_GRANT_PREFIX = 'codex:filesystem-read:';

function filesystemPermissionRequirement(
  access: 'read' | 'write',
  path: string,
  reason: string | undefined,
  toolUseId: string | undefined,
): CodexApprovalRequirement {
  if (access === 'write') {
    return {
      check: { kind: 'file-write', path, isGrant: true },
      display: {
        title: 'Codex wants additional file access',
        details: {
          kind: 'file-write',
          path,
          ...(reason ? { reason } : {}),
        },
        suggestedTarget: { kind: 'file-write', path },
        toolUseId,
      },
    };
  }
  const toolName = `${CODEX_READ_GRANT_PREFIX}${path}`;
  return {
    check: { kind: 'tool', toolName },
    display: {
      title: 'Codex wants additional file access',
      details: {
        kind: 'tool',
        toolName: 'Codex filesystem read',
        inputSummary: path,
        ...(reason ? { reason } : {}),
      },
      suggestedTarget: { kind: 'tool', toolName },
      toolUseId,
    },
  };
}

function permissionPathDisplay(value: unknown): string | null {
  if (typeof value === 'string') {
    return value;
  }
  if (!isRecord(value)) {
    return null;
  }
  const type = readString(value, 'type');
  if (type === 'path') {
    return readString(value, 'path') ?? null;
  }
  if (type === 'glob_pattern') {
    return readString(value, 'pattern') ?? null;
  }
  return null;
}

interface ParsedPermissionRequirements {
  requirements: CodexApprovalRequirement[];
  normalizedPermissions: Record<string, unknown>;
}

function permissionRequirements(
  permissions: Record<string, unknown>,
  reason: string | undefined,
  toolUseId?: string,
): ParsedPermissionRequirements | null {
  const requirements: CodexApprovalRequirement[] = [];
  const normalizedPermissions: Record<string, unknown> = {};
  const network = readRecord(permissions, 'network');
  if (network) {
    const enabled = network.enabled;
    if (
      enabled !== null &&
      enabled !== undefined &&
      typeof enabled !== 'boolean'
    ) {
      return null;
    }
    normalizedPermissions.network = { enabled: enabled ?? null };
    if (enabled === true) {
      requirements.push({
        check: { kind: 'network', host: '*', isGrant: true },
        display: {
          title: 'Codex wants unrestricted network access',
          details: {
            kind: 'network',
            host: '*',
            ...(reason ? { reason } : {}),
          },
          suggestedTarget: { kind: 'network', host: '*' },
          toolUseId,
        },
      });
    }
  } else if (
    permissions.network !== null &&
    permissions.network !== undefined
  ) {
    return null;
  }

  const fileSystem = readRecord(permissions, 'fileSystem');
  if (fileSystem) {
    const read = fileSystem.read;
    const write = fileSystem.write;
    const entries = fileSystem.entries;
    const globScanMaxDepth = fileSystem.globScanMaxDepth;
    if (
      (read !== null && read !== undefined && !Array.isArray(read)) ||
      (write !== null && write !== undefined && !Array.isArray(write)) ||
      (entries !== null && entries !== undefined && !Array.isArray(entries)) ||
      (globScanMaxDepth !== undefined &&
        (typeof globScanMaxDepth !== 'number' ||
          !Number.isInteger(globScanMaxDepth) ||
          globScanMaxDepth < 0))
    ) {
      return null;
    }
    const normalizedFileSystem: Record<string, unknown> = {
      ...(read !== undefined ? { read } : {}),
      ...(write !== undefined ? { write } : {}),
      ...(entries !== undefined ? { entries: [] } : {}),
      ...(globScanMaxDepth !== undefined ? { globScanMaxDepth } : {}),
    };
    for (const path of read ?? []) {
      if (typeof path !== 'string') return null;
      requirements.push(
        filesystemPermissionRequirement('read', path, reason, toolUseId),
      );
    }
    for (const path of write ?? []) {
      if (typeof path !== 'string') return null;
      requirements.push(
        filesystemPermissionRequirement('write', path, reason, toolUseId),
      );
    }
    const normalizedEntries: Array<Record<string, unknown>> = [];
    for (const entry of entries ?? []) {
      if (!isRecord(entry)) return null;
      const access = readString(entry, 'access');
      if (access !== 'deny' && access !== 'read' && access !== 'write') {
        return null;
      }
      const path = permissionPathDisplay(entry.path);
      if (!path) return null;
      let persistedPath: unknown;
      if (typeof entry.path === 'string') {
        persistedPath = entry.path;
      } else if (
        isRecord(entry.path) &&
        readString(entry.path, 'type') === 'path'
      ) {
        persistedPath = { type: 'path', path };
      } else {
        persistedPath = { type: 'glob_pattern', pattern: path };
      }
      normalizedEntries.push({ access, path: persistedPath });
      if (access === 'deny') continue;
      requirements.push(
        filesystemPermissionRequirement(access, path, reason, toolUseId),
      );
    }
    if (entries !== undefined) {
      normalizedFileSystem.entries = normalizedEntries;
    }
    normalizedPermissions.fileSystem = normalizedFileSystem;
  } else if (
    permissions.fileSystem !== null &&
    permissions.fileSystem !== undefined
  ) {
    return null;
  }
  return { requirements, normalizedPermissions };
}

export function codexCommandApprovalAsk(
  params: Record<string, unknown>,
  suggestPattern: (command: string) => string,
): CodexApprovalAsk | null {
  const approvalKind = readString(params, 'kind') ?? 'command';
  const reason = readString(params, 'reason');
  if (approvalKind === 'writeStdin') {
    const approvalId = readString(params, 'approvalId')?.trim();
    if (!approvalId) return null;
    return {
      requirements: [
        {
          check: { kind: 'tool', toolName: `codex:write-stdin:${approvalId}` },
          display: {
            title: 'Terminal input approval',
            details: {
              kind: 'tool',
              toolName: 'Terminal input',
              ...(reason ? { inputSummary: reason } : {}),
            },
            toolUseId: codexToolUseId(approvalId),
          },
        },
      ],
      call: { kind: 'write-stdin' },
    };
  }
  if (approvalKind !== 'command') return null;
  const itemId = readString(params, 'itemId');
  const cwd = readString(params, 'cwd');
  const sent = readString(params, 'command');
  const command =
    sent === undefined ? undefined : commandInCodexShellOrAsSent(sent, cwd);
  const networkContext = readRecord(params, 'networkApprovalContext');
  const additionalPermissions = readRecord(params, 'additionalPermissions');
  if (
    (params.networkApprovalContext !== null &&
      params.networkApprovalContext !== undefined &&
      !networkContext) ||
    (params.additionalPermissions !== null &&
      params.additionalPermissions !== undefined &&
      !additionalPermissions)
  ) {
    return null;
  }
  const overlay = additionalPermissions
    ? permissionRequirements(
        additionalPermissions,
        reason,
        codexToolUseId(itemId),
      )
    : { requirements: [], normalizedPermissions: {} };
  if (overlay === null) return null;
  const requirements: CodexApprovalRequirement[] = [];
  if (command?.trim()) {
    requirements.push({
      check: {
        kind: 'command',
        command,
        ...(sent !== command ? { sentCommand: sent } : {}),
        ...(cwd ? { cwd } : {}),
      },
      display: {
        title: 'Codex wants to run a command',
        details: {
          kind: 'command',
          command,
          ...(cwd ? { cwd } : {}),
          ...(reason ? { reason } : {}),
        },
        suggestedTarget: { kind: 'command', pattern: suggestPattern(command) },
        toolUseId: codexToolUseId(itemId),
      },
    });
  }
  const networkHost = networkContext
    ? readString(networkContext, 'host')
    : undefined;
  if (networkContext && !networkHost) return null;
  if (networkHost) {
    requirements.push({
      check: { kind: 'network', host: networkHost },
      display: {
        title: 'Codex wants network access',
        details: {
          kind: 'network',
          host: networkHost,
          ...(reason ? { reason } : {}),
        },
        suggestedTarget: { kind: 'network', host: networkHost },
        toolUseId: codexToolUseId(itemId),
      },
    });
  }
  requirements.push(...overlay.requirements);
  if (requirements.length === 0) return null;
  return {
    requirements,
    call: {
      kind: 'command',
      ...(command?.trim() ? { command } : {}),
      ...(cwd ? { cwd } : {}),
      ...(networkHost ? { network: networkHost } : {}),
      permissions: overlay.normalizedPermissions,
    },
  };
}

export function codexFileChangeApprovalAsk(
  params: Record<string, unknown>,
  item: Record<string, unknown> | undefined,
): CodexApprovalAsk | null {
  const itemId = readString(params, 'itemId');
  const grantRoot = readString(params, 'grantRoot');
  const reason = readString(params, 'reason');
  const changes: unknown =
    item && readString(item, 'type') === 'file_change' ? item.changes : [];
  const paths = Array.from(
    new Set(
      (Array.isArray(changes) ? changes : []).flatMap(
        (change: unknown): string[] => {
          if (!isRecord(change)) return [];
          return [
            readString(change, 'path'),
            readString(change, 'movePath'),
          ].filter((path): path is string => path !== undefined);
        },
      ),
    ),
  );
  if (grantRoot && !paths.includes(grantRoot)) paths.push(grantRoot);
  if (paths.length === 0) return null;
  return {
    requirements: paths.map((path): CodexApprovalRequirement => ({
      check: {
        kind: 'file-write',
        path,
        ...(path === grantRoot ? { isGrant: true } : {}),
      },
      display: {
        title: 'Codex wants to modify files',
        details: {
          kind: 'file-write',
          path,
          ...(itemId ? { itemId } : {}),
          ...(reason ? { reason } : {}),
        },
        suggestedTarget: { kind: 'file-write', path },
        toolUseId: codexToolUseId(itemId),
      },
    })),
    call: { kind: 'checks' },
  };
}

export function codexPermissionsApprovalAsk(
  params: Record<string, unknown>,
): CodexPermissionsAsk | null {
  const permissions = readRecord(params, 'permissions');
  if (!permissions) return null;
  const parsed = permissionRequirements(
    permissions,
    readString(params, 'reason'),
    codexToolUseId(readString(params, 'itemId')),
  );
  return (
    parsed && {
      requirements: parsed.requirements,
      call: { kind: 'checks' },
      permissions: parsed.normalizedPermissions,
    }
  );
}

export function codexMcpApprovalAsk(
  params: Record<string, unknown>,
): CodexApprovalAsk | null {
  const server = readString(params, 'serverName');
  const tool = readString(params, 'toolName');
  if (!server || !tool) return null;
  const paramsDisplay = readString(params, 'arguments');
  return {
    requirements: [
      {
        check: { kind: 'mcp', server, tool },
        display: {
          title: `Codex wants to use ${tool}`,
          details: {
            kind: 'mcp',
            server,
            tool,
            ...(paramsDisplay !== undefined && { paramsDisplay }),
          },
          suggestedTarget: { kind: 'mcp', server, tool },
        },
      },
    ],
    call: { kind: 'checks' },
  };
}

const TOOL_INPUT_SUMMARY_MAX = 4_000;

function toolInputSummary(input: unknown): string {
  const text = JSON.stringify(input) ?? '';
  return text.length > TOOL_INPUT_SUMMARY_MAX
    ? `${text.slice(0, TOOL_INPUT_SUMMARY_MAX)}\u2026`
    : text;
}

export function codexToolCallApprovalAsk(
  params: Record<string, unknown>,
): CodexApprovalAsk | null {
  const toolName = readString(params, 'tool');
  const callId = readString(params, 'callId');
  if (!toolName || !callId) return null;
  const command = readString(params, 'command');
  const cwd = readString(params, 'cwd');
  const toolUseId = codexToolUseId(callId);
  const title = `Use ${toolName}?`;
  if (command !== undefined) {
    const limits = Object.fromEntries(
      Object.entries(readRecord(params, 'arguments') ?? {}).filter(
        ([name]) => name !== 'command',
      ),
    );
    return {
      requirements: [
        {
          check: { kind: 'command', command, ...(cwd ? { cwd } : {}) },
          display: {
            title,
            description: `Repeated command. Limits: ${toolInputSummary(limits)}.`,
            details: { kind: 'command', command },
            toolUseId,
          },
        },
      ],
      call: { kind: 'command', command, ...(cwd ? { cwd } : {}) },
    };
  }
  return {
    requirements: [
      {
        check: { kind: 'tool', toolName },
        display: {
          title,
          details: {
            kind: 'tool',
            toolName,
            inputSummary: toolInputSummary(params.arguments),
          },
          suggestedTarget: { kind: 'tool', toolName },
          toolUseId,
        },
      },
    ],
    call: { kind: 'checks' },
  };
}

export interface CodexTurnApprovalTurn {
  readonly turnRunId: string;
  readonly messageId: string;
  readonly scope: {
    readonly workspaceId: string;
    readonly worktreeId: string;
    readonly chatId: string;
  };
  readonly cwd: string;
  readonly mode: ApprovalMode;
  readonly signal: AbortSignal;
  readonly stop?: (message: string) => void;
}

export interface CodexTurnApprovalRequest {
  readonly secretTool?: boolean;
  readonly injectedTool?: string;
  readonly method: string;
  readonly params: Record<string, unknown>;
  readonly item?: Record<string, unknown>;
  readonly subagentId?: string;
}

export interface CodexTurnApprovalAnswer {
  readonly allowed: boolean;
  readonly permissions?: Record<string, unknown>;
  readonly stopTurn?: true;
  readonly message?: string;
}

export interface CodexTurnToolCall {
  readonly toolName: string;
  readonly input: unknown;
  readonly toolUseId: string;
}

export interface CodexTurnToolAnswer {
  readonly mode?: ApprovalMode;
  readonly message?: string;
  readonly stopTurn?: true;
}

export interface CodexTurnApprovalSession {
  maySkipRequests?(): Promise<boolean>;
  approveTool?(
    call: CodexTurnToolCall,
    signal: AbortSignal,
  ): Promise<CodexTurnToolAnswer>;
  answer(
    request: CodexTurnApprovalRequest,
    signal?: AbortSignal,
  ): Promise<CodexTurnApprovalAnswer>;
  confirmTurn?(): Promise<void>;
  setMode(mode: ApprovalMode): void;
  dispose(): void;
}

export type OpenCodexTurnApprovals = (
  turn: CodexTurnApprovalTurn,
) => Promise<CodexTurnApprovalSession>;

export interface BotModeToolOp {
  readonly tool: string;
  readonly input: unknown;
  readonly toolUseId?: string;
}

export type CodexBotModeCall =
  | CodexApprovalCall
  | { readonly kind: 'mcp'; readonly args: unknown };

const BOT_MODE_REQUEST_TOOL = 'CodexRequest';

export const BOT_MODE_CHECK_FAILED_MESSAGE =
  "This Bot's mode couldn't be checked, so nothing ran. Don't retry it or work around it; continue with work that doesn't depend on it, or end your turn.";

const CODEX_GRANT_TOOL = 'CodexGrant';
const CODEX_WRITE_STDIN_TOOL = 'CodexWriteStdin';

function opForCheck(check: ApprovalCheck): BotModeToolOp {
  switch (check.kind) {
    case 'command':
      return { tool: 'Bash', input: { command: check.command } };
    case 'file-write':
      return check.isGrant === true
        ? { tool: CODEX_GRANT_TOOL, input: { write: check.path } }
        : { tool: 'Write', input: { file_path: check.path } };
    case 'mcp':
      return { tool: `mcp__${check.server}__${check.tool}`, input: {} };
    case 'network':
      return { tool: CODEX_GRANT_TOOL, input: { network: check.host } };
    case 'tool':
      return check.toolName.startsWith(CODEX_READ_GRANT_PREFIX)
        ? {
            tool: 'Read',
            input: {
              file_path: check.toolName.slice(CODEX_READ_GRANT_PREFIX.length),
            },
          }
        : { tool: CODEX_GRANT_TOOL, input: { tool: check.toolName } };
    default:
      return { tool: CODEX_GRANT_TOOL, input: { kind: check.kind } };
  }
}

export function codexBotModeOp(
  call: CodexBotModeCall,
  checks: readonly ApprovalCheck[],
): BotModeToolOp {
  switch (call.kind) {
    case 'command':
      return {
        tool: 'Bash',
        input: {
          ...(call.command === undefined ? {} : { command: call.command }),
          ...(call.cwd === undefined ? {} : { cwd: call.cwd }),
          ...(call.network === undefined ? {} : { network: call.network }),
          ...(isRecord(call.permissions) &&
          Object.keys(call.permissions).length > 0
            ? { permissions: call.permissions }
            : {}),
        },
      };
    case 'mcp': {
      const mcp = checks.find((check) => check.kind === 'mcp');
      if (mcp === undefined) return { tool: CODEX_GRANT_TOOL, input: {} };
      return {
        tool: `mcp__${mcp.server}__${mcp.tool}`,
        input: isRecord(call.args)
          ? call.args
          : { arguments: call.args ?? null },
      };
    }
    case 'write-stdin':
      return { tool: CODEX_WRITE_STDIN_TOOL, input: {} };
    case 'checks': {
      const ops = checks.map(opForCheck);
      if (ops.length === 1 && ops[0] !== undefined) return ops[0];
      return { tool: BOT_MODE_REQUEST_TOOL, input: { ops } };
    }
  }
}
