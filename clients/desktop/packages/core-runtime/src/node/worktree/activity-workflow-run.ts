import { constants as fsConstants } from 'node:fs';
import { open, realpath, stat, type FileHandle } from 'node:fs/promises';
import { homedir } from 'node:os';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';
import {
  CORE_WORKTREE_ACTIVITY_WORKFLOW_AGENTS_MAX,
  CORE_WORKTREE_ACTIVITY_WORKFLOW_PHASES_MAX,
  CORE_WORKTREE_ACTIVITY_WORKFLOW_TRANSCRIPT_BYTES_MAX,
  CORE_WORKTREE_ACTIVITY_WORKFLOW_TRANSCRIPT_LINES_MAX,
  type CoreWorktreeActivityWorkflowAgent,
  type CoreWorktreeActivityWorkflowPhase,
  type CoreWorktreeActivityWorkflowRunState,
} from '@canopy/protocol/canopy-core';
import type { PlatformOperatingSystem } from '../../platform/platform-services';
import type { ConfinedWindowReader } from '../bounded-file-reader';

const SAFE_RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SAFE_AGENT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_WORKFLOW_ARTIFACT_BYTES = 4 * 1024 * 1024;
const MAX_WORKFLOW_ENRICHMENT_TOTAL_BYTES = 4 * 1024 * 1024;
const MAX_LIVE_META_BYTES = 64 * 1024;
const MAX_LIVE_PROMPT_PREFIX_BYTES = 16 * 1024;
const LIVE_PROMPT_MAX_CHARS = 400;
/** Desktop's `INITIAL_PROMPT_PREFIX_BYTES` (`workflow-run-reader.ts`). */
const TRANSCRIPT_PROMPT_PREFIX_BYTES = 64 * 1024;
const NOT_REGULAR_FILE_MESSAGE = 'Workflow artifact is not a regular file';
const O_NOFOLLOW_ANY_DARWIN = 0x20000000;

export class ActivityWorkflowPathError extends Error {
  override readonly name = 'ActivityWorkflowPathError';
}

export class ActivityWorkflowLimitError extends Error {
  override readonly name = 'ActivityWorkflowLimitError';
}

export class ActivityWorkflowReaderUnavailableError extends Error {
  override readonly name = 'ActivityWorkflowReaderUnavailableError';
}

export interface ActivityWorkflowReadOptions {
  readonly homeDir?: string;
  readonly claudeConfigDir?: string;
  readonly signal?: AbortSignal;
  /**
   * Host operating system (`PlatformServices.os`, passed by the daemon
   * composition); core-runtime reads no `process.platform` for it.
   */
  readonly platform: PlatformOperatingSystem;
  readonly windowsFs?: () => ConfinedWindowReader;
}

interface ConfinedWorkflowAnchor {
  readonly root: string;
  readonly segments: readonly string[];
  readonly canonicalPath: string;
}

function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null
    ? Reflect.get(error, 'code')
    : undefined;
}

function isDriveRelativeOrDevicePath(filePath: string): boolean {
  // Windows drive-relative path (e.g. `C:foo`)
  if (/^[A-Za-z]:(?![\\/])/.test(filePath)) return true;
  // Windows extended / device paths (`\\?\`, `\\.\`, `//?/`, `//./`)
  if (/^[/\\]{2}[?.][/\\]/.test(filePath)) return true;
  return false;
}

async function safeRealpath(filePath: string): Promise<string> {
  try {
    return await realpath(filePath);
  } catch {
    const parent = dirname(filePath);
    if (parent === filePath) return filePath;
    return join(await safeRealpath(parent), basename(filePath));
  }
}

function normalizeForComparison(value: string, isWin32: boolean): string {
  return isWin32 ? value.toLowerCase() : value;
}

function relativeSegmentsInsideRoot(
  root: string,
  target: string,
  isWin32: boolean,
): readonly string[] | null {
  const normRoot = normalizeForComparison(root, isWin32);
  const normTarget = normalizeForComparison(target, isWin32);
  if (normTarget === normRoot) return [];
  const rootPrefix = normRoot.endsWith(sep) ? normRoot : `${normRoot}${sep}`;
  if (!normTarget.startsWith(rootPrefix)) return null;
  const rel = relative(root, target);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null;
  const segments = rel.split(/[\\/]+/);
  if (
    segments.length === 0 ||
    segments.some((part) => part.length === 0 || part === '.' || part === '..')
  ) {
    return null;
  }
  return segments;
}

async function resolveAllowedWorkflowAnchor(
  filePath: string,
  options: ActivityWorkflowReadOptions,
): Promise<ConfinedWorkflowAnchor> {
  options.signal?.throwIfAborted();
  if (
    !filePath ||
    filePath.includes('\0') ||
    isDriveRelativeOrDevicePath(filePath) ||
    !isAbsolute(filePath) ||
    filePath.split(/[\\/]+/).some((segment) => segment === '..')
  ) {
    throw new ActivityWorkflowPathError('Invalid workflow path');
  }

  const isWin32 = options.platform === 'win32';
  const effectiveHome = options.homeDir?.trim() || homedir();
  const effectiveClaudeDir =
    options.claudeConfigDir?.trim() || join(effectiveHome, '.claude');

  const resolved = resolve(filePath);
  const [real, homeReal, claudeReal] = await Promise.all([
    safeRealpath(resolved),
    safeRealpath(resolve(effectiveHome)),
    safeRealpath(resolve(effectiveClaudeDir)),
  ]);
  options.signal?.throwIfAborted();

  // Prefer the more specific root (`claudeReal` before `homeReal`) so confined
  // walks traverse fewer components when the artifact lives in CLAUDE_CONFIG_DIR.
  const allowedRoots = [claudeReal, homeReal];
  let matchedRoot: string | undefined;
  let segments: readonly string[] | null = null;
  for (const root of allowedRoots) {
    const candidate = relativeSegmentsInsideRoot(root, real, isWin32);
    if (candidate !== null) {
      matchedRoot = root;
      segments = candidate;
      break;
    }
  }
  if (!matchedRoot || !segments) {
    throw new ActivityWorkflowPathError(
      'workflow path must be under an allowed directory',
    );
  }
  if (!/(^|[\\/])workflows([\\/]|$)/.test(real)) {
    throw new ActivityWorkflowPathError(
      'workflow path must be a workflows artifact',
    );
  }
  return { root: matchedRoot, segments, canonicalPath: real };
}

/**
 * Validate that a workflow artifact path is under home or `CLAUDE_CONFIG_DIR`
 * and names a `workflows` artifact without `..` traversal, NUL bytes,
 * drive-relative, or device paths. Returns the canonical path.
 */
export async function assertAllowedActivityWorkflowPath(
  filePath: string,
  options: ActivityWorkflowReadOptions,
): Promise<string> {
  const anchor = await resolveAllowedWorkflowAnchor(filePath, options);
  return anchor.canonicalPath;
}

function deriveWorkflowRunStatePath(
  transcriptDir: string,
  runId: string,
): string {
  const sessionDir = dirname(dirname(dirname(transcriptDir)));
  return join(sessionDir, 'workflows', `${runId}.json`);
}

function deriveWorkflowJournalPath(transcriptDir: string): string {
  return join(transcriptDir, 'journal.jsonl');
}

function deriveWorkflowAgentMetaPath(
  transcriptDir: string,
  agentId: string,
): string {
  if (!SAFE_AGENT_ID_RE.test(agentId)) {
    throw new ActivityWorkflowPathError('Invalid agentId');
  }
  return join(transcriptDir, `agent-${agentId}.meta.json`);
}

function deriveWorkflowAgentTranscriptPath(
  transcriptDir: string,
  agentId: string,
): string {
  if (!SAFE_AGENT_ID_RE.test(agentId)) {
    throw new ActivityWorkflowPathError('Invalid agentId');
  }
  return join(transcriptDir, `agent-${agentId}.jsonl`);
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function truncateText(value: string, maxChars: number): string {
  return value.length > maxChars ? `${value.slice(0, maxChars)}…` : value;
}

interface ConfinedReadOutcome {
  readonly text: string;
  readonly bytesRead: number;
  readonly mtimeMs?: number;
  /** Where a `tail` read began; 0 for `full` and `head`. */
  readonly startOffset: number;
}

type ConfinedReadMode = 'full' | 'head' | 'tail';

async function readHandleFixed(
  handle: FileHandle,
  maxBytes: number,
  mode: ConfinedReadMode,
  signal?: AbortSignal,
): Promise<{
  readonly bytes: Buffer;
  readonly mtimeMs: number;
  readonly startOffset: number;
}> {
  const before = await handle.stat({ bigint: true });
  if (!before.isFile()) {
    throw new ActivityWorkflowPathError(NOT_REGULAR_FILE_MESSAGE);
  }
  if (before.nlink > 1n) {
    throw new ActivityWorkflowPathError(
      'Workflow artifact must not be hard-linked',
    );
  }
  const fileSize = Number(before.size);
  if (before.size < 0n || !Number.isSafeInteger(fileSize)) {
    throw new ActivityWorkflowLimitError(
      'Workflow artifact exceeds size limit',
    );
  }
  if (mode === 'full' && fileSize > maxBytes) {
    throw new ActivityWorkflowLimitError(
      'Workflow artifact exceeds size limit',
    );
  }
  const readCap = mode === 'full' ? maxBytes + 1 : maxBytes;
  const targetBytes = Math.min(
    readCap,
    Math.max(0, fileSize + (mode === 'full' ? 1 : 0)),
  );
  // A tail read takes the newest `maxBytes` as the file stood at the first
  // stat; a writer appending meanwhile only adds lines a later read sees.
  const startOffset = mode === 'tail' ? Math.max(0, fileSize - maxBytes) : 0;
  const buffer = Buffer.allocUnsafe(targetBytes);
  let offset = 0;
  while (offset < targetBytes) {
    signal?.throwIfAborted();
    const { bytesRead } = await handle.read(
      buffer,
      offset,
      targetBytes - offset,
      startOffset + offset,
    );
    if (bytesRead === 0) break;
    offset += bytesRead;
  }
  if (mode === 'full' && offset > maxBytes) {
    throw new ActivityWorkflowLimitError(
      'Workflow artifact exceeds size limit',
    );
  }
  const after = await handle.stat({ bigint: true });
  if (
    !after.isFile() ||
    after.dev !== before.dev ||
    after.ino !== before.ino ||
    after.nlink > 1n
  ) {
    throw new ActivityWorkflowPathError(
      'Workflow artifact changed during read',
    );
  }
  // A file that grew past the cap while it was read is over the cap, never a
  // shorter prefix that a caller parses as an incomplete snapshot.
  if (mode === 'full' && after.size > BigInt(maxBytes)) {
    throw new ActivityWorkflowLimitError(
      'Workflow artifact exceeds size limit',
    );
  }
  const mtimeMs = Number(after.mtimeMs);
  return {
    bytes: buffer.subarray(0, offset),
    mtimeMs: Number.isFinite(mtimeMs) ? mtimeMs : Date.now(),
    startOffset,
  };
}

/**
 * Opens and reads a workflow artifact anchored beneath its verified root
 * without following symlinks, junctions, or reparse points in any component.
 * Returns `null` ONLY when the artifact does not exist (`ENOENT`/`ENOTDIR`).
 */
async function readConfinedWorkflowFile(
  anchor: ConfinedWorkflowAnchor,
  maxBytes: number,
  mode: ConfinedReadMode,
  options: ActivityWorkflowReadOptions,
): Promise<ConfinedReadOutcome | null> {
  const { platform, signal } = options;
  signal?.throwIfAborted();
  if (anchor.segments.length === 0) {
    throw new ActivityWorkflowPathError('Invalid workflow file path');
  }

  if (platform === 'win32') {
    if (!options.windowsFs) {
      throw new ActivityWorkflowReaderUnavailableError(
        'Confined Windows workflow file reader is unavailable.',
      );
    }
    const result = await options
      .windowsFs()
      .readWindow(anchor.root, anchor.segments, maxBytes, mode);
    signal?.throwIfAborted();
    switch (result.state) {
      case 'present': {
        const buf = Buffer.from(
          result.bytes.buffer,
          result.bytes.byteOffset,
          result.bytes.byteLength,
        );
        // The native reader returns no time. Only the modification time is
        // taken by path; the bytes stay the handle-anchored read's.
        const mtimeMs = await stat(join(anchor.root, ...anchor.segments)).then(
          (info) => info.mtimeMs,
          () => undefined,
        );
        signal?.throwIfAborted();
        return {
          text: buf.toString('utf8'),
          bytesRead: buf.byteLength,
          ...(mtimeMs !== undefined && Number.isFinite(mtimeMs)
            ? { mtimeMs }
            : {}),
          startOffset:
            mode === 'tail' ? Math.max(0, result.fileSize - buf.byteLength) : 0,
        };
      }
      case 'absent':
        return null;
      case 'too-large':
        throw new ActivityWorkflowLimitError(
          'Workflow artifact exceeds size limit',
        );
      case 'unavailable':
        throw new ActivityWorkflowReaderUnavailableError(
          'Confined Windows workflow file reader is unavailable.',
        );
      case 'root-changed':
      case 'root-unavailable':
      case 'unreadable':
        throw new ActivityWorkflowPathError('Workflow artifact path is unsafe');
    }
  }

  const baseFlags =
    fsConstants.O_RDONLY |
    (typeof fsConstants.O_NONBLOCK === 'number' ? fsConstants.O_NONBLOCK : 0);
  const noFollow =
    typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;

  if (platform === 'linux') {
    const dirFlags = baseFlags | fsConstants.O_DIRECTORY | noFollow;
    let dirHandle: FileHandle;
    try {
      dirHandle = await open(anchor.root, dirFlags);
    } catch (error) {
      const code = errorCode(error);
      if (code === 'ENOENT' || code === 'ENOTDIR') return null;
      if (code === 'ELOOP') {
        throw new ActivityWorkflowPathError('Workflow root is a symlink');
      }
      throw error;
    }
    try {
      for (const segment of anchor.segments.slice(0, -1)) {
        signal?.throwIfAborted();
        const next = await open(
          `/proc/self/fd/${dirHandle.fd}/${segment}`,
          dirFlags,
        );
        await dirHandle.close();
        dirHandle = next;
      }
      const leaf = anchor.segments[anchor.segments.length - 1] ?? '';
      const fileHandle = await open(
        `/proc/self/fd/${dirHandle.fd}/${leaf}`,
        baseFlags | noFollow,
      );
      try {
        const { bytes, mtimeMs, startOffset } = await readHandleFixed(
          fileHandle,
          maxBytes,
          mode,
          signal,
        );
        return {
          text: bytes.toString('utf8'),
          bytesRead: bytes.byteLength,
          mtimeMs,
          startOffset,
        };
      } finally {
        await fileHandle.close();
      }
    } catch (error) {
      signal?.throwIfAborted();
      if (
        error instanceof ActivityWorkflowPathError ||
        error instanceof ActivityWorkflowLimitError
      ) {
        throw error;
      }
      const code = errorCode(error);
      if (code === 'ENOENT' || code === 'ENOTDIR') return null;
      if (code === 'ELOOP' || code === 'EISDIR') {
        throw new ActivityWorkflowPathError(
          'Workflow artifact path is not a confined regular file',
        );
      }
      throw error;
    } finally {
      await dirHandle.close().catch(() => undefined);
    }
  }

  // macOS (`O_NOFOLLOW_ANY` rejects symlinks in any component beneath the
  // canonical symlink-free root) and fallback POSIX.
  const openFlags =
    platform === 'darwin'
      ? baseFlags | O_NOFOLLOW_ANY_DARWIN
      : baseFlags | noFollow;
  const fullPath = join(anchor.root, ...anchor.segments);
  let fileHandle: FileHandle;
  try {
    fileHandle = await open(fullPath, openFlags);
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    if (code === 'ELOOP' || code === 'EISDIR') {
      throw new ActivityWorkflowPathError(
        'Workflow artifact path is not a confined regular file',
      );
    }
    throw error;
  }
  try {
    const { bytes, mtimeMs, startOffset } = await readHandleFixed(
      fileHandle,
      maxBytes,
      mode,
      signal,
    );
    const verifiedPath = await realpath(fullPath).catch(() => null);
    if (
      !verifiedPath ||
      relativeSegmentsInsideRoot(anchor.root, verifiedPath, false) === null
    ) {
      throw new ActivityWorkflowPathError(
        'Workflow artifact escaped its allowed root',
      );
    }
    return {
      text: bytes.toString('utf8'),
      bytesRead: bytes.byteLength,
      mtimeMs,
      startOffset,
    };
  } finally {
    await fileHandle.close();
  }
}

function parsePhases(value: unknown): CoreWorktreeActivityWorkflowPhase[] {
  if (!Array.isArray(value)) return [];
  const phases: CoreWorktreeActivityWorkflowPhase[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) continue;
    const title = asString(entry['title']);
    if (!title) continue;
    if (phases.length >= CORE_WORKTREE_ACTIVITY_WORKFLOW_PHASES_MAX) {
      throw new ActivityWorkflowLimitError(
        'Workflow phase count exceeds daemon limit',
      );
    }
    const detail = asString(entry['detail']);
    phases.push(detail ? { title, detail } : { title });
  }
  return phases;
}

function parseAgents(value: unknown): CoreWorktreeActivityWorkflowAgent[] {
  if (!Array.isArray(value)) return [];
  const agents: CoreWorktreeActivityWorkflowAgent[] = [];
  for (const entry of value) {
    if (!isRecord(entry) || entry['type'] !== 'workflow_agent') continue;
    const agentId = asString(entry['agentId']);
    const label = asString(entry['label']);
    if (!agentId || !label) continue;
    if (agents.length >= CORE_WORKTREE_ACTIVITY_WORKFLOW_AGENTS_MAX) {
      throw new ActivityWorkflowLimitError(
        'Workflow agent count exceeds daemon limit',
      );
    }
    const state = asString(entry['state']) ?? 'queued';
    const startedAt = asNumber(entry['startedAt']);
    const durationMs = asNumber(entry['durationMs']);
    const model = asString(entry['model']);
    const lastToolName = asString(entry['lastToolName']);
    const lastToolSummary = asString(entry['lastToolSummary']);
    const promptPreview = asString(entry['promptPreview']);
    const resultPreview = asString(entry['resultPreview']);
    const tokens = asNumber(entry['tokens']);
    const toolCalls = asNumber(entry['toolCalls']);
    const error = asString(entry['error']);
    agents.push({
      index: asNumber(entry['index']) ?? 0,
      label,
      phaseIndex: asNumber(entry['phaseIndex']) ?? 0,
      phaseTitle: asString(entry['phaseTitle']) ?? '',
      agentId,
      agentType: asString(entry['agentType']) ?? 'Agent',
      ...(model ? { model } : {}),
      state,
      ...(lastToolName ? { lastToolName } : {}),
      ...(lastToolSummary ? { lastToolSummary } : {}),
      ...(promptPreview ? { promptPreview } : {}),
      ...(resultPreview ? { resultPreview } : {}),
      ...(tokens !== undefined ? { tokens } : {}),
      ...(toolCalls !== undefined ? { toolCalls } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(startedAt !== undefined ? { startedAt } : {}),
      ...(startedAt !== undefined &&
      durationMs !== undefined &&
      (state === 'done' || state === 'error')
        ? { settledAt: startedAt + durationMs }
        : {}),
      ...(error !== undefined ? { error } : {}),
    });
  }
  return agents;
}

function parseWorkflowRunState(
  raw: string,
  runId: string,
): CoreWorktreeActivityWorkflowRunState | null {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(json)) return null;
  const taskId = asString(json['taskId']);
  const workflowName = asString(json['workflowName']);
  const summary = asString(json['summary']);
  const durationMs = asNumber(json['durationMs']);
  const agentCount = asNumber(json['agentCount']);
  const totalTokens = asNumber(json['totalTokens']);
  const totalToolCalls = asNumber(json['totalToolCalls']);
  const startTime = asNumber(json['startTime']);
  const result = asString(json['result']);
  return {
    runId: asString(json['runId']) ?? runId,
    ...(taskId ? { taskId } : {}),
    status: asString(json['status']) ?? 'running',
    ...(workflowName ? { workflowName } : {}),
    ...(summary ? { summary } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(agentCount !== undefined ? { agentCount } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(totalToolCalls !== undefined ? { totalToolCalls } : {}),
    ...(startTime !== undefined ? { startedAt: startTime } : {}),
    phases: parsePhases(json['phases']),
    agents: parseAgents(json['workflowProgress']),
    ...(result ? { result } : {}),
  };
}

interface WorkflowJournalAgent {
  readonly agentId: string;
  readonly label?: string;
  readonly phase?: string;
  readonly state: 'running' | 'done' | 'error';
}

interface WorkflowLiveAgentDetails {
  readonly agentId: string;
  readonly agentType?: string;
  readonly description?: string;
  readonly workflowPhase?: string;
  readonly promptPreview?: string;
  readonly startedAt?: number;
  readonly modifiedAt?: number;
}

function parseWorkflowJournal(journalText: string): {
  readonly agents: WorkflowJournalAgent[];
  readonly phases: string[];
} {
  const order: string[] = [];
  const agentsById = new Map<string, WorkflowJournalAgent>();
  const phases: string[] = [];
  const seenPhases = new Set<string>();
  for (const line of journalText.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isRecord(entry)) continue;
    const type = asString(entry['type']);
    if (type !== 'started' && type !== 'result' && type !== 'failed') continue;
    const agentId = asString(entry['agentId']);
    if (!agentId || !SAFE_AGENT_ID_RE.test(agentId)) continue;

    const previous = agentsById.get(agentId);
    if (!previous) {
      if (order.length >= CORE_WORKTREE_ACTIVITY_WORKFLOW_AGENTS_MAX) {
        throw new ActivityWorkflowLimitError(
          'Workflow journal agent count exceeds daemon limit',
        );
      }
      order.push(agentId);
    }
    if (type === 'started') {
      const label = asString(entry['label']) ?? previous?.label;
      const phase = asString(entry['phase']) ?? previous?.phase;
      if (phase && !seenPhases.has(phase)) {
        if (phases.length >= CORE_WORKTREE_ACTIVITY_WORKFLOW_PHASES_MAX) {
          throw new ActivityWorkflowLimitError(
            'Workflow journal phase count exceeds daemon limit',
          );
        }
        seenPhases.add(phase);
        phases.push(phase);
      }
      agentsById.set(agentId, {
        agentId,
        ...(label ? { label } : {}),
        ...(phase ? { phase } : {}),
        state: 'running',
      });
    } else {
      agentsById.set(agentId, {
        agentId,
        ...(previous?.label ? { label: previous.label } : {}),
        ...(previous?.phase ? { phase: previous.phase } : {}),
        state: type === 'result' ? 'done' : 'error',
      });
    }
  }
  return {
    agents: order.flatMap((agentId) => {
      const agent = agentsById.get(agentId);
      return agent ? [agent] : [];
    }),
    phases,
  };
}

function parseAgentMeta(metaText: string): {
  readonly agentType?: string;
  readonly description?: string;
  readonly workflowPhase?: string;
} {
  let meta: unknown;
  try {
    meta = JSON.parse(metaText);
  } catch {
    return {};
  }
  if (!isRecord(meta)) return {};
  const agentType = asString(meta['agentType']);
  const description = asString(meta['description']);
  const workflowPhase = asString(meta['workflowPhase']);
  return {
    ...(agentType ? { agentType } : {}),
    ...(description ? { description } : {}),
    ...(workflowPhase ? { workflowPhase } : {}),
  };
}

function extractAgentTranscriptStartedAt(
  jsonlText: string,
): number | undefined {
  for (const line of jsonlText.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      return undefined;
    }
    if (!isRecord(entry)) return undefined;
    const timestamp = asString(entry['timestamp']);
    if (!timestamp) return undefined;
    const startedAt = Date.parse(timestamp);
    return Number.isFinite(startedAt) ? startedAt : undefined;
  }
  return undefined;
}

function extractAgentPromptPreview(jsonlText: string): string | undefined {
  for (const line of jsonlText.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      return undefined;
    }
    if (!isRecord(entry) || entry['type'] !== 'user') continue;
    const message = entry['message'];
    if (!isRecord(message)) return undefined;
    const content = message['content'];
    if (typeof content === 'string') {
      const text = content.trim();
      return text.length > 0 ? text : undefined;
    }
    if (Array.isArray(content)) {
      for (const block of content) {
        if (
          isRecord(block) &&
          block['type'] === 'text' &&
          typeof block['text'] === 'string'
        ) {
          const text = block['text'].trim();
          if (text.length > 0) return text;
        }
      }
    }
    return undefined;
  }
  return undefined;
}

function buildLiveWorkflowRunState(
  runId: string,
  journal: {
    readonly agents: readonly WorkflowJournalAgent[];
    readonly phases: readonly string[];
  },
  details: readonly WorkflowLiveAgentDetails[],
  journalModifiedAt?: number,
): CoreWorktreeActivityWorkflowRunState | null {
  if (journal.agents.length === 0) return null;

  const detailsById = new Map<string, WorkflowLiveAgentDetails>();
  for (const detail of details) {
    detailsById.set(detail.agentId, detail);
  }
  const phases: CoreWorktreeActivityWorkflowPhase[] = journal.phases.map(
    (title) => ({ title }),
  );
  const agents: CoreWorktreeActivityWorkflowAgent[] = [];
  const activityTimes: number[] =
    journalModifiedAt !== undefined ? [journalModifiedAt] : [];
  let startedAt: number | undefined;

  let index = 0;
  for (const journalAgent of journal.agents) {
    index += 1;
    const detail = detailsById.get(journalAgent.agentId);
    const phaseTitle = journalAgent.phase ?? detail?.workflowPhase ?? '';
    const phaseIndex = journal.phases.indexOf(phaseTitle);
    const agentStartedAt = detail?.startedAt;
    if (agentStartedAt !== undefined && Number.isFinite(agentStartedAt)) {
      startedAt =
        startedAt === undefined
          ? agentStartedAt
          : Math.min(startedAt, agentStartedAt);
    }
    if (
      detail?.modifiedAt !== undefined &&
      Number.isFinite(detail.modifiedAt)
    ) {
      activityTimes.push(detail.modifiedAt);
    }
    const settledAt =
      journalAgent.state === 'done' || journalAgent.state === 'error'
        ? detail?.modifiedAt
        : undefined;
    agents.push({
      index,
      label:
        journalAgent.label ??
        detail?.description ??
        `Agent ${journalAgent.agentId.slice(0, 8)}`,
      phaseIndex: phaseIndex >= 0 ? phaseIndex : 0,
      phaseTitle,
      agentId: journalAgent.agentId,
      agentType: detail?.agentType ?? 'Agent',
      state: journalAgent.state,
      ...(detail?.promptPreview ? { promptPreview: detail.promptPreview } : {}),
      ...(agentStartedAt !== undefined && Number.isFinite(agentStartedAt)
        ? { startedAt: agentStartedAt }
        : {}),
      ...(settledAt !== undefined ? { settledAt } : {}),
    });
  }

  return {
    runId,
    status: 'running',
    phases,
    agents,
    agentCount: agents.length,
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(activityTimes.length > 0
      ? {
          lastActivityAt: activityTimes.reduce(
            (latest, timestamp) => Math.max(latest, timestamp),
            activityTimes[0] ?? 0,
          ),
        }
      : {}),
  };
}

/** The live enrichment reads ran past their aggregate byte budget. */
function enrichmentExhausted(): ActivityWorkflowLimitError {
  return new ActivityWorkflowLimitError(
    'Workflow agent details exceed the enrichment byte budget',
  );
}

export async function readActivityWorkflowRun(
  rawTranscriptDir: string,
  runId: string,
  options: ActivityWorkflowReadOptions,
): Promise<CoreWorktreeActivityWorkflowRunState | null> {
  options.signal?.throwIfAborted();
  if (!SAFE_RUN_ID_RE.test(runId)) {
    throw new ActivityWorkflowPathError(
      'Invalid runId: must be alphanumeric with hyphens, dots, or underscores',
    );
  }
  const transcriptAnchor = await resolveAllowedWorkflowAnchor(
    rawTranscriptDir,
    options,
  );
  const runStateAnchor = await resolveAllowedWorkflowAnchor(
    deriveWorkflowRunStatePath(transcriptAnchor.canonicalPath, runId),
    options,
  );

  // Completed run-state snapshot is written once the workflow settles.
  // Fall through to the live journal ONLY if the snapshot is absent (null)
  // or incomplete/malformed JSON while being written; propagate size-limit,
  // path-confinement, reader-unavailable, and abort errors!
  const runStateRead = await readConfinedWorkflowFile(
    runStateAnchor,
    MAX_WORKFLOW_ARTIFACT_BYTES,
    'full',
    options,
  );
  if (runStateRead !== null) {
    const parsed = parseWorkflowRunState(runStateRead.text, runId);
    if (parsed) {
      return parsed;
    }
  }

  options.signal?.throwIfAborted();
  const journalAnchor = await resolveAllowedWorkflowAnchor(
    deriveWorkflowJournalPath(transcriptAnchor.canonicalPath),
    options,
  );
  const journalRead = await readConfinedWorkflowFile(
    journalAnchor,
    MAX_WORKFLOW_ARTIFACT_BYTES,
    'full',
    options,
  );
  if (journalRead === null) {
    return null;
  }

  const journal = parseWorkflowJournal(journalRead.text);
  if (journal.agents.length === 0) {
    return null;
  }

  let remainingEnrichmentBytes = MAX_WORKFLOW_ENRICHMENT_TOTAL_BYTES;
  const agentDetails: WorkflowLiveAgentDetails[] = [];
  for (const { agentId } of journal.agents) {
    options.signal?.throwIfAborted();
    let meta: ReturnType<typeof parseAgentMeta> = {};
    if (remainingEnrichmentBytes <= 0) throw enrichmentExhausted();
    const metaAnchor = await resolveAllowedWorkflowAnchor(
      deriveWorkflowAgentMetaPath(transcriptAnchor.canonicalPath, agentId),
      options,
    );
    const metaBudget = Math.min(MAX_LIVE_META_BYTES, remainingEnrichmentBytes);
    const metaRead = await readConfinedWorkflowFile(
      metaAnchor,
      metaBudget,
      'head',
      options,
    );
    if (metaRead !== null) {
      // A read the budget clipped is over the budget.
      if (metaBudget < MAX_LIVE_META_BYTES && metaRead.bytesRead >= metaBudget)
        throw enrichmentExhausted();
      remainingEnrichmentBytes -= metaRead.bytesRead;
      meta = parseAgentMeta(metaRead.text);
    }

    let promptPreview: string | undefined;
    let startedAt: number | undefined;
    let modifiedAt: number | undefined;
    if (remainingEnrichmentBytes <= 0) throw enrichmentExhausted();
    const agentTranscriptAnchor = await resolveAllowedWorkflowAnchor(
      deriveWorkflowAgentTranscriptPath(
        transcriptAnchor.canonicalPath,
        agentId,
      ),
      options,
    );
    const promptBudget = Math.min(
      MAX_LIVE_PROMPT_PREFIX_BYTES,
      remainingEnrichmentBytes,
    );
    const prefixRead = await readConfinedWorkflowFile(
      agentTranscriptAnchor,
      promptBudget,
      'head',
      options,
    );
    if (prefixRead !== null) {
      if (
        promptBudget < MAX_LIVE_PROMPT_PREFIX_BYTES &&
        prefixRead.bytesRead >= promptBudget
      )
        throw enrichmentExhausted();
      remainingEnrichmentBytes -= prefixRead.bytesRead;
      const extracted = extractAgentPromptPreview(prefixRead.text);
      if (extracted) {
        promptPreview = truncateText(
          extracted.replace(/\s+/g, ' '),
          LIVE_PROMPT_MAX_CHARS,
        );
      }
      startedAt = extractAgentTranscriptStartedAt(prefixRead.text);
      modifiedAt = prefixRead.mtimeMs;
    }

    agentDetails.push({
      agentId,
      ...meta,
      ...(promptPreview ? { promptPreview } : {}),
      ...(startedAt !== undefined ? { startedAt } : {}),
      ...(modifiedAt !== undefined ? { modifiedAt } : {}),
    });
  }

  options.signal?.throwIfAborted();
  return buildLiveWorkflowRunState(
    runId,
    journal,
    agentDetails,
    journalRead.mtimeMs,
  );
}

/** One workflow agent's transcript tail (`activity:read-workflow-agent-transcript`). */
export interface ActivityWorkflowAgentTranscript {
  readonly lines: string[];
  readonly truncated: boolean;
  readonly initialPrompt?: string;
}

/**
 * The newest lines of a workflow agent's transcript (CAN-9912), as desktop's
 * `readWorkflowAgentTranscript` returns them: at most 20,000 non-empty lines
 * from the file's last 4 MiB, the first partial line of a cut tail dropped,
 * and the first user message from its first 64 KiB. Both reads are confined
 * beneath the run's verified root, as the run read's are. `null` when the
 * transcript does not exist.
 */
export async function readActivityWorkflowAgentTranscript(
  rawTranscriptDir: string,
  agentId: string,
  options: ActivityWorkflowReadOptions,
): Promise<ActivityWorkflowAgentTranscript | null> {
  options.signal?.throwIfAborted();
  const transcriptAnchor = await resolveAllowedWorkflowAnchor(
    rawTranscriptDir,
    options,
  );
  const agentAnchor = await resolveAllowedWorkflowAnchor(
    deriveWorkflowAgentTranscriptPath(transcriptAnchor.canonicalPath, agentId),
    options,
  );
  let tail: ConfinedReadOutcome | null;
  try {
    tail = await readConfinedWorkflowFile(
      agentAnchor,
      CORE_WORKTREE_ACTIVITY_WORKFLOW_TRANSCRIPT_BYTES_MAX,
      'tail',
      options,
    );
  } catch (error) {
    // A FIFO or a folder at the name is no transcript, as desktop's reader
    // answered (its open never blocks either). A link is still refused.
    if (
      error instanceof ActivityWorkflowPathError &&
      error.message === NOT_REGULAR_FILE_MESSAGE
    )
      return { lines: [], truncated: false };
    throw error;
  }
  if (tail === null) return null;
  if (tail.bytesRead === 0) return { lines: [], truncated: false };

  const lines = tail.text.replace(/\r\n/g, '\n').split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  if (tail.startOffset > 0 && lines.length > 0) lines.shift();
  const nonEmptyLines = lines.filter((line) => line.trim().length > 0);
  const truncated =
    tail.startOffset > 0 ||
    nonEmptyLines.length > CORE_WORKTREE_ACTIVITY_WORKFLOW_TRANSCRIPT_LINES_MAX;

  let prefix: string;
  if (tail.startOffset === 0) {
    prefix = Buffer.from(tail.text, 'utf8')
      .subarray(0, TRANSCRIPT_PROMPT_PREFIX_BYTES)
      .toString('utf8');
  } else {
    options.signal?.throwIfAborted();
    const head = await readConfinedWorkflowFile(
      agentAnchor,
      TRANSCRIPT_PROMPT_PREFIX_BYTES,
      'head',
      options,
    );
    prefix = head?.text ?? '';
  }
  const initialPrompt = extractAgentPromptPreview(prefix);
  return {
    lines: nonEmptyLines.slice(
      -CORE_WORKTREE_ACTIVITY_WORKFLOW_TRANSCRIPT_LINES_MAX,
    ),
    truncated,
    ...(initialPrompt ? { initialPrompt } : {}),
  };
}
