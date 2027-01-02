import { homedir } from 'node:os';
import { isAbsolute, resolve, sep } from 'node:path';

export interface AntigravityQualificationToolCall {
  title: string;
  kind?: string | null;
  inputKeys?: readonly string[];
  status?: string | null;
  offeredOptionKinds?: readonly string[];
  decision?: { decision: 'allow' | 'deny'; reason?: string };
  failureDetail?: string;
}

export type AntigravityExecutableSource = 'managed' | 'override' | 'path';

export interface AntigravityQualificationEvidence {
  runtimeVersion: string;
  executableSource?: AntigravityExecutableSource;
  capturedAt: string;
  sessionCapabilities: Record<string, unknown>;
  toolCallTitles: string[];
  additionalDirectories: { advertised: boolean; accepted: boolean | null };
  deniedOrFailedToolCalls: {
    title: string;
    reason: string;
    failureDetail?: string;
  }[];
  toolCalls?: AntigravityQualificationToolCall[];
}

export type NativeToolClass = 'read' | 'write' | 'execute' | 'mcp' | 'unknown';

export interface NativeToolObservation {
  observed: boolean;
  completed: boolean;
}

export interface AntigravityQualificationSummary {
  executableSource: AntigravityExecutableSource | null;
  nativeTitlesMatch: boolean;
  unknownTitles: string[];
  additionalDirectoriesSupported: boolean;
  nativeTools: {
    read: NativeToolObservation;
    write: NativeToolObservation;
    execute: NativeToolObservation & { commandInputKey: string | null };
  };
  observedTitleFormat: {
    format: 'legacy' | 'human-readable' | 'mixed' | 'none';
    sample: string | null;
  };
  statements: string[];
}

const NATIVE_TITLES = ['read_file', 'write_file', 'run_command'] as const;

const LEGACY_CLASS: Record<string, NativeToolClass> = {
  read_file: 'read',
  write_file: 'write',
  run_command: 'execute',
};

const MCP_TITLE = /^mcp_[A-Za-z0-9_-]+_[A-Za-z0-9_.-]+$/;

const PATH_KEYS = ['Path', 'TargetFile', 'AbsolutePath'];

const COMMAND_KEYS = ['CommandLine', 'Command', 'command', 'Cmd', 'cmd'];

export function commandInputKey(
  inputKeys: readonly string[] = [],
): string | null {
  return COMMAND_KEYS.find((key) => inputKeys.includes(key)) ?? null;
}

export function classifyNativeToolCall(call: {
  title: string;
  kind?: string | null;
  inputKeys?: readonly string[];
}): NativeToolClass {
  const legacy = LEGACY_CLASS[call.title];
  if (legacy) return legacy;
  if (MCP_TITLE.test(call.title)) return 'mcp';
  const keys = call.inputKeys ?? [];
  const hasPath = PATH_KEYS.some((key) => keys.includes(key));
  if (call.kind === 'read' && hasPath) return 'read';
  if (call.kind === 'edit' && hasPath) return 'write';
  if (call.kind === 'execute' && commandInputKey(keys)) return 'execute';
  return 'unknown';
}

const FAILURE_DETAIL_LIMIT = 2048;

function textOf(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return String(JSON.stringify(value));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return `[unserializable: ${message.replace(/\s+/g, ' ').slice(0, 200)}]`;
  }
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function pathPattern(spellings: readonly string[]): RegExp {
  return new RegExp(
    `(?:${spellings.map(escapeRegExp).join('|')})(?![A-Za-z0-9._-])`,
    'g',
  );
}

export function redactQualificationPaths<T>(
  value: T,
  scratch: string,
  home: string = homedir(),
): T {
  const bare = scratch.replace(/^\/private(?=\/)/, '');
  const patterns: [RegExp, string][] = [
    [pathPattern([...new Set([`/private${bare}`, bare])]), '<scratch>'],
  ];
  const trimmedHome = home.replace(/\/+$/, '');
  if (trimmedHome !== '') patterns.push([pathPattern([trimmedHome]), '<home>']);
  const redact = (item: unknown): unknown => {
    if (typeof item === 'string')
      return patterns.reduce(
        (text, [pattern, replacement]) => text.replace(pattern, replacement),
        item,
      );
    if (Array.isArray(item)) return item.map(redact);
    if (isRecord(item))
      return Object.fromEntries(
        Object.entries(item).map(([key, entry]) => [key, redact(entry)]),
      );
    return item;
  };
  return redact(value) as T;
}

export function toolCallFailureDetail(
  update: Record<string, unknown>,
): string | undefined {
  const parts: string[] = [];
  if (Array.isArray(update.content))
    for (const block of update.content) {
      const inner = isRecord(block) ? block.content : undefined;
      if (isRecord(inner) && typeof inner.text === 'string')
        parts.push(inner.text);
    }
  if (update.rawOutput !== undefined && update.rawOutput !== null)
    parts.push(`rawOutput: ${textOf(update.rawOutput)}`);
  if (update.error !== undefined && update.error !== null)
    parts.push(`error: ${textOf(update.error)}`);
  const detail = parts.join('\n');
  if (detail === '') return undefined;
  return detail.length <= FAILURE_DETAIL_LIMIT
    ? detail
    : `${detail.slice(0, FAILURE_DETAIL_LIMIT - 1)}…`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function recordedCalls(
  evidence: AntigravityQualificationEvidence,
): AntigravityQualificationToolCall[] {
  if (evidence.toolCalls) return evidence.toolCalls;
  return [
    ...evidence.toolCallTitles.map((title) => ({
      title,
      status: 'completed',
    })),
    ...evidence.deniedOrFailedToolCalls.map((call) => ({
      title: call.title,
      status: call.reason.startsWith('denied') ? null : 'failed',
      decision: call.reason.startsWith('denied')
        ? { decision: 'deny' as const }
        : undefined,
    })),
  ];
}

const STATEMENT_DETAIL_LIMIT = 200;

function notCountedReason(call: {
  reason: string;
  failureDetail?: string;
}): string {
  if (!call.failureDetail) return call.reason;
  const detail = call.failureDetail.replace(/\s+/g, ' ').trim();
  return `${call.reason}: ${
    detail.length <= STATEMENT_DETAIL_LIMIT
      ? detail
      : `${detail.slice(0, STATEMENT_DETAIL_LIMIT - 1)}…`
  }`;
}

const EXECUTABLE_SOURCE_PHRASE: Record<AntigravityExecutableSource, string> = {
  managed: 'managed copy',
  override: 'ANTIGRAVITY_EXECUTABLE copy',
  path: 'PATH copy',
};

const TITLE_FORMAT_PHRASE = {
  legacy: 'titles are the legacy read_file/write_file/run_command names',
  'human-readable':
    'titles are human-readable, kind+input keys identify the tool',
  mixed:
    'titles mix the legacy names with human-readable ones identified by kind+input keys',
  none: 'no call was identified as read, write or execute',
} as const;

export function summarizeQualificationEvidence(
  evidence: AntigravityQualificationEvidence,
): AntigravityQualificationSummary {
  const completed = evidence.toolCallTitles;
  const notCounted = evidence.deniedOrFailedToolCalls;
  const calls = recordedCalls(evidence);
  const missing = NATIVE_TITLES.filter((title) => !completed.includes(title));
  const nativeTitlesMatch = missing.length === 0;

  const classified = calls.map((call) => ({
    call,
    kind: classifyNativeToolCall(call),
    counted: call.status === 'completed' && call.decision?.decision !== 'deny',
  }));
  const unknownTitles = [
    ...new Set(
      classified
        .filter((entry) => entry.kind === 'unknown')
        .map((entry) => entry.call.title),
    ),
  ];
  const observe = (kind: NativeToolClass): NativeToolObservation => ({
    observed: classified.some((entry) => entry.kind === kind),
    completed: classified.some((entry) => entry.kind === kind && entry.counted),
  });
  const completedCount = (kind: NativeToolClass): number =>
    classified.filter((entry) => entry.kind === kind && entry.counted).length;
  const executeCall = classified.find((entry) => entry.kind === 'execute');
  const nativeTools = {
    read: observe('read'),
    write: observe('write'),
    execute: {
      ...observe('execute'),
      commandInputKey: executeCall
        ? commandInputKey(executeCall.call.inputKeys)
        : null,
    },
  };

  const nativeCalls = classified.filter((entry) =>
    ['read', 'write', 'execute'].includes(entry.kind),
  );
  const legacyCount = nativeCalls.filter(
    (entry) => entry.call.title in LEGACY_CLASS,
  ).length;
  const observedTitleFormat: AntigravityQualificationSummary['observedTitleFormat'] =
    {
      format:
        nativeCalls.length === 0
          ? 'none'
          : legacyCount === nativeCalls.length
            ? 'legacy'
            : legacyCount === 0
              ? 'human-readable'
              : 'mixed',
      sample: nativeCalls[0]?.call.title ?? null,
    };

  const { advertised, accepted } = evidence.additionalDirectories;
  const additionalDirectoriesSupported = advertised && accepted === true;

  const executableSource = evidence.executableSource ?? null;
  const runtime = `Antigravity ${evidence.runtimeVersion}${
    executableSource ? ` (${EXECUTABLE_SOURCE_PHRASE[executableSource]})` : ''
  }`;
  const source = `(live evidence ${evidence.capturedAt})`;
  const count = calls.length;
  const callsText = `${count} tool call${count === 1 ? '' : 's'}`;
  const uncounted =
    notCounted.length === 0
      ? ''
      : `; denied or failed, not counted: ${notCounted
          .map((call) => `${call.title} (${notCountedReason(call)})`)
          .join(', ')}`;
  const statements = [
    `VIEW-03: ${runtime} read calls completed: ${completedCount('read')}; write: ${completedCount('write')}; execute: ${completedCount('execute')}; ${TITLE_FORMAT_PHRASE[observedTitleFormat.format]}${uncounted} ${source}.`,
    count === 0
      ? `CHAT-03: ${runtime} sent no tool calls ${source}.`
      : unknownTitles.length === 0
        ? `CHAT-03: ${runtime} sent ${callsText}, every one identified as read, write, execute or mcp_<server>_<tool>${uncounted} ${source}.`
        : `CHAT-03: ${runtime} sent ${callsText} with unrecognized titles: ${unknownTitles.join(', ')}${uncounted} ${source}.`,
    !advertised
      ? `CHAT-06: ${runtime} did not advertise additionalDirectories, so the field is omitted ${source}.`
      : additionalDirectoriesSupported
        ? `CHAT-06: ${runtime} advertised additionalDirectories and accepted a session with one ${source}.`
        : `CHAT-06: ${runtime} advertised additionalDirectories but refused a session with one ${source}.`,
  ];
  return {
    executableSource,
    nativeTitlesMatch,
    unknownTitles,
    additionalDirectoriesSupported,
    nativeTools,
    observedTitleFormat,
    statements,
  };
}

export function qualificationProbeExitCode(
  stopReason: string | undefined,
): 0 | 1 {
  return stopReason === 'end_turn' ? 0 : 1;
}

export function qualificationWorkspaceRoots(
  workspace: string,
  additionalDirectories: readonly string[] = [],
): string[] {
  return [workspace, ...additionalDirectories].flatMap((root) => {
    const bare = root.replace(/^\/private(?=\/)/, '');
    return bare === root ? [root] : [root, bare];
  });
}

function inside(root: string, path: string): boolean {
  return path === root || path.startsWith(root + sep);
}

export function qualificationPermissionDecision(input: {
  operation: { tool: string; input: Record<string, unknown> } | undefined;
  optionKinds: readonly string[];
  workspaceRoots: readonly string[];
}): { decision: 'allow' | 'deny'; reason?: string } {
  const { operation } = input;
  if (!operation)
    return {
      decision: 'deny',
      reason: 'not a recognized read_file, write_file or run_command request',
    };
  if (operation.tool === 'Bash') {
    const command = operation.input.command;
    if (typeof command !== 'string' || command.trim() !== 'pwd')
      return { decision: 'deny', reason: 'command is not pwd' };
  } else {
    const path = operation.input.file_path;
    if (
      typeof path !== 'string' ||
      !input.workspaceRoots.some((root) =>
        inside(root, isAbsolute(path) ? resolve(path) : resolve(root, path)),
      )
    )
      return {
        decision: 'deny',
        reason: 'path is outside the temporary workspace',
      };
  }
  if (!input.optionKinds.includes('allow_once'))
    return {
      decision: 'deny',
      reason: `the runtime offered no allow_once option (offered: ${
        input.optionKinds.join(', ') || 'none'
      })`,
    };
  return { decision: 'allow' };
}
