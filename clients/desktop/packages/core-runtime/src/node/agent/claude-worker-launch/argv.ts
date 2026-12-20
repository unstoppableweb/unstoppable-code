import { claudeManagedSettingsGuard } from './assemble';
import {
  CLAUDE_WORKER_MODEL_ID,
  CLAUDE_WORKER_SESSION_UUID,
  isClaudeWorkerAbsolutePath,
} from './env';
import {
  ClaudeWorkerLaunchRefusedError,
  type ClaudeLaunchPermission,
  type ClaudeLaunchPlatform,
} from './types';

/*
 * A daemon Claude worker's CLI args (CAN-9909 B3a-v2): built only from a
 * closed, typed option set; no caller argv passes through. Every value-bearing
 * flag is one `--option=value` token, and every value that starts with `-`
 * (or holds a NUL) is refused, so no value can read as a flag to Commander or
 * to Claude's raw `process.argv` scans (`--bare`, `--safe-mode`, `--settings`).
 * Flags not in this schema (`--bare`, `--safe-mode`, `--add-dir`,
 * `--plugin-dir`, `--args-from-env`, `--dangerously-skip-permissions`, ...)
 * cannot be emitted.
 */

export const CLAUDE_WORKER_EFFORT_LEVELS = [
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const;

export const CLAUDE_WORKER_PERMISSION_MODES = [
  'plan',
  'bypassPermissions',
  'acceptEdits',
] as const;

/** A built-in tool name (`--tools`). */
const TOOL_NAME = /^[A-Za-z][A-Za-z0-9_:-]{0,127}$/;
/** A permission rule (`Bash(git *)`, `mcp__server__tool`); never a flag. */
const TOOL_RULE = /^[A-Za-z][^\0\r\n,]{0,511}$/;
const MAX_TURNS = 10_000;

export interface ClaudeWorkerCliOptions {
  readonly platform: ClaudeLaunchPlatform;
  readonly settingsPath: string;
  readonly mcpConfigPath: string;
  readonly permission?: ClaudeLaunchPermission;
  readonly maxTurns?: number;
  /** A UUID: `--resume` when resuming, else `--session-id`. */
  readonly sessionId: string;
  readonly resumeExistingSession: boolean;
  readonly model?: string;
  readonly effort?: string;
  /** Empty omits the flag. */
  readonly appendSystemPrompt?: string;
  /** The first user message, after `--`; empty omits it. */
  readonly initialPrompt?: string;
}

function refuse(what: string): never {
  throw new ClaudeWorkerLaunchRefusedError(
    'invalid_option_value',
    `The Claude worker launch has an invalid ${what}.`,
  );
}

function isOneOf<T extends string>(
  values: readonly T[],
  value: unknown,
): value is T {
  return (
    typeof value === 'string' && (values as readonly string[]).includes(value)
  );
}

function path(
  options: ClaudeWorkerCliOptions,
  value: string,
  what: string,
): string {
  if (
    !isClaudeWorkerAbsolutePath(options.platform, value) ||
    (options.platform === 'win32' && value.includes('%'))
  )
    refuse(what);
  return value;
}

function list(value: unknown, item: RegExp, what: string): readonly string[] {
  if (!Array.isArray(value)) refuse(what);
  for (const entry of value as unknown[])
    if (typeof entry !== 'string' || !item.test(entry)) refuse(what);
  return value as readonly string[];
}

/** Free text (a prompt): no NUL, and never flag-shaped. */
function prose(value: unknown, what: string): string | undefined {
  if (value === undefined || value === '') return undefined;
  if (
    typeof value !== 'string' ||
    value.includes('\0') ||
    value.startsWith('-')
  )
    refuse(what);
  return value;
}

/**
 * The worker's argv. Throws ClaudeWorkerLaunchRefusedError
 * ('invalid_option_value') for any value outside the schema.
 */
export function buildClaudeWorkerArgs(
  options: ClaudeWorkerCliOptions,
): string[] {
  const permission = options.permission ?? {};
  const args = [
    `--settings=${path(options, options.settingsPath, 'settings path')}`,
    `--mcp-config=${path(options, options.mcpConfigPath, 'MCP config path')}`,
    '--strict-mcp-config',
    // No ambient settings source: a worker refuses them (B3b admits them).
    '--setting-sources=',
    `--managed-settings=${JSON.stringify(claudeManagedSettingsGuard())}`,
  ];
  const skip = permission.allowDangerouslySkipPermissions;
  if (skip !== undefined && typeof skip !== 'boolean') refuse('permission');
  if (skip === true) args.push('--allow-dangerously-skip-permissions');
  if (permission.permissionMode !== undefined) {
    if (!isOneOf(CLAUDE_WORKER_PERMISSION_MODES, permission.permissionMode))
      refuse('permission mode');
    args.push(`--permission-mode=${permission.permissionMode}`);
  }
  // `--tools=` (empty) disables every built-in tool: a no-tools posture.
  if (permission.tools !== undefined)
    args.push(`--tools=${list(permission.tools, TOOL_NAME, 'tool').join(',')}`);
  if (permission.allowedTools !== undefined) {
    const allowed = list(permission.allowedTools, TOOL_RULE, 'allowed tool');
    if (allowed.length > 0) args.push(`--allowedTools=${allowed.join(',')}`);
  }
  // Only an absent deny list is empty; an explicit `null` is refused.
  const disallowed =
    permission.disallowedTools === undefined
      ? []
      : list(permission.disallowedTools, TOOL_RULE, 'disallowed tool');
  args.push(
    `--disallowedTools=${[...new Set([...disallowed, 'ScheduleWakeup'])].join(',')}`,
  );
  if (options.maxTurns !== undefined) {
    if (
      !Number.isInteger(options.maxTurns) ||
      options.maxTurns < 1 ||
      options.maxTurns > MAX_TURNS
    )
      refuse('turn limit');
    args.push(`--max-turns=${options.maxTurns}`);
  }
  if (
    typeof options.sessionId !== 'string' ||
    !CLAUDE_WORKER_SESSION_UUID.test(options.sessionId)
  )
    refuse('Claude session id');
  if (typeof options.resumeExistingSession !== 'boolean') refuse('resume flag');
  args.push(
    options.resumeExistingSession
      ? `--resume=${options.sessionId}`
      : `--session-id=${options.sessionId}`,
  );
  if (options.model !== undefined) {
    if (
      typeof options.model !== 'string' ||
      !CLAUDE_WORKER_MODEL_ID.test(options.model)
    )
      refuse('model');
    args.push(`--model=${options.model}`);
  }
  if (options.effort !== undefined) {
    if (!isOneOf(CLAUDE_WORKER_EFFORT_LEVELS, options.effort)) refuse('effort');
    args.push(`--effort=${options.effort}`);
  }
  const append = prose(options.appendSystemPrompt, 'system prompt');
  if (append !== undefined) args.push(`--append-system-prompt=${append}`);
  const prompt = prose(options.initialPrompt, 'initial prompt');
  if (prompt !== undefined) args.push('--', prompt);
  return args;
}
