import { createHash, randomUUID } from 'node:crypto';
import { access, cp, mkdir, stat } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { dirname, join } from 'node:path';
import {
  createExternalChatDestination,
  registerExternalProject,
  reusableExternalChatDestination,
  rollbackExternalChatDestination,
  type ExternalProjectDestination,
} from '@canopy/core-runtime/node/workspace/create-orchestration';
import { readCodexRolloutSeedItems } from '@canopy/execution-engine/node/codex-runtime';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import { CanopyOperationError } from '@canopy/core-runtime';
import type { ChatScopeImportTabsResult } from '../canopy-runtime/daemon-chat-scope-import-tabs-route';
import {
  type CoreExternalProjectImportResult,
  CORE_CHAT_SCOPE_IMPORT_TABS_MAX_BYTES,
  CORE_CHAT_SCOPE_IMPORT_TABS_MAX_MESSAGES,
  CORE_CHAT_SCOPE_IMPORT_TABS_MAX_TABS,
  coreChatScopeImportTabsBytes,
} from '@canopy/protocol/canopy-core';
import {
  IPC_CHANNELS,
  type ChatSessionImportedEvent,
  type ExternalProjectCandidate,
  type ExternalProjectImportItemResult,
  type ExternalProjectImportProgressEvent,
  type ExternalProjectImportRequest,
  type ExternalProjectImportResponse,
  type ExternalProjectProvider,
  type PersistedChatTab,
  type SidebarItem,
} from '@canopy/desktop-shared/types';
import { publishCodexReconstructionSeed } from '@canopy/core-runtime/node/agent/providers/codex';
import { isElectronDaemonPreForwardRefusal } from '../canopy-runtime/electron-daemon-connection';
import { isCanopyAnswer } from '@canopy/core-client/outcome';
import { toCanopyClientError } from '@canopy/core-client';
import {
  CORE_WORKSPACE_EXTERNAL_PROJECT_LEDGER_FULL_CODE,
  CORE_WORKSPACE_EXTERNAL_PROJECT_LEDGER_MAX_SESSIONS,
} from '@canopy/protocol/canopy-core';
import {
  claudeProjectDirCandidates,
  getClaudeCodeProjectsDir,
} from '@canopy/execution-engine/node/claude/claude-project-paths';
import {
  resolveChatArchivesFilePath,
  resolveChatJournalFilePath,
  resolveChatTabsFilePath,
  resolveWorktreeCwd,
} from '../lib/resolve-worktree';
import { isRecord } from '../lib/type-guards';
import { sendToAllWindows } from '../lib/window-send';
import { getWorktreeAttachmentsDir } from '../lib/paths';
import { readCommittedChatIndexes } from '@canopy/core-runtime/node/chat/storage/chat-storage-read';
import {
  TranscriptTooLargeError,
  projectClaudeTranscriptFile,
  projectCodexRolloutFile,
  type ProjectedTranscript,
  MAX_IMPORT_TRANSCRIPT_BYTES,
} from './chat-projection';
import { getCachedExternalProjectScan, type CachedScan } from './discovery';
import { projectOpenCodeSession } from './opencode-projection';
import {
  externalProjectChatDestinationPort,
  externalProjectRegistrationPorts,
} from './registration-host';
import type { StoreReadRunner } from './store-read-runner';
import { withStoreRunner } from './store-snapshot-read';
import { StoreTranscripts } from './store-transcripts';
import { projectT3Thread } from './t3code-projection';
import {
  readExternalProjectImportLedger,
  recordExternalProjectChatDestination,
  runExternalProjectImportStep,
  recordExternalProjectSessionImports,
  findImportedSession,
  isExternalProjectLedgerOutcomeUnknown,
  withExternalProjectLedgerCommit,
  type ExternalProjectImportedSession,
  type ExternalProjectSessionImport,
} from './ledger';
import type { DiscoveredSession } from './types';

const MAX_CHATS_PER_PROJECT = 200;
const MAX_IMPORT_SCOPE_BYTES = 128 * 1024 * 1024;
const MAX_IMPORT_BUDGET_ROUNDS = 4;
const MAX_CONFIRMED_EMPTY_SESSIONS = 4096;
const confirmedEmptySessions = new Map<string, string>();

function confirmedEmptyKey(session: DiscoveredSession): string {
  return JSON.stringify([
    session.provider,
    session.storeId ?? session.id,
    session.sourcePath,
  ]);
}

async function fileRevision(
  path: string,
): Promise<readonly [number, number] | null> {
  try {
    const info = await stat(path);
    return [info.size, info.mtimeMs];
  } catch {
    return null;
  }
}

async function sourceRevisionOf(
  session: DiscoveredSession,
): Promise<string | null> {
  const paths = [session.sourcePath, session.backing?.sourcePath].filter(
    (path): path is string => path !== undefined,
  );
  const revisions: unknown[] = [session.id, session.backing?.id ?? null];
  for (const path of paths) {
    const source = await fileRevision(path);
    if (!source) return null;
    revisions.push(path, source, await fileRevision(`${path}-wal`));
  }
  return JSON.stringify(revisions);
}

function rememberConfirmedEmpty(
  session: DiscoveredSession,
  revision: string | null | undefined,
): void {
  if (typeof revision !== 'string') return;
  const key = confirmedEmptyKey(session);
  confirmedEmptySessions.delete(key);
  confirmedEmptySessions.set(key, revision);
  while (confirmedEmptySessions.size > MAX_CONFIRMED_EMPTY_SESSIONS) {
    const oldest = confirmedEmptySessions.keys().next();
    if (oldest.done) break;
    confirmedEmptySessions.delete(oldest.value);
  }
}

async function confirmedEmptySessionsOf(
  sessions: readonly DiscoveredSession[],
): Promise<Set<DiscoveredSession>> {
  const confirmed = new Set<DiscoveredSession>();
  for (const session of sessions) {
    const remembered = confirmedEmptySessions.get(confirmedEmptyKey(session));
    if (remembered === undefined) continue;
    if ((await sourceRevisionOf(session)) === remembered)
      confirmed.add(session);
  }
  return confirmed;
}

function recordNoMessages(
  outcome: ChatImportOutcome,
  session: DiscoveredSession,
): void {
  outcome.chatsSkipped += 1;
  outcome.messages.push(
    `Skipped "${session.title ?? session.id}": no messages to import.`,
  );
}
const MAX_RESULT_MESSAGES = 5;
const KEPT_DESTINATION_MESSAGE =
  'The new chat destination was kept because it is in use or could not be checked.';
const KEPT_WORKTREE_MESSAGE =
  'The new worktree was kept so that no change made in it is lost.';
const SAFE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

type ProgressEmitter = (
  event: Omit<ExternalProjectImportProgressEvent, 'scanId'>,
) => void;

type DestinationWorkspace = ExternalProjectDestination<SidebarItem>;

function providerName(provider: ExternalProjectProvider): string {
  switch (provider) {
    case 'claude':
      return 'Claude';
    case 'codex':
      return 'Codex';
    case 't3code':
      return 'T3 Code';
    case 'opencode':
      return 'OpenCode';
    default: {
      const unknown: never = provider;
      return unknown;
    }
  }
}

type ImportedTabProvider =
  | 'claude'
  | 'codex'
  | 'cursor'
  | 'copilot'
  | 'opencode';

const T3_DRIVER_PROVIDERS = new Map<string, ImportedTabProvider>([
  ['claudeAgent', 'claude'],
  ['claude', 'claude'],
  ['codex', 'codex'],
  ['cursor', 'cursor'],
  ['copilot', 'copilot'],
  ['opencode', 'opencode'],
]);

function tabProviderFor(
  session: DiscoveredSession,
): ImportedTabProvider | undefined {
  if (session.backing) return session.backing.provider;
  if (session.provider !== 't3code') return session.provider;
  return session.driver ? T3_DRIVER_PROVIDERS.get(session.driver) : undefined;
}

const FALLBACK_TITLE_DATE = new Intl.DateTimeFormat(undefined, {
  dateStyle: 'medium',
  timeStyle: 'short',
});

const MAX_EPOCH_MS = 8.64e15;

function isDisplayableEpoch(ms: number | null): ms is number {
  return ms !== null && Number.isFinite(ms) && Math.abs(ms) <= MAX_EPOCH_MS;
}

function fallbackChatTitle(
  session: DiscoveredSession,
  startedAtMs: number | null,
): string {
  const provider = providerName(session.provider);
  if (isDisplayableEpoch(startedAtMs)) {
    return `${provider} chat from ${FALLBACK_TITLE_DATE.format(startedAtMs)}`;
  }
  return `${provider} chat ${session.id.slice(0, 8)}`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function isDirectory(candidate: string): Promise<boolean> {
  try {
    return (await stat(candidate)).isDirectory();
  } catch {
    return false;
  }
}

interface NativeTranscript {
  kind: DiscoveredSession['kind'];
  id: string;
  sourcePath: string;
}

async function installClaudeTranscriptForCwd(
  session: NativeTranscript,
  cwd: string,
): Promise<boolean> {
  if (!SAFE_SESSION_ID.test(session.id)) return false;
  const [projectDir] = await claudeProjectDirCandidates(cwd);
  if (!projectDir) return false;
  const destination = join(
    getClaudeCodeProjectsDir(),
    projectDir,
    `${session.id}.jsonl`,
  );
  if (destination === session.sourcePath) return true;
  try {
    await access(destination);
    return true;
  } catch {}
  await mkdir(dirname(destination), { recursive: true });
  await cp(session.sourcePath, destination, {
    force: false,
    errorOnExist: true,
  });
  return true;
}

function nativeTranscriptOf(session: DiscoveredSession): NativeTranscript {
  return session.kind === 't3-thread' && session.backing
    ? session.backing
    : session;
}

async function buildContinuation(
  session: DiscoveredSession,
  cwd: string,
): Promise<Partial<PersistedChatTab>> {
  const native = nativeTranscriptOf(session);
  if (native.kind === 'claude-jsonl') {
    const installed = await installClaudeTranscriptForCwd(native, cwd);
    return installed
      ? { sdkSessionId: native.id, claudeForkSessionOnNextSend: true }
      : { readOnly: true };
  }
  if (native.kind !== 'codex-rollout') return { readOnly: true };
  const items = await readCodexRolloutSeedItems(native.sourcePath);
  if (items.length === 0) return { readOnly: true };
  const codexReconstructionSeedId = await publishCodexReconstructionSeed(items);
  return { codexReconstructionSeedId };
}

async function projectNative(
  native: NativeTranscript,
  context: ChatTabContext,
): Promise<ProjectedTranscript> {
  const { attachmentsDir, transcripts } = context;
  switch (native.kind) {
    case 'claude-jsonl':
      return projectClaudeTranscriptFile(native.sourcePath, { attachmentsDir });
    case 'codex-rollout':
      return projectCodexRolloutFile(native.sourcePath);
    case 'opencode-session':
      return projectOpenCodeSession(
        await transcripts.openCodeSession(native.sourcePath, native.id),
        { attachmentsDir },
      );
    case 't3-thread':
      throw new Error('A T3 Code thread has no native transcript of its own');
    default: {
      const unknown: never = native.kind;
      return unknown;
    }
  }
}

interface SessionProjection {
  projected: ProjectedTranscript;
  sourceBytes: number;
  demotedBecause?: string;
}

type NativeAttempt =
  | { kind: 'projected'; projection: SessionProjection }
  | { kind: 't3-text'; demotedBecause?: string };

async function attemptNative(
  session: DiscoveredSession,
  context: ChatTabContext,
): Promise<NativeAttempt> {
  const sourceBytes = session.sizeBytes;
  if (session.kind === 'opencode-session') {
    const projected = await projectNative(
      { ...session, id: session.storeId ?? session.id },
      context,
    );
    return { kind: 'projected', projection: { projected, sourceBytes } };
  }
  if (session.kind !== 't3-thread') {
    const projected = await projectNative(session, context);
    return { kind: 'projected', projection: { projected, sourceBytes } };
  }
  const { backing } = session;
  if (!backing) return { kind: 't3-text' };
  if (backing.sizeBytes > MAX_IMPORT_TRANSCRIPT_BYTES) {
    return {
      kind: 't3-text',
      demotedBecause: new TranscriptTooLargeError(backing.sizeBytes).message,
    };
  }
  try {
    const projected = await projectNative(backing, context);
    if (projected.messages.length > 0) {
      return {
        kind: 'projected',
        projection: { projected, sourceBytes: backing.sizeBytes },
      };
    }
    return {
      kind: 't3-text',
      demotedBecause: `its ${providerName(backing.provider)} transcript has no messages`,
    };
  } catch (error) {
    return {
      kind: 't3-text',
      demotedBecause: errorMessage(error).replace(/\.$/, ''),
    };
  }
}

async function projectT3Text(
  session: DiscoveredSession,
  context: ChatTabContext,
  demotedBecause: string | undefined,
): Promise<SessionProjection> {
  const sourceBytes = session.sizeBytes;
  if (sourceBytes > MAX_IMPORT_TRANSCRIPT_BYTES) {
    throw new TranscriptTooLargeError(sourceBytes);
  }
  const projected = await projectT3Thread(
    await context.transcripts.t3Thread(session),
    {
      attachmentsDir: context.attachmentsDir,
      t3AttachmentsDir: join(dirname(session.sourcePath), 'attachments'),
    },
  );
  return {
    projected,
    sourceBytes,
    ...(demotedBecause ? { demotedBecause } : {}),
  };
}

type ImportedChatRecord = ExternalProjectSessionImport;

export function chatImportRecord(
  session: DiscoveredSession,
  chatId: string,
  worktreeId: string,
): ImportedChatRecord {
  const sessionId = session.storeId ?? session.id;
  const aliasIds = Array.from(
    new Set([
      ...(session.backing ? [session.backing.id] : []),
      ...(session.aliasIds ?? []),
    ]),
  ).filter((id) => id !== sessionId);
  return {
    sessionId,
    chatId,
    worktreeId,
    ...(session.backing ? { backingProvider: session.backing.provider } : {}),
    ...(aliasIds.length > 0 ? { aliasIds } : {}),
    ...(session.archived !== undefined ? { archived: session.archived } : {}),
  };
}

export interface ChatImportOutcome {
  chatsImported: number;
  chatsReadOnly: number;
  chatsSkipped: number;
  retryableSkips: number;
  notices: string[];
  messages: string[];
  imported: ImportedChatRecord[];
  unresolved?: boolean;
  keptDestination?: boolean;
}

function sortNewestFirst(
  sessions: readonly DiscoveredSession[],
): DiscoveredSession[] {
  return [...sessions].sort((a, b) => {
    const at = a.lastActivityAt ? Date.parse(a.lastActivityAt) : 0;
    const bt = b.lastActivityAt ? Date.parse(b.lastActivityAt) : 0;
    return bt - at;
  });
}

function plannedBytes(session: DiscoveredSession): number {
  const native = session.kind === 't3-thread' ? session.backing : undefined;
  return native && native.sizeBytes <= MAX_IMPORT_TRANSCRIPT_BYTES
    ? native.sizeBytes
    : session.sizeBytes;
}

export interface ChatImportPlan {
  pendingCount: number;
  room: number;
  truncated: number;
  full: number;
  entries: Array<{
    session: DiscoveredSession;
    status:
      | 'admitted'
      | 'too-large'
      | 'over-budget'
      | 'over-room'
      | 'confirmed-empty';
    plannedBytes: number;
  }>;
}

export function planChatImports(
  sessions: readonly DiscoveredSession[],
  alreadyImported: Readonly<Record<string, ExternalProjectImportedSession>>,
  room = Infinity,
  confirmedEmpty: ReadonlySet<DiscoveredSession> = new Set(),
): ChatImportPlan {
  const pending = sortNewestFirst(
    sessions.filter(
      (session) =>
        session.native && !findImportedSession(alreadyImported, session),
    ),
  );
  const availableRoom = Math.max(0, room);
  let admittedBytes = 0;
  let left = availableRoom;
  let truncated = 0;
  let full = 0;
  const entries: ChatImportPlan['entries'] = [];
  let capped = 0;
  for (const session of pending) {
    const bytes = plannedBytes(session);
    if (confirmedEmpty.has(session)) {
      entries.push({ session, status: 'confirmed-empty', plannedBytes: bytes });
      continue;
    }
    const tooLarge = bytes > MAX_IMPORT_TRANSCRIPT_BYTES;
    if (!tooLarge && availableRoom === 0) {
      full += 1;
      continue;
    }
    if (capped === MAX_CHATS_PER_PROJECT) {
      truncated += 1;
      continue;
    }
    capped += 1;
    if (tooLarge)
      entries.push({ session, status: 'too-large', plannedBytes: bytes });
    else if (left === 0)
      entries.push({ session, status: 'over-room', plannedBytes: bytes });
    else if (admittedBytes + bytes > MAX_IMPORT_SCOPE_BYTES)
      entries.push({ session, status: 'over-budget', plannedBytes: bytes });
    else {
      left -= 1;
      admittedBytes += bytes;
      entries.push({ session, status: 'admitted', plannedBytes: bytes });
    }
  }
  return {
    pendingCount: pending.length,
    room: availableRoom,
    truncated,
    full,
    entries,
  };
}

export interface ChatTabContext {
  cwd: string;
  attachmentsDir: string;
  transcripts: StoreTranscripts;
  sourceRevisions?: ReadonlyMap<DiscoveredSession, string | null>;
}

export interface PreparedChatTab {
  tab: PersistedChatTab;
  sourceBytes: number;
}

function recordProjectionFailure(
  session: DiscoveredSession,
  error: unknown,
  outcome: ChatImportOutcome,
): null {
  outcome.chatsSkipped += 1;
  if (!(error instanceof TranscriptTooLargeError)) outcome.retryableSkips += 1;
  outcome.messages.push(
    `Skipped "${session.title ?? session.id}": ${errorMessage(error)}.`,
  );
  return null;
}

export async function prepareChatTabs(
  sessions: readonly DiscoveredSession[],
  destination: ChatTabContext,
  outcome: ChatImportOutcome,
  onSettled: () => void = () => undefined,
  slots = Infinity,
  bytesLeft = Infinity,
): Promise<{
  results: Array<PreparedChatTab | null>;
  unread: number[];
  deferred: number[];
}> {
  const results: Array<PreparedChatTab | null> = sessions.map(() => null);
  const unread: number[] = [];
  const deferred: number[] = [];
  let filled = 0;
  let usedBytes = 0;
  let reserved = 0;
  let reservedBytes = 0;
  const fallbacks: Array<{
    index: number;
    demotedBecause?: string;
    readsText: boolean;
  }> = [];
  const keep = (index: number, result: PreparedChatTab | null): void => {
    results[index] = result;
    if (!result) return;
    filled += 1;
    usedBytes += result.sourceBytes;
  };
  for (const [index, session] of sessions.entries()) {
    if (
      filled + reserved >= slots ||
      usedBytes + reservedBytes + plannedBytes(session) > bytesLeft
    ) {
      unread.push(index);
      continue;
    }
    let attempt: NativeAttempt;
    try {
      attempt = await attemptNative(session, destination);
    } catch (error) {
      recordProjectionFailure(session, error, outcome);
      onSettled();
      continue;
    }
    if (attempt.kind === 't3-text') {
      const bytes = session.sizeBytes;
      const oversized = bytes > MAX_IMPORT_TRANSCRIPT_BYTES;
      if (!oversized && usedBytes + reservedBytes + bytes > bytesLeft) {
        deferred.push(index);
        onSettled();
        continue;
      }
      if (!oversized) {
        reserved += 1;
        reservedBytes += bytes;
      }
      fallbacks.push({
        index,
        demotedBecause: attempt.demotedBecause,
        readsText: !oversized,
      });
      continue;
    }
    keep(
      index,
      await tabFromProjection(
        session,
        attempt.projection,
        destination,
        outcome,
      ),
    );
    onSettled();
  }
  destination.transcripts.approveText(
    fallbacks
      .filter((entry) => entry.readsText)
      .map((entry) => sessions[entry.index]),
  );
  for (const { index, demotedBecause } of fallbacks) {
    const session = sessions[index];
    try {
      keep(
        index,
        await tabFromProjection(
          session,
          await projectT3Text(session, destination, demotedBecause),
          destination,
          outcome,
        ),
      );
    } catch (error) {
      recordProjectionFailure(session, error, outcome);
    }
    onSettled();
  }
  return {
    results,
    unread: unread.sort((left, right) => left - right),
    deferred,
  };
}

async function tabFromProjection(
  session: DiscoveredSession,
  projection: SessionProjection,
  destination: ChatTabContext,
  outcome: ChatImportOutcome,
): Promise<PreparedChatTab | null> {
  const { projected, demotedBecause, sourceBytes } = projection;
  outcome.messages.push(...projected.warnings);
  if (projected.messages.length === 0) {
    rememberConfirmedEmpty(session, destination.sourceRevisions?.get(session));
    recordNoMessages(outcome, session);
    return null;
  }
  let continuation: Partial<PersistedChatTab>;
  if (demotedBecause) {
    outcome.messages.push(
      `"${session.title ?? session.id}" was imported as history only: ${demotedBecause}.`,
    );
    continuation = { readOnly: true };
  } else {
    try {
      continuation = await buildContinuation(session, destination.cwd);
    } catch (error) {
      outcome.messages.push(
        `"${session.title ?? session.id}" was imported as read-only history: ${errorMessage(error)}.`,
      );
      continuation = { readOnly: true };
    }
  }
  const startedAtMs =
    projected.firstTimestamp ??
    (session.startedAt ? Date.parse(session.startedAt) : null);
  const createdAt = isDisplayableEpoch(startedAtMs)
    ? new Date(startedAtMs).toISOString()
    : new Date().toISOString();
  const tabProvider = tabProviderFor(session);
  const tab: PersistedChatTab = {
    id: randomUUID(),
    title:
      session.title ??
      projected.title ??
      fallbackChatTitle(session, startedAtMs),
    messages: projected.messages,
    createdAt,
    ...(tabProvider
      ? { providerType: tabProvider, executionHarness: tabProvider }
      : {}),
    ...continuation,
    ...(continuation.readOnly ? { importedFrom: session.provider } : {}),
  };
  return { tab, sourceBytes };
}

export interface PreparedChatImportsResult {
  prepared: Array<{ session: DiscoveredSession; tab: PersistedChatTab }>;
  unadmitted: number;
}

export async function prepareChatImports(args: {
  plan: ChatImportPlan;
  runner: StoreReadRunner;
  cwd: string;
  attachmentsDir: string;
  outcome: ChatImportOutcome;
  onProgress: (completed: number, total: number) => void;
}): Promise<PreparedChatImportsResult> {
  const { plan, outcome } = args;
  const entries = plan.entries;
  const total = entries.length;
  let completed = 0;
  const settle = (): void => {
    completed += 1;
    args.onProgress(completed, total);
  };
  args.onProgress(completed, total);
  let waiting: number[] = [];
  for (const [index, { session, status, plannedBytes }] of entries.entries()) {
    if (status === 'too-large') {
      skipTooLarge(outcome, session, plannedBytes);
      settle();
    } else if (status === 'confirmed-empty') {
      recordNoMessages(outcome, session);
      settle();
    } else waiting.push(index);
  }
  const kept: Array<{
    index: number;
    session: DiscoveredSession;
    tab: PersistedChatTab;
  }> = [];
  let chargedBytes = 0;
  let deferred = 0;
  let rounds = 0;
  const transcripts = new StoreTranscripts(args.runner, []);
  const sourceRevisions = new Map<DiscoveredSession, string | null>();
  const context: ChatTabContext = {
    cwd: args.cwd,
    attachmentsDir: args.attachmentsDir,
    transcripts,
    sourceRevisions,
  };
  const admit = (count: number): number[] => {
    let reservedBytes = chargedBytes;
    const next: number[] = [];
    const stillWaiting: number[] = [];
    for (const index of waiting) {
      const bytes = entries[index].plannedBytes;
      if (
        next.length < count &&
        reservedBytes + bytes <= MAX_IMPORT_SCOPE_BYTES
      ) {
        next.push(index);
        reservedBytes += bytes;
      } else stillWaiting.push(index);
    }
    waiting = stillWaiting;
    return next;
  };
  let round = admit(plan.room);
  while (round.length > 0) {
    const sessions = round.map((index) => entries[index].session);
    for (const session of sessions)
      sourceRevisions.set(session, await sourceRevisionOf(session));
    transcripts.admit(sessions);
    const {
      results,
      unread,
      deferred: overBudget,
    } = await prepareChatTabs(
      sessions,
      context,
      outcome,
      settle,
      plan.room - kept.length,
      MAX_IMPORT_SCOPE_BYTES - chargedBytes,
    );
    deferred += overBudget.length;
    if (unread.length > 0) {
      transcripts.release(unread.map((position) => sessions[position]));
      waiting = [...unread.map((position) => round[position]), ...waiting].sort(
        (left, right) => left - right,
      );
    }
    for (const [position, result] of results.entries()) {
      if (!result) continue;
      if (kept.length >= plan.room) {
        deferred += 1;
        continue;
      }
      if (chargedBytes + result.sourceBytes > MAX_IMPORT_SCOPE_BYTES) {
        deferred += 1;
        continue;
      }
      chargedBytes += result.sourceBytes;
      kept.push({
        index: round[position],
        session: sessions[position],
        tab: result.tab,
      });
    }
    rounds += 1;
    if (rounds >= MAX_IMPORT_BUDGET_ROUNDS || kept.length >= plan.room) break;
    round = admit((plan.room - kept.length) * 2 ** rounds);
  }
  if (waiting.length > 0) {
    completed += waiting.length;
    args.onProgress(completed, total);
  }
  return {
    prepared: kept
      .sort((left, right) => left.index - right.index)
      .map(({ session, tab }) => ({ session, tab })),
    unadmitted: deferred + waiting.length,
  };
}

function skipTooLarge(
  outcome: ChatImportOutcome,
  session: DiscoveredSession,
  bytes: number,
): void {
  outcome.chatsSkipped += 1;
  outcome.messages.push(
    `Skipped "${session.title ?? session.id}": ${new TranscriptTooLargeError(bytes).message}.`,
  );
}

async function rollbackChatDestination(
  workspace: DestinationWorkspace,
  worktreeId: string,
): Promise<boolean> {
  if (workspace.type !== 'cowork') return true;
  const scope = { projectId: workspace.id, worktreeId };
  const remove = async (): Promise<boolean> =>
    !(await rollbackExternalChatDestination(
      externalProjectChatDestinationPort,
      workspace,
      worktreeId,
    ));
  let removed = false;
  try {
    const { getChatScopeDeletion } =
      await import('../canopy-runtime/daemon-chat-scope-queue-deletion');
    const { assertChatScopeFenceHeld } =
      await import('../canopy-runtime/chat-scope-fence-hold');
    const deletion = getChatScopeDeletion();
    if (deletion.routesToDaemon?.(scope) !== true) return true;
    return await deletion.runWithScopeDeletion(
      scope,
      async () => {
        if (!(await committedChatScopeIsEmpty(scope))) return true;
        await assertChatScopeFenceHeld();
        const kept = await remove();
        removed = !kept;
        return kept;
      },
      { shouldCommit: () => removed, keepAlive: true },
    );
  } catch {
    return !removed;
  }
}

async function readCommittedHeldChatIds(scope: {
  readonly projectId: string;
  readonly worktreeId: string;
}): Promise<Set<string> | null> {
  const paths = {
    tabs: resolveChatTabsFilePath(scope.projectId, scope.worktreeId),
    archives: resolveChatArchivesFilePath(scope.projectId, scope.worktreeId),
    journal: resolveChatJournalFilePath(scope.projectId, scope.worktreeId),
  };
  const indexes = await readCommittedChatIndexes(paths);
  if (indexes)
    return new Set([
      ...indexes.live.tabs.map((tab) => tab.id),
      ...indexes.archive.archived.map((entry) => entry.tab.id),
    ]);
  for (const path of [paths.tabs, paths.archives, paths.journal])
    if (await pathExists(path)) return null;
  return new Set();
}

async function committedChatScopeIsEmpty(scope: {
  readonly projectId: string;
  readonly worktreeId: string;
}): Promise<boolean> {
  return (await readCommittedHeldChatIds(scope))?.size === 0;
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (isRecord(error) && error.code === 'ENOENT') return false;
    throw error;
  }
}

const isLedgerFull = (error: unknown): boolean =>
  isCanopyAnswer(error) &&
  toCanopyClientError(error).payload.code ===
    CORE_WORKSPACE_EXTERNAL_PROJECT_LEDGER_FULL_CODE;

async function destinationAcknowledged(
  candidateId: string,
  worktreeId: string,
  changed: boolean,
): Promise<boolean> {
  if (changed) return true;
  const ledger = await readExternalProjectImportLedger();
  return ledger.imports[candidateId]?.chatWorktreeId === worktreeId;
}

async function importChats(args: {
  candidate: ExternalProjectCandidate;
  workspace: DestinationWorkspace;
  sessions: DiscoveredSession[];
  runner: StoreReadRunner;
  onProgress: (completed: number, total: number) => void;
  ledgerFull?: boolean;
  refused: boolean;
}): Promise<ChatImportOutcome> {
  const { candidate, workspace } = args;
  const outcome: ChatImportOutcome = {
    chatsImported: 0,
    chatsReadOnly: 0,
    chatsSkipped: 0,
    retryableSkips: 0,
    notices: [],
    messages: [],
    imported: [],
  };
  const ledger = await readExternalProjectImportLedger();
  const ledgerEntry = ledger.imports[candidate.id];
  const plan = planChatImports(
    args.sessions,
    ledgerEntry?.sessions ?? {},
    CORE_WORKSPACE_EXTERNAL_PROJECT_LEDGER_MAX_SESSIONS -
      Object.keys(ledgerEntry?.sessions ?? {}).length,
    await confirmedEmptySessionsOf(args.sessions),
  );
  if (plan.pendingCount === 0) return outcome;
  if (workspace.type === 'multi-repo') {
    outcome.chatsSkipped = plan.pendingCount;
    outcome.notices.push(
      'Chats cannot be imported into a multi-repo project yet.',
    );
    return outcome;
  }
  if (
    !args.refused &&
    ledgerEntry &&
    ledgerEntry.workspaceId !== workspace.id
  ) {
    outcome.chatsSkipped = plan.pendingCount;
    outcome.notices.push(
      "Couldn't import chats because this folder's import record belongs to another project.",
    );
    return outcome;
  }
  const { truncated, full } = plan;
  const recordFull = (count: number): void => {
    if (count <= 0) return;
    outcome.chatsSkipped += count;
    outcome.notices.push(
      `${count} ${count === 1 ? 'chat was' : 'chats were'} not imported: this project's import record is full.`,
    );
  };
  const recordOverBudget = (count: number): void => {
    if (count <= 0) return;
    outcome.chatsSkipped += count;
    outcome.retryableSkips += count;
    outcome.notices.push(
      `${count} ${count === 1 ? 'chat was' : 'chats were'} left out to keep this import under ${Math.round(MAX_IMPORT_SCOPE_BYTES / (1024 * 1024))} MB. Import again to add ${count === 1 ? 'it' : 'them'}.`,
    );
  };
  const recordTruncated = (count: number): void => {
    if (count <= 0) return;
    outcome.chatsSkipped += count;
    outcome.retryableSkips += count;
    outcome.notices.push(
      `This import takes the ${MAX_CHATS_PER_PROJECT} most recent chats at most. Import again to add the other ${count}.`,
    );
  };

  const importable: ChatImportPlan = {
    ...plan,
    entries: plan.entries.filter((entry) => {
      if (entry.status === 'confirmed-empty') {
        recordNoMessages(outcome, entry.session);
        return false;
      }
      if (entry.status !== 'too-large') return true;
      skipTooLarge(outcome, entry.session, entry.plannedBytes);
      return false;
    }),
  };
  const noteKept = (): void => {
    outcome.notices.unshift(
      workspace.type === 'cowork'
        ? KEPT_DESTINATION_MESSAGE
        : KEPT_WORKTREE_MESSAGE,
    );
  };
  const unrecorded = (
    detail: string,
    kept = false,
    pending = importable.entries.length,
    includePlanTail = true,
  ): ChatImportOutcome => {
    if (includePlanTail) {
      recordFull(full);
      recordTruncated(truncated);
    }
    outcome.chatsSkipped += pending;
    outcome.retryableSkips += pending;
    outcome.notices.push(
      `Chats were not imported because the import record could not be saved${detail}. Try again.`,
    );
    if (kept) noteKept();
    return outcome;
  };
  const refuseFull = (
    kept: boolean,
    pending = importable.entries.length,
  ): ChatImportOutcome => {
    recordFull(full + pending + truncated);
    if (kept) noteKept();
    return outcome;
  };
  if (importable.entries.length === 0) {
    if (args.ledgerFull && truncated > 0) return refuseFull(false, 0);
    recordFull(full);
    recordTruncated(truncated);
    return outcome;
  }
  if (args.refused || !ledgerEntry)
    return args.ledgerFull ? refuseFull(false) : unrecorded('');

  const priorWorktreeId = await reusableExternalChatDestination(
    externalProjectChatDestinationPort,
    workspace,
    ledgerEntry,
  );
  const reused = priorWorktreeId !== null;
  const worktreeId =
    priorWorktreeId ??
    (await createExternalChatDestination(
      externalProjectChatDestinationPort,
      workspace,
    ));
  const destination = {
    worktreeId,
    cwd: resolveWorktreeCwd(workspace.id, worktreeId),
  };
  if (!reused) {
    let refusal: string;
    let refusedFull = false;
    let mayHaveRecorded = false;
    try {
      const { changed } = await recordExternalProjectChatDestination({
        candidateId: candidate.id,
        worktreeId: destination.worktreeId,
      });
      refusal = (await destinationAcknowledged(
        candidate.id,
        destination.worktreeId,
        changed,
      ))
        ? ''
        : ': another chat destination is recorded for this project';
    } catch (error) {
      refusedFull = isLedgerFull(error);
      mayHaveRecorded = isExternalProjectLedgerOutcomeUnknown(error);
      refusal = `: ${errorMessage(error).replace(/\.$/, '')}`;
    }
    if (refusal) {
      const kept = await rollbackChatDestination(workspace, worktreeId);
      if (kept && mayHaveRecorded) outcome.keptDestination = true;
      return refusedFull ? refuseFull(kept) : unrecorded(refusal, kept);
    }
  }
  const rollback = async (): Promise<boolean> => {
    const kept =
      !reused && (await rollbackChatDestination(workspace, worktreeId));
    if (kept) outcome.keptDestination = true;
    return kept;
  };
  const initialReceipts = importable.entries
    .filter((entry) => entry.status === 'admitted')
    .map(({ session }) =>
      chatImportRecord(
        session,
        importedChatTabId(workspace.id, destination.worktreeId, session),
        destination.worktreeId,
      ),
    );
  const initialCheckedIds = new Set(
    initialReceipts.map((receipt) => receipt.sessionId),
  );
  try {
    await recordExternalProjectSessionImports({
      candidateId: candidate.id,
      sessions: initialReceipts,
      dryRun: true,
    });
  } catch (error) {
    const kept = await rollback();
    if (!isLedgerFull(error))
      return unrecorded(`: ${errorMessage(error).replace(/\.$/, '')}`, kept);
    return refuseFull(kept);
  }
  const attachmentsDir = getWorktreeAttachmentsDir(
    workspace.id,
    destination.worktreeId,
  );
  const { prepared: rawPrepared, unadmitted } = await prepareChatImports({
    plan: importable,
    runner: args.runner,
    cwd: destination.cwd,
    attachmentsDir,
    outcome,
    onProgress: args.onProgress,
  });
  const prepared = rawPrepared.map(({ session, tab }) => ({
    session,
    tab: {
      ...tab,
      id: importedChatTabId(workspace.id, destination.worktreeId, session),
    },
  }));
  const remainingRoom = Math.max(0, plan.room - prepared.length);
  const retryableDeferred = Math.min(unadmitted, remainingRoom);
  const fullFromUnadmitted = unadmitted - retryableDeferred;
  const retryableTruncated = Math.min(
    truncated,
    Math.max(0, remainingRoom - retryableDeferred),
  );
  const fullFromTruncated = truncated - retryableTruncated;
  const totalFull = full + fullFromUnadmitted + fullFromTruncated;
  if (prepared.length === 0) {
    recordFull(totalFull);
    recordOverBudget(retryableDeferred);
    recordTruncated(retryableTruncated);
    if (await rollback()) noteKept();
    return outcome;
  }

  const preparedReceipts = prepared.map(({ session, tab }) =>
    chatImportRecord(session, tab.id, destination.worktreeId),
  );
  if (
    preparedReceipts.some(
      (receipt) => !initialCheckedIds.has(receipt.sessionId),
    )
  ) {
    try {
      await recordExternalProjectSessionImports({
        candidateId: candidate.id,
        sessions: preparedReceipts,
        dryRun: true,
      });
    } catch (error) {
      const kept = await rollback();
      if (isLedgerFull(error)) {
        return refuseFull(kept, prepared.length + unadmitted);
      }
      recordFull(totalFull);
      recordOverBudget(retryableDeferred);
      recordTruncated(retryableTruncated);
      return unrecorded(
        `: ${errorMessage(error).replace(/\.$/, '')}`,
        kept,
        prepared.length,
        false,
      );
    }
  }
  recordFull(totalFull);
  recordOverBudget(retryableDeferred);
  recordTruncated(retryableTruncated);

  const save = await saveImportedChatTabs({
    projectId: workspace.id,
    worktreeId: destination.worktreeId,
    tabs: prepared.map(({ tab }) => tab),
    aliasIdsByTabId: new Map(
      prepared.map(({ session, tab }) => [
        tab.id,
        legacyImportedChatTabIds(workspace.id, destination.worktreeId, session),
      ]),
    ),
    ...(reused ? {} : { activeTabId: prepared[0].tab.id }),
  });
  const savedIds = new Set(save.saved.map((tab) => tab.id));
  if (save.oversized.length > 0) {
    const count = save.oversized.length;
    outcome.chatsSkipped += count;
    outcome.notices.push(
      `${count} ${count === 1 ? 'chat was' : 'chats were'} too large to save.`,
    );
  }
  const unsaved = prepared.length - save.saved.length - save.oversized.length;
  outcome.chatsSkipped += unsaved;
  outcome.retryableSkips += unsaved;
  if (save.failure)
    outcome.notices.push(
      `Chats could not be saved: ${errorMessage(save.failure.error)}.`,
    );
  if (save.failure?.uncertain) outcome.unresolved = true;
  if (save.saved.length === 0) {
    if (!save.failure?.uncertain && (await rollback())) noteKept();
    return outcome;
  }
  for (const { session, tab } of prepared) {
    if (!savedIds.has(tab.id)) continue;
    if (tab.readOnly) outcome.chatsReadOnly += 1;
    else outcome.chatsImported += 1;
    outcome.imported.push(
      chatImportRecord(
        session,
        save.heldAs.get(tab.id) ?? tab.id,
        destination.worktreeId,
      ),
    );
    if (reused && !save.alreadyHeldIds.has(tab.id)) {
      const event: ChatSessionImportedEvent = {
        projectId: workspace.id,
        worktreeId: destination.worktreeId,
        chatId: tab.id,
        tab,
        activateTab: false,
      };
      sendToAllWindows(IPC_CHANNELS.chatSessionImported, event);
    }
  }

  const { flushChatScopeIfAdmitted } =
    await import('../lib/admitted-chat-state-guards');
  await flushChatScopeIfAdmitted(workspace.id, destination.worktreeId);

  return outcome;
}

export function importedChatTabId(
  projectId: string,
  worktreeId: string,
  session: Pick<DiscoveredSession, 'provider' | 'id' | 'storeId'>,
): string {
  return tabIdFor(
    projectId,
    worktreeId,
    session.provider,
    session.storeId ?? session.id,
  );
}

export function legacyImportedChatTabIds(
  projectId: string,
  worktreeId: string,
  session: Pick<
    DiscoveredSession,
    'provider' | 'id' | 'storeId' | 'backing' | 'aliasIds'
  >,
): string[] {
  const key = session.storeId ?? session.id;
  const ids = new Set([
    session.id,
    ...(session.backing ? [session.backing.id] : []),
    ...(session.aliasIds ?? []),
  ]);
  ids.delete(key);
  return [...ids].map((id) =>
    tabIdFor(projectId, worktreeId, session.provider, id),
  );
}

function tabIdFor(
  projectId: string,
  worktreeId: string,
  provider: DiscoveredSession['provider'],
  sessionId: string,
): string {
  const hex = createHash('sha256')
    .update(
      JSON.stringify([
        'external-import-tab',
        projectId,
        worktreeId,
        provider,
        sessionId,
      ]),
    )
    .digest('hex');
  const variant = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function importTabsBatchKey(
  projectId: string,
  worktreeId: string,
  runNonce: string,
  tabs: readonly PersistedChatTab[],
  aliasIdsByTabId?: Readonly<Record<string, readonly string[]>>,
): string {
  const hash = createHash('sha256').update(
    JSON.stringify(['external-import-batch', projectId, worktreeId, runNonce]),
  );
  for (const tab of tabs) hash.update('\n').update(JSON.stringify(tab));
  if (aliasIdsByTabId)
    hash.update('\n').update(JSON.stringify(aliasIdsByTabId));
  return hash.digest('hex');
}

function batchAliasIds(
  tabs: readonly PersistedChatTab[],
  aliasIdsByTabId: ReadonlyMap<string, readonly string[]>,
): Record<string, readonly string[]> | undefined {
  const entries: Array<[string, readonly string[]]> = [];
  for (const tab of tabs) {
    const aliases = aliasIdsByTabId.get(tab.id);
    if (aliases && aliases.length > 0) entries.push([tab.id, aliases]);
  }
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function heldChatIds(
  error: unknown,
  aliasIdsByTabId: ReadonlyMap<string, readonly string[]>,
): { ids: Set<string>; heldAs: Map<string, string>; unmatched: Set<string> } {
  const ids = new Set<string>();
  const heldAs = new Map<string, string>();
  const unmatched = new Set<string>();
  if (
    !(error instanceof CanopyOperationError) ||
    error.payload.kind !== 'already_exists'
  )
    return { ids, heldAs, unmatched };
  const details: unknown = error.payload.details;
  if (typeof details !== 'object' || details === null)
    return { ids, heldAs, unmatched };
  const chatIds: unknown = Reflect.get(details, 'chatIds');
  if (Array.isArray(chatIds)) {
    for (const id of chatIds) if (typeof id === 'string') ids.add(id);
  }
  const rawHeldAs: unknown = Reflect.get(details, 'heldAs');
  if (typeof rawHeldAs === 'object' && rawHeldAs !== null) {
    for (const [tabId, heldId] of Object.entries(rawHeldAs)) {
      if (
        typeof heldId === 'string' &&
        aliasIdsByTabId.get(tabId)?.includes(heldId)
      )
        heldAs.set(tabId, heldId);
      else unmatched.add(tabId);
    }
  }
  return { ids, heldAs, unmatched };
}

export interface ImportedChatTabsSave {
  readonly saved: PersistedChatTab[];
  readonly alreadyHeldIds: ReadonlySet<string>;
  readonly heldAs: ReadonlyMap<string, string>;
  readonly oversized: PersistedChatTab[];
  readonly failure?: { readonly error: unknown; readonly uncertain: boolean };
}

export async function saveImportedChatTabs(args: {
  projectId: string;
  worktreeId: string;
  tabs: PersistedChatTab[];
  aliasIdsByTabId: ReadonlyMap<string, readonly string[]>;
  activeTabId?: string;
}): Promise<ImportedChatTabsSave> {
  const heldAs = new Map<string, string>();
  const { createChatScopeImportTabsRoute } =
    await import('../canopy-runtime/daemon-chat-scope-import-tabs-route');
  const route = createChatScopeImportTabsRoute();
  const saved: PersistedChatTab[] = [];
  const alreadyHeldIds = new Set<string>();
  const scope = { projectId: args.projectId, worktreeId: args.worktreeId };
  let pendingTabs = args.tabs;
  if (args.aliasIdsByTabId.size > 0) {
    let held: Set<string> | null;
    try {
      held = await readCommittedHeldChatIds(scope);
    } catch (error) {
      return {
        saved,
        alreadyHeldIds,
        heldAs,
        oversized: [],
        failure: { error, uncertain: false },
      };
    }
    if (held === null)
      return {
        saved,
        alreadyHeldIds,
        heldAs,
        oversized: [],
        failure: {
          error: new Error('The destination still holds unmigrated chats'),
          uncertain: false,
        },
      };
    const heldIds = held;
    pendingTabs = args.tabs.filter((tab) => {
      if (heldIds.has(tab.id)) return true;
      const alias = args.aliasIdsByTabId
        .get(tab.id)
        ?.find((id) => heldIds.has(id));
      if (alias === undefined) return true;
      saved.push(tab);
      alreadyHeldIds.add(tab.id);
      heldAs.set(tab.id, alias);
      return false;
    });
  }
  const { batches, oversized } = importTabBatches(pendingTabs);
  const runNonce = randomUUID();
  const send = (
    tabs: PersistedChatTab[],
  ): Promise<ChatScopeImportTabsResult> => {
    const aliasIdsByTabId = batchAliasIds(tabs, args.aliasIdsByTabId);
    return route.importTabs(scope, tabs, {
      ...(aliasIdsByTabId ? { aliasIdsByTabId } : {}),
      idempotencyKey: importTabsBatchKey(
        args.projectId,
        args.worktreeId,
        runNonce,
        tabs,
        aliasIdsByTabId,
      ),
    });
  };
  for (const batch of batches) {
    let pending = batch;
    try {
      let result: ChatScopeImportTabsResult;
      try {
        result = await send(pending);
      } catch (error) {
        const {
          ids: held,
          heldAs: batchHeldAs,
          unmatched,
        } = heldChatIds(error, args.aliasIdsByTabId);
        const landed = pending.filter((tab) => held.has(tab.id));
        if (landed.length === 0) throw error;
        if (landed.some((tab) => unmatched.has(tab.id)))
          throw new Error(
            'The background service named a held chat this import did not send.',
          );
        saved.push(...landed);
        for (const tab of landed) {
          alreadyHeldIds.add(tab.id);
          const alias = batchHeldAs.get(tab.id);
          if (alias !== undefined) heldAs.set(tab.id, alias);
        }
        pending = pending.filter((tab) => !held.has(tab.id));
        if (pending.length === 0) continue;
        result = await send(pending);
      }
      if (result.outcome !== 'applied')
        return {
          saved,
          alreadyHeldIds,
          heldAs,
          oversized,
          failure: {
            error: new Error('A protected chat refused the import'),
            uncertain: false,
          },
        };
      const landed = new Set(result.importedChatIds);
      saved.push(...pending.filter((tab) => landed.has(tab.id)));
    } catch (error) {
      return {
        saved,
        alreadyHeldIds,
        heldAs,
        oversized,
        failure: {
          error,
          uncertain: error instanceof CanopyOutcomeUnknownError,
        },
      };
    }
  }
  return { saved, alreadyHeldIds, heldAs, oversized };
}

export function importTabBatches(tabs: readonly PersistedChatTab[]): {
  batches: PersistedChatTab[][];
  oversized: PersistedChatTab[];
} {
  const batches: PersistedChatTab[][] = [];
  const oversized: PersistedChatTab[] = [];
  let batch: PersistedChatTab[] = [];
  let bytes = 2;
  for (const tab of tabs) {
    const tabBytes = coreChatScopeImportTabsBytes(tab);
    if (
      tabBytes + 2 > CORE_CHAT_SCOPE_IMPORT_TABS_MAX_BYTES ||
      tab.messages.length > CORE_CHAT_SCOPE_IMPORT_TABS_MAX_MESSAGES
    ) {
      oversized.push(tab);
      continue;
    }
    if (
      batch.length > 0 &&
      (batch.length === CORE_CHAT_SCOPE_IMPORT_TABS_MAX_TABS ||
        bytes + 1 + tabBytes > CORE_CHAT_SCOPE_IMPORT_TABS_MAX_BYTES)
    ) {
      batches.push(batch);
      batch = [];
      bytes = 2;
    }
    bytes += (batch.length > 0 ? 1 : 0) + tabBytes;
    batch.push(tab);
  }
  if (batch.length > 0) batches.push(batch);
  return { batches, oversized };
}

function formatResultMessage(messages: string[]): string | undefined {
  if (messages.length === 0) return undefined;
  if (messages.length <= MAX_RESULT_MESSAGES) return messages.join(' ');
  const hidden = messages.length - MAX_RESULT_MESSAGES;
  return `${messages.slice(0, MAX_RESULT_MESSAGES).join(' ')} And ${hidden} more.`;
}

async function importOne(args: {
  candidate: ExternalProjectCandidate;
  importChatsRequested: boolean;
  sessions: DiscoveredSession[];
  runner: StoreReadRunner;
  onChatProgress: (completed: number, total: number) => void;
}): Promise<ExternalProjectImportItemResult> {
  const { candidate } = args;
  const base = {
    candidateId: candidate.id,
    displayName: candidate.displayName,
    rootPath: candidate.rootPath,
    chatsImported: 0,
    chatsReadOnly: 0,
    chatsSkipped: 0,
  };
  const selected = await runExternalProjectImportStep({
    kind: 'select',
    candidateId: candidate.id,
    source: candidate.kind,
    status: candidate.status,
    directory:
      candidate.status !== 'unavailable' &&
      (await isDirectory(candidate.rootPath)),
    ...(candidate.trackedWorkspaceId && {
      trackedWorkspaceId: candidate.trackedWorkspaceId,
    }),
  });
  if (selected.kind === 'unavailable') {
    const reason = candidate.statusReason ?? 'This folder is not available.';
    const refusesChats =
      args.importChatsRequested && candidate.status === 'already-tracked';
    return {
      ...base,
      status: 'skipped',
      ...(refusesChats && { chatsSkipped: candidate.sessionCount }),
      message: refusesChats
        ? `${reason}. Its chats can't be imported yet.`
        : reason,
      retryable: false,
    };
  }
  if (selected.kind === 'missing') {
    return {
      ...base,
      status: 'failed',
      message: 'Folder not found. Restore it, then try again.',
      retryable: true,
    };
  }
  if (selected.kind !== 'register')
    throw new Error('Invalid import selection.');
  const workspace = await registerExternalProject(
    externalProjectRegistrationPorts,
    candidate,
    selected,
  );
  const { alreadyPresent } = selected;
  const registered = {
    ...base,
    workspaceId: workspace.id,
    workspaceType: workspace.type,
  };
  const ledgerNotes: string[] = [];
  let provisional = false;
  let ledgerFull = false;
  try {
    const next = await runExternalProjectImportStep({
      kind: 'recordImport',
      candidateId: candidate.id,
      workspaceId: workspace.id,
      ...(workspace.missingWorkspaceId && {
        missingWorkspaceId: workspace.missingWorkspaceId,
      }),
      workspaceType: workspace.type,
      providers: candidate.providers,
      alreadyPresent,
      importChats: args.importChatsRequested,
    });
    if (next.kind === 'done') {
      return {
        ...registered,
        status: next.status,
        retryable: next.retryable,
        ...(next.status === 'skipped' && {
          message: candidate.statusReason ?? 'Already in your projects.',
        }),
      };
    }
    if (next.kind !== 'chats' || !args.importChatsRequested)
      throw new Error('Invalid import continuation.');
    provisional = next.provisional;
  } catch (error) {
    ledgerFull = isLedgerFull(error);
    ledgerNotes.push(
      `The import record could not be saved, so a later scan may offer this project again: ${errorMessage(error)}.`,
    );
    if (!args.importChatsRequested)
      return {
        ...registered,
        status: alreadyPresent ? 'skipped' : 'imported',
        retryable: false,
        message: formatResultMessage(ledgerNotes),
      };
  }

  type Done = Extract<CoreExternalProjectImportResult, { kind: 'done' }>;
  const finish = async (outcome?: ChatImportOutcome): Promise<Done> => {
    const result = await runExternalProjectImportStep({
      kind: 'finish',
      candidateId: candidate.id,
      workspaceId: workspace.id,
      alreadyPresent,
      provisional,
      failed: !outcome,
      keptDestination: outcome?.keptDestination === true,
      unresolved: outcome?.unresolved === true,
      retryableSkips: (outcome?.retryableSkips ?? 0) > 0,
    });
    if (result.kind !== 'done') throw new Error('Invalid import result.');
    return result;
  };
  let chats: ChatImportOutcome;
  let done: Done;
  try {
    ({ chats, done } = await withExternalProjectLedgerCommit(async () => {
      const outcome = await importChats({
        candidate,
        workspace,
        sessions: args.sessions,
        runner: args.runner,
        onProgress: args.onChatProgress,
        ledgerFull,
        refused: ledgerNotes.length > 0,
      }).catch(async (error: unknown) => {
        await finish().catch(() => undefined);
        throw error;
      });
      if (outcome.imported.length === 0)
        return { chats: outcome, done: await finish(outcome) };
      try {
        return {
          chats: outcome,
          done: await recordChatReceipts(candidate.id, workspace.id, outcome),
        };
      } catch (error) {
        ledgerNotes.push(
          `The chat import record could not be saved, so a later run may import these chats again: ${errorMessage(error)}.`,
        );
        return {
          chats: outcome,
          done: {
            kind: 'done',
            status: 'imported',
            retryable: outcome.retryableSkips > 0 || !isLedgerFull(error),
          } satisfies Done,
        };
      }
    }));
  } catch (error) {
    return {
      ...registered,
      status: alreadyPresent ? 'failed' : 'imported',
      message: `Project added, but its chats could not be imported: ${errorMessage(error)}`,
      retryable: true,
    };
  }
  const message = formatResultMessage(
    chats.notices.length === 0 &&
      chats.messages.length === 0 &&
      done.status === 'skipped'
      ? [candidate.statusReason ?? 'Already in your projects.', ...ledgerNotes]
      : [...chats.notices, ...ledgerNotes, ...chats.messages],
  );
  return {
    ...registered,
    status: done.status,
    chatsImported: chats.chatsImported,
    chatsReadOnly: chats.chatsReadOnly,
    chatsSkipped: chats.chatsSkipped,
    ...(message ? { message } : {}),
    retryable: done.retryable,
  };
}

const RECEIPT_ATTEMPTS = 4;
const RECEIPT_RETRY_DELAY_MS = 250;

const refusedBeforeRunning = (error: unknown): boolean =>
  (isCanopyAnswer(error) || isElectronDaemonPreForwardRefusal(error)) &&
  toCanopyClientError(error).payload.retry.kind === 'same_request';

async function recordChatReceipts(
  candidateId: string,
  workspaceId: string,
  outcome: ChatImportOutcome,
): Promise<Extract<CoreExternalProjectImportResult, { kind: 'done' }>> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const result = await runExternalProjectImportStep({
        kind: 'recordSessionImports',
        candidateId,
        workspaceId,
        sessions: outcome.imported,
        retryableSkips: outcome.retryableSkips > 0,
      });
      if (result.kind !== 'done') throw new Error('Invalid import receipt.');
      return result;
    } catch (error) {
      if (attempt >= RECEIPT_ATTEMPTS || !refusedBeforeRunning(error))
        throw error;
      await delay(RECEIPT_RETRY_DELAY_MS * attempt);
    }
  }
}

const candidateRuns = new Map<
  string,
  Promise<ExternalProjectImportItemResult>
>();

export async function importExternalProjects(
  request: ExternalProjectImportRequest,
): Promise<ExternalProjectImportResponse> {
  const scan = getCachedExternalProjectScan(request.scanId);
  if (!scan) {
    throw new Error('This scan is no longer available. Scan again to import.');
  }
  const emit: ProgressEmitter = (event) => {
    const payload: ExternalProjectImportProgressEvent = {
      scanId: scan.scanId,
      ...event,
    };
    try {
      sendToAllWindows(IPC_CHANNELS.externalProjectsImportProgress, payload);
    } catch {}
  };

  return withStoreRunner(undefined, (runner) =>
    importSelections(request, scan, emit, runner),
  );
}

async function importSelections(
  request: ExternalProjectImportRequest,
  scan: CachedScan,
  emit: ProgressEmitter,
  runner: StoreReadRunner,
): Promise<ExternalProjectImportResponse> {
  const results: ExternalProjectImportItemResult[] = [];
  const total = request.selections.length;
  for (let index = 0; index < request.selections.length; index += 1) {
    const selection = request.selections[index];
    const candidate = scan.candidates.find(
      (item) => item.id === selection.candidateId,
    );
    if (!candidate) {
      results.push({
        candidateId: selection.candidateId,
        displayName: selection.candidateId,
        rootPath: '',
        status: 'failed',
        chatsImported: 0,
        chatsReadOnly: 0,
        chatsSkipped: 0,
        message: 'This project is not part of the current scan. Scan again.',
        retryable: false,
      });
      continue;
    }
    emit({
      candidateId: candidate.id,
      displayName: candidate.displayName,
      phase: 'project',
      completedItems: index,
      totalItems: total,
    });
    let result: ExternalProjectImportItemResult;
    const previous = candidateRuns.get(candidate.id) ?? Promise.resolve();
    const run = previous
      .catch(() => undefined)
      .then(() =>
        importOne({
          candidate,
          importChatsRequested: selection.importChats,
          sessions: scan.sessionsByCandidate.get(candidate.id) ?? [],
          runner,
          onChatProgress: (completed, chatsTotal) =>
            emit({
              candidateId: candidate.id,
              displayName: candidate.displayName,
              phase: 'chats',
              completedItems: index,
              totalItems: total,
              chatsCompleted: completed,
              chatsTotal,
            }),
        }),
      );
    candidateRuns.set(candidate.id, run);
    try {
      result = await run;
    } catch (error) {
      result = {
        candidateId: candidate.id,
        displayName: candidate.displayName,
        rootPath: candidate.rootPath,
        status: 'failed',
        chatsImported: 0,
        chatsReadOnly: 0,
        chatsSkipped: 0,
        message: errorMessage(error),
        retryable: true,
      };
    } finally {
      if (candidateRuns.get(candidate.id) === run) {
        candidateRuns.delete(candidate.id);
      }
    }
    results.push(result);
    emit({
      candidateId: candidate.id,
      displayName: candidate.displayName,
      phase: 'done',
      completedItems: index + 1,
      totalItems: total,
      result,
    });
  }
  return { results };
}
