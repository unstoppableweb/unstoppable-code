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
import { insertMissingPersistedChatTabs } from '../lib/chat-tab-dispatch-utils';
import { isChatStateConstructionAdmitted } from '../services/chat-state-construction-gate';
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

/**
 * Import transaction for the bulk project import (CAN-2439) from Claude,
 * Codex, T3 Code, and OpenCode.
 *
 * Items are processed one at a time and each reports its own result, so an
 * unreadable folder or an oversized transcript never stops the batch. Per
 * item the steps are:
 *
 * 1. revalidate the root (still a directory, still not tracked);
 * 2. register the Canopy project: a git root becomes a single-repo project
 *    without writing `canopy.json`, an ordinary folder becomes an external
 *    Cowork project (the folder itself is the working directory, so files and
 *    artifacts are available to agents immediately);
 * 3. record the project in the ledger (for a new registration, or once chats
 *    actually land in an existing project), which is what makes repeat runs
 *    skip it instead of duplicating it;
 * 4. optionally project each new native session into a persisted chat tab.
 *    Cowork projects receive one Work Entry per import run; single-repo
 *    projects receive one worktree. Chats that can be continued carry the
 *    provider continuation artifact (Claude fork-on-next-send, Codex
 *    reconstruction seed); the rest are stored read-only. Every chat keeps
 *    the title its source gave it; the Work Entry is named from those chats
 *    rather than a repeated "Imported from …" label (CAN-3076).
 *
 * Provider stores are never modified. The only provider-side write is the
 * same one session transfer performs: copying a Claude transcript into the
 * destination worktree's project directory so the fork can resume there.
 */

const MAX_CHATS_PER_PROJECT = 200;
/**
 * Source bytes admitted into one chat scope per run. The per-transcript cap
 * and the chat cap bound each factor; this bounds their product, which is
 * what one `chats/{worktreeId}.json` and its first hydration must carry.
 * This is not a heap budget: the parsed records, the projected messages,
 * and the prepared tabs are held together, so peak main-process memory at
 * the ceiling is a small multiple of this figure.
 */
const MAX_IMPORT_SCOPE_BYTES = 128 * 1024 * 1024;
/**
 * Budget rounds one run makes (see {@link prepareChatImports}). Every round
 * copies each SQLite store its chats read from, so the refills that bytes
 * given back pay for are bounded rather than one per waiting chat.
 */
const MAX_IMPORT_BUDGET_ROUNDS = 4;
/**
 * Sessions whose transcript projected no messages, by session and the source
 * revision read before that projection (see {@link sourceRevisionOf}). A
 * Retry skips them without reading again, and the planner leaves them out of
 * its per-run chat cap, so a run of empty newest transcripts cannot spend
 * every budget round of every attempt before an older importable chat. The
 * revision is the source files' current size and modification time, not the
 * scan's snapshot (a Retry resubmits the same scan), so a transcript that
 * changed since is read again. Bounded; the oldest confirmations go first.
 */
const MAX_CONFIRMED_EMPTY_SESSIONS = 4096;
const confirmedEmptySessions = new Map<string, string>();

function confirmedEmptyKey(session: DiscoveredSession): string {
  return JSON.stringify([
    session.provider,
    session.storeId ?? session.id,
    session.sourcePath,
  ]);
}

/** Size and modification time of a file, or null when it cannot be read. */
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

/**
 * The current revision of what a session's projection reads: its source and
 * its backing record, each with a SQLite write-ahead log beside it if any
 * (a committed row may sit there before the store file changes). Null when a
 * source cannot be read, so nothing is remembered or skipped for it.
 */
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

/**
 * The sessions read empty before whose sources are unchanged now. Only
 * sessions with a remembered confirmation are checked.
 */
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
/** Per-project result messages kept verbatim; the rest fold into a count. */
const MAX_RESULT_MESSAGES = 5;
/** A destination this run created holds a chat saved meanwhile, so it stays. */
const KEPT_DESTINATION_MESSAGE =
  'The new chat destination was kept because it is in use or could not be checked.';
/** A worktree this run created is a checkout the user may have edited. */
const KEPT_WORKTREE_MESSAGE =
  'The new worktree was kept so that no change made in it is lost.';
/**
 * Provider session ids reach a path join when a transcript is copied for the
 * destination cwd; anything outside this shape is imported read-only instead.
 */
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

/** Providers an imported tab can name: both an `AgentProviderType` and a `ModelHarness`. */
type ImportedTabProvider =
  | 'claude'
  | 'codex'
  | 'cursor'
  | 'copilot'
  | 'opencode';

/** T3 Code driver ids Canopy has a provider for; T3 calls its Claude driver `claudeAgent`. */
const T3_DRIVER_PROVIDERS = new Map<string, ImportedTabProvider>([
  ['claudeAgent', 'claude'],
  ['claude', 'claude'],
  ['codex', 'codex'],
  ['cursor', 'cursor'],
  ['copilot', 'copilot'],
  ['opencode', 'opencode'],
]);

/**
 * The provider an imported tab is labeled with: the agent whose record backs
 * it, else the agent T3 ran it on when Canopy has that provider. A T3 thread
 * run on an agent Canopy cannot name (Grok, Kiro, …) carries none rather than
 * a wrong one; it is read-only, so nothing ever runs on it.
 */
function tabProviderFor(
  session: DiscoveredSession,
): ImportedTabProvider | undefined {
  if (session.backing) return session.backing.provider;
  if (session.provider !== 't3code') return session.provider;
  return session.driver ? T3_DRIVER_PROVIDERS.get(session.driver) : undefined;
}

// The main process's default locale (Node/ICU, which can differ from the
// renderer's UI locale when the app is launched without LANG) rather than a
// fixed one: the rendered string becomes the chat's permanent title, so it
// should read the way the user's other dates do as far as this process can
// tell.
const FALLBACK_TITLE_DATE = new Intl.DateTimeFormat(undefined, {
  dateStyle: 'medium',
  timeStyle: 'short',
});

/** Largest epoch offset `Date` can represent; `Number.isFinite` alone admits values `toISOString` rejects. */
const MAX_EPOCH_MS = 8.64e15;

function isDisplayableEpoch(ms: number | null): ms is number {
  return ms !== null && Number.isFinite(ms) && Math.abs(ms) <= MAX_EPOCH_MS;
}

/**
 * Title for a chat whose source carries none: its provider plus when it
 * started, so a batch of untitled imports never collapses into one repeated
 * label. Only real evidence dates it; without any, the session id is the
 * one distinct handle left.
 */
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
  } catch {
    // Not yet present for this cwd; copy the source transcript below.
  }
  await mkdir(dirname(destination), { recursive: true });
  await cp(session.sourcePath, destination, {
    force: false,
    errorOnExist: true,
  });
  return true;
}

/** The agent record a session continues from: its own, or a T3 thread's backing. */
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
  // OpenCode sessions and T3's own text copies arrive as history only.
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
  /** Size of the source that was projected, for the scope budget. */
  sourceBytes: number;
  /** Set when a T3 thread's native record failed and its T3 text was used instead. */
  demotedBecause?: string;
}

/** The native step of a projection: done, or T3's text still to read. */
type NativeAttempt =
  | { kind: 'projected'; projection: SessionProjection }
  | { kind: 't3-text'; demotedBecause?: string };

/**
 * Projects a session through its own or its backing agent's record. A T3
 * thread whose record is missing, oversized, empty, or fails to project is
 * left for T3's text instead, with the reason it was demoted.
 */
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
    // Never read: the per-chat cap applies to the native record too.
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

/** Projects a T3 thread from T3 Code's own text copy. */
async function projectT3Text(
  session: DiscoveredSession,
  context: ChatTabContext,
  demotedBecause: string | undefined,
): Promise<SessionProjection> {
  const sourceBytes = session.sizeBytes;
  // Planned by its native record, a backed thread meets the cap on its T3
  // text only here, once it falls back to it.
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

/** Ledger record for one imported chat. */
export function chatImportRecord(
  session: DiscoveredSession,
  chatId: string,
  worktreeId: string,
): ImportedChatRecord {
  // Keyed by the store's own id: a T3 thread's `id` is its native id only
  // when the native record resolved in this scan. The native id stays an
  // alias in either tier, so a rescan from the Codex, Claude, or OpenCode
  // side sees it too.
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
  /** Skips a retry could plausibly fix (transient read or save failures). */
  retryableSkips: number;
  /**
   * Item-level outcomes (a kept destination, a full or unsaved record, chats
   * left for a later run): shown ahead of `messages`, so per-chat details
   * never push them out of the visible slots.
   */
  notices: string[];
  /** Per-chat details. */
  messages: string[];
  /** Sessions that became persisted tabs, for the ledger. */
  imported: ImportedChatRecord[];
  /**
   * A save whose outcome stayed unknown: its tabs may have landed, so the
   * destination and its ledger record stay until a Retry settles them.
   */
  unresolved?: boolean;
  /**
   * A destination recorded on the ledger entry was kept by a rollback, so
   * the entry (even a provisional one) stays and a Retry lands there.
   */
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

/**
 * Bytes the import expects to read for a session: a T3 thread's native record
 * when it has one within the per-chat cap (an oversized one is never read; the
 * thread falls back to its T3 text), else the session's own size.
 */
function plannedBytes(session: DiscoveredSession): number {
  const native = session.kind === 't3-thread' ? session.backing : undefined;
  return native && native.sizeBytes <= MAX_IMPORT_TRANSCRIPT_BYTES
    ? native.sizeBytes
    : session.sizeBytes;
}

export interface ChatImportPlan {
  /** Native sessions not yet imported. */
  pendingCount: number;
  /** Ledger receipt slots still available for this project. */
  room: number;
  /** Pending sessions past the per-project chat cap, left for the next run. */
  truncated: number;
  /**
   * Pending sessions past the room left in the ledger, never retried. An
   * oversized transcript takes no room, so it is never counted here.
   */
  full: number;
  /**
   * The first {@link MAX_CHATS_PER_PROJECT} pending sessions, newest first,
   * plus every pending session already read empty at its current revision
   * (`confirmed-empty`), which is never read again and takes no place in the
   * cap, the room or the byte budget.
   */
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

/**
 * Decides, before anything is read, which sessions this run imports: the
 * newest native sessions the ledger does not know yet, up to the chat cap,
 * each within the per-chat cap, together within the scope budget and
 * available ledger room. When ledger room remains, candidates past the
 * initial slot count stay in the plan (`over-room`) within the per-run cap so
 * slots freed by empty or failed projections can be refilled before reporting
 * older chats as full.
 */
export function planChatImports(
  sessions: readonly DiscoveredSession[],
  alreadyImported: Readonly<Record<string, ExternalProjectImportedSession>>,
  room = Infinity,
  /** Sessions already read empty at their current source revision. */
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
  /** Entries that count toward {@link MAX_CHATS_PER_PROJECT}. */
  let capped = 0;
  for (const session of pending) {
    const bytes = plannedBytes(session);
    if (confirmedEmpty.has(session)) {
      entries.push({ session, status: 'confirmed-empty', plannedBytes: bytes });
      continue;
    }
    // An oversized transcript is never read or recorded, so it takes no
    // ledger room from a chat that can be imported.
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
  /**
   * Each session's source revision, read before its projection, so an empty
   * result is remembered against what was actually read.
   */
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
  // An oversized transcript stays oversized; a read error may not recur.
  if (!(error instanceof TranscriptTooLargeError)) outcome.retryableSkips += 1;
  outcome.messages.push(
    `Skipped "${session.title ?? session.id}": ${errorMessage(error)}.`,
  );
  return null;
}

/**
 * Prepares a batch of chats, results in input order. Native records are
 * projected first, so every T3 thread that needs T3 Code's text, unbacked or
 * demoted, is known before the T3 store is read and one copy of it serves
 * them all.
 *
 * Projection writes durable files (attachments, a Claude transcript copy, a
 * Codex reconstruction seed), so nothing is read for a chat that could not be
 * kept. Once `slots` chats have projected messages, or are waiting for T3's
 * text and would fill the rest, the later chats are not read at all: their
 * positions come back in `unread`, unsettled, for a later round or run. A
 * T3 thread's text fallback reserves its slot in plan order during the
 * native pass, so a later chat cannot take the slot of an earlier one. Its
 * size is known before the read, so a fallback that would take the chats
 * past `bytesLeft` is not read either: it comes back in `deferred`, settled,
 * as a budget leftover for the next run.
 */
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
  /** Chats that projected messages, and the source bytes they charge. */
  let filled = 0;
  let usedBytes = 0;
  /** Slots and bytes held for T3 text fallbacks not yet read. */
  let reserved = 0;
  let reservedBytes = 0;
  const fallbacks: Array<{
    index: number;
    demotedBecause?: string;
    /** Within the caps, so its text is read (an oversized copy is not). */
    readsText: boolean;
  }> = [];
  const keep = (index: number, result: PreparedChatTab | null): void => {
    results[index] = result;
    if (!result) return;
    filled += 1;
    usedBytes += result.sourceBytes;
  };
  for (const [index, session] of sessions.entries()) {
    // A slot or bytes an earlier chat holds for its T3 text are not this
    // chat's: it is not read, and waits for a later round or run.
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
      // An oversized text copy fails before anything is read, so it holds
      // nothing; one that fits the per-chat cap but not what is left of the
      // budget is never read.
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
  // Only these threads' text is read from the T3 store, in one read.
  destination.transcripts.approveText(
    fallbacks
      .filter((entry) => entry.readsText)
      .map((entry) => sessions[entry.index]),
  );
  // Every fallback here holds its slot and bytes from the native pass, so
  // each one fits; a result charges its own bytes through `keep`.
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
    // Only history names its source: a continuable chat is an ordinary chat
    // from here on, and a later read-only state (an archived worktree, for
    // one) must read as that state, not as an import.
    ...(continuation.readOnly ? { importedFrom: session.provider } : {}),
  };
  return { tab, sourceBytes };
}

export interface PreparedChatImportsResult {
  prepared: Array<{ session: DiscoveredSession; tab: PersistedChatTab }>;
  /**
   * Non-oversized planned candidates not admitted by the end of the run
   * (either because ledger room filled or because the per-run byte/round
   * budget was reached).
   */
  unadmitted: number;
}

/**
 * Projects the planned chats. Admitted chats are read and projected first;
 * a chat that fails, projects zero messages, or projects smaller than planned
 * gives its ledger slot and bytes back, and waiting chats (`over-budget` and
 * `over-room`) are admitted in order against the remaining room and byte
 * budget, in further rounds until none fits or {@link MAX_IMPORT_BUDGET_ROUNDS}
 * rounds have run. Each round reads only its own chats from a SQLite store.
 * Returns the prepared tabs in plan order (newest first) alongside the count
 * of waiting/budget-deferred candidates.
 */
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
      // Already read empty at this revision: no read, no slot, no round.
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
  // One reader for every round: a round reads only its own chats from a
  // SQLite store, in at most one more copy of each store, so the caps bound
  // what crosses the worker as well as what is projected.
  const transcripts = new StoreTranscripts(args.runner, []);
  const sourceRevisions = new Map<DiscoveredSession, string | null>();
  const context: ChatTabContext = {
    cwd: args.cwd,
    attachmentsDir: args.attachmentsDir,
    transcripts,
    sourceRevisions,
  };
  /**
   * Takes waiting chats, in plan order, within the byte budget: up to
   * `count` of them, so a round never reads past what its slots, or the
   * widening refill below, can use.
   */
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
    // A T3 text copy over what is left of the budget was never read; it is a
    // budget leftover like the chats this run did not admit.
    deferred += overBudget.length;
    // Chats the free slots did not need were never read; they wait again in
    // plan order, and a later round's store read includes them again.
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
      // Charged by what was actually projected: a T3 thread that fell back
      // to its T3 text costs that text, not the native record it was
      // planned for.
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
    // Each round copies the stores its chats read from once more, so a run
    // stops refilling after MAX_IMPORT_BUDGET_ROUNDS; stop immediately too
    // once every remaining ledger slot is filled.
    if (rounds >= MAX_IMPORT_BUDGET_ROUNDS || kept.length >= plan.room) break;
    // A refill admits twice as many waiting chats per free slot each round
    // (still within the byte budget), so a run of empty or failed newest
    // transcripts cannot use up every round one slot at a time. Only as many
    // as the free slots take are projected; the rest stay unread and wait.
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

/**
 * Never admissible, so never retryable; decided before anything is read so an
 * oversized session cannot be mistaken for a budget leftover.
 */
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

/**
 * Undo a Cowork Work Entry this run created, so a batch that saved no chat
 * leaves no mystery Work Entry behind. The destination is in the sidebar from
 * creation on, so a user may have saved a chat there or renamed, pinned or
 * marked it done meanwhile: it is removed only while it still holds no chat
 * and no user change, and kept when that cannot be read or the removal does
 * not confirm. A
 * single-repo worktree is always kept: it is a checkout the user may already
 * have edited, and removing it would lose those edits. Returns whether the
 * destination was kept.
 */
async function rollbackChatDestination(
  workspace: DestinationWorkspace,
  worktreeId: string,
): Promise<boolean> {
  if (workspace.type !== 'cowork') return true;
  // The deletion fence drains saves already admitted to the scope and refuses
  // new ones, so the emptiness check (live and archived chats) and the
  // removal see the same scope.
  const scope = { projectId: workspace.id, worktreeId };
  // Whether the destination was kept: false once its entry was removed.
  const remove = async (): Promise<boolean> =>
    !(await rollbackExternalChatDestination(
      externalProjectChatDestinationPort,
      workspace,
      worktreeId,
    ));
  let removed = false;
  try {
    const { getAdmittedChatStateService } =
      await import('../services/chat-state-service');
    const chats = getAdmittedChatStateService();
    if (chats)
      return await chats.runWithScopeDeletion(scope, async () => {
        const [live, archived] = await Promise.all([
          chats.getCompatibilityTabs(scope),
          chats.getCompatibilityArchives(scope),
        ]);
        if (live.tabs.length > 0 || archived.archived.length > 0) return true;
        return remove();
      });
    // CAN-6995: core-daemon hosts the scope's chats, so main builds no chat
    // state service. The daemon's service fence holds the scope, and its
    // committed storage, which only the daemon writes, answers emptiness
    // without a writer claim. The fence commits (discarding the scope's
    // queued sends) only once the entry is removed; a kept scope's fence is
    // aborted, so its queued sends stay. A scope the daemon does not serve
    // keeps its destination. The fence is renewed for the whole rollback and
    // proven held (renewed) after the emptiness check and right before the
    // removal: a fence its lease end released no longer excludes saves, so a
    // chat saved after the check would otherwise be removed with the entry.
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
    // The entry is gone even when ending the fence after it failed.
    return !removed;
  }
}

/**
 * Every chat id the scope's committed storage holds, live or archived, read
 * without a writer claim, migration or repair: the storage core-daemon alone
 * writes once it hosts the scope's chats (CAN-6995). Null when the scope's
 * storage was never selected while a legacy chat file exists, which only a
 * migration can read.
 */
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
  // A destination this import created only ever holds chats core-daemon
  // wrote; a legacy chat file would need a migration to read.
  for (const path of [paths.tabs, paths.archives, paths.journal])
    if (await pathExists(path)) return null;
  return new Set();
}

/** Whether the scope's committed storage holds no live or archived chat. */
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

/**
 * A ledger limit refused the batch: the daemon's answer, never retried. Only
 * the ledger's own code means full; daemon backpressure is also
 * `resource_exhausted` but can be retried.
 */
const isLedgerFull = (error: unknown): boolean =>
  isCanopyAnswer(error) &&
  toCanopyClientError(error).payload.code ===
    CORE_WORKSPACE_EXTERNAL_PROJECT_LEDGER_FULL_CODE;

/**
 * Whether the ledger acknowledged `worktreeId` as the candidate's chat
 * destination. A no-op write is an acknowledgement only when the entry already
 * names this destination; one that kept another (a later-stamped write, for
 * one after a backward clock correction) is not.
 */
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
  /** The project's record was refused because the ledger is full. */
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
  // The ledger holds at most this many chats per project and refuses a whole
  // batch past it, so the plan leaves out what cannot fit before any chat is
  // read or saved.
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
    // Left-out chats are not ledgered, so the next run picks them up with a
    // fresh budget.
    outcome.chatsSkipped += count;
    outcome.retryableSkips += count;
    outcome.notices.push(
      `${count} ${count === 1 ? 'chat was' : 'chats were'} left out to keep this import under ${Math.round(MAX_IMPORT_SCOPE_BYTES / (1024 * 1024))} MB. Import again to add ${count === 1 ? 'it' : 'them'}.`,
    );
  };
  const recordTruncated = (count: number): void => {
    if (count <= 0) return;
    // Left-out chats are not ledgered, so the next run picks them up; count
    // them like the byte-budget leftovers so Retry is offered.
    outcome.chatsSkipped += count;
    outcome.retryableSkips += count;
    outcome.notices.push(
      `This import takes the ${MAX_CHATS_PER_PROJECT} most recent chats at most. Import again to add the other ${count}.`,
    );
  };

  // An oversized transcript, or one already read empty at its current
  // revision, is never read or saved, so it is reported here and takes no
  // part in the destination, the ledger check or the save.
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
  // First, so per-chat notes never push it out of the item's message.
  const noteKept = (): void => {
    outcome.notices.unshift(
      workspace.type === 'cowork'
        ? KEPT_DESTINATION_MESSAGE
        : KEPT_WORKTREE_MESSAGE,
    );
  };
  // Chats saved without a durable ledger entry would be offered again by the
  // next scan, so nothing lands until the entry and destination are recorded.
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
  // The ledger answered that it is full: these chats, and the ones left for
  // the next run, cannot be recorded, so none of them is offered as Retry.
  const refuseFull = (
    kept: boolean,
    pending = importable.entries.length,
  ): ChatImportOutcome => {
    recordFull(full + pending + truncated);
    if (kept) noteKept();
    return outcome;
  };
  // Nothing to save, but chats left past the per-run cap stay retryable only
  // while the ledger can still take them.
  if (importable.entries.length === 0) {
    if (args.ledgerFull && truncated > 0) return refuseFull(false, 0);
    recordFull(full);
    recordTruncated(truncated);
    return outcome;
  }
  if (args.refused || !ledgerEntry)
    return args.ledgerFull ? refuseFull(false) : unrecorded('');

  // A retry lands in the destination the earlier run created rather than
  // opening a second worktree or Work Entry for the same project.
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
    // Name the destination before any chat lands so a retry finds it even if
    // the per-session records below never get written.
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
      // A lost reply may have recorded this destination: a kept one keeps
      // the entry naming it, so a Retry lands there.
      if (kept && mayHaveRecorded) outcome.keptDestination = true;
      return refusedFull ? refuseFull(kept) : unrecorded(refusal, kept);
    }
  }
  // From here the ledger entry names this destination, so one a rollback
  // keeps must keep its entry too.
  const rollback = async (): Promise<boolean> => {
    const kept =
      !reused && (await rollbackChatDestination(workspace, worktreeId));
    if (kept) outcome.keptDestination = true;
    return kept;
  };
  // The daemon checks the receipts Round 1 plans to record (the tab ids the
  // save below uses) against both ledger limits (chat count and file size)
  // before anything is read or saved. The check reserves nothing; the
  // caller's ledger commit queue keeps any other import from recording in
  // between.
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

  // If refill rounds admitted replacement chats whose receipts were not in
  // the pre-read check, dry-check the final batch against the ledger limits
  // before saving any tabs.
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
    // A reused destination keeps whatever tab the user last had active.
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
  // Every other unsaved tab can be retried: a failed call's, or one a
  // replayed call no longer finds.
  const unsaved = prepared.length - save.saved.length - save.oversized.length;
  outcome.chatsSkipped += unsaved;
  outcome.retryableSkips += unsaved;
  if (save.failure)
    outcome.notices.push(
      `Chats could not be saved: ${errorMessage(save.failure.error)}.`,
    );
  if (save.failure?.uncertain) outcome.unresolved = true;
  if (save.saved.length === 0) {
    // A save whose outcome is unknown may have landed, so its destination stays.
    if (!save.failure?.uncertain && (await rollback())) noteKept();
    return outcome;
  }
  for (const { session, tab } of prepared) {
    if (!savedIds.has(tab.id)) continue;
    if (tab.readOnly) outcome.chatsReadOnly += 1;
    else outcome.chatsImported += 1;
    // A chat held under an earlier build's id is recorded under that id.
    outcome.imported.push(
      chatImportRecord(
        session,
        save.heldAs.get(tab.id) ?? tab.id,
        destination.worktreeId,
      ),
    );
    // A destination this run created has never been opened, so the renderer
    // hydrates it from the durable copy on first open and would discard a
    // per-tab event anyway; only an already-open scope needs the live insert,
    // which spares a fresh import up to 200 full-transcript IPC clones. Every
    // window may have that scope open, so the insert goes to all of them.
    // Never broadcast a source snapshot for an already-held tab (e.g. a retry
    // after a receipt failure), which would clobber user edits in open windows.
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

  // Keep the cycle-breaking state-service dependency local to final commit,
  // matching session transfer. The flush never rejects (CAN-9909 Z-P0): the
  // tabs above already landed, so the outcome must reach the session ledger
  // or a Retry would import these chats a second time.
  const { flushChatScopeIfAdmitted } =
    await import('../lib/admitted-chat-state-guards');
  await flushChatScopeIfAdmitted(workspace.id, destination.worktreeId);

  // Deliberately no post-create setup: the setup script comes from
  // repository-controlled configuration, and a bulk import is accepted for
  // many repositories at once, so nothing a repository defines runs until
  // the user starts it from the worktree's script menu.
  return outcome;
}

/**
 * One session's tab id in one destination, the same on every run (CAN-9908):
 * a Retry after a save whose outcome was unknown, or whose receipts were
 * refused, re-sends the same tab ids, so the destination refuses or skips the
 * ids it already holds and never writes a second copy.
 */
export function importedChatTabId(
  projectId: string,
  worktreeId: string,
  session: Pick<DiscoveredSession, 'provider' | 'id' | 'storeId'>,
): string {
  // Keyed like the session's receipt (see `chatImportRecord`): by the store's
  // own id, so a T3 thread keeps its tab id whether or not its native record
  // resolves in this scan.
  return tabIdFor(
    projectId,
    worktreeId,
    session.provider,
    session.storeId ?? session.id,
  );
}

/**
 * Tab ids earlier builds minted for the same session from an id other than
 * the receipt key (a T3 thread's native id while its record resolved, or its
 * thread id while it did not). A scope that holds one already holds the chat.
 */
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
  // A UUID's shape, version 5 style, from the digest.
  const variant = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * A batch's key: its destination and its tabs' contents, so a Retry of the
 * same request reuses it (and the daemon replays it), while a request whose
 * transcripts changed gets a new key instead of a key conflict.
 */
function importTabsBatchKey(
  projectId: string,
  worktreeId: string,
  runNonce: string,
  tabs: readonly PersistedChatTab[],
): string {
  const hash = createHash('sha256').update(
    JSON.stringify(['external-import-batch', projectId, worktreeId, runNonce]),
  );
  for (const tab of tabs) hash.update('\n').update(JSON.stringify(tab));
  return hash.digest('hex');
}

/** The tab ids an `already_exists` refusal names as held, if any. */
function heldChatIds(error: unknown): Set<string> {
  if (
    !(error instanceof CanopyOperationError) ||
    error.payload.kind !== 'already_exists'
  )
    return new Set();
  const details: unknown = error.payload.details;
  const chatIds: unknown =
    typeof details === 'object' && details !== null
      ? Reflect.get(details, 'chatIds')
      : undefined;
  return new Set(
    Array.isArray(chatIds)
      ? chatIds.filter((id): id is string => typeof id === 'string')
      : [],
  );
}

export interface ImportedChatTabsSave {
  /** The tabs that landed (newly inserted or already held in the scope). */
  readonly saved: PersistedChatTab[];
  /**
   * Tab IDs this call did not insert: already present in the scope (or
   * deleted there by the user) before it, never overwritten or re-broadcast.
   */
  readonly alreadyHeldIds: ReadonlySet<string>;
  /** The held id, per tab id held under an earlier build's id. */
  readonly heldAs: ReadonlyMap<string, string>;
  /** Tabs over one daemon call's byte or message cap, never sent. */
  readonly oversized: PersistedChatTab[];
  /** What stopped the rest; `uncertain` when they may have landed. */
  readonly failure?: { readonly error: unknown; readonly uncertain: boolean };
}

/**
 * Saves the prepared tabs (exported for its golden). While main composes its
 * chat state service this
 * inserts only missing tab IDs in one read and one write so a retry after a
 * receipt-recording failure never overwrites a chat the user renamed or
 * edited meanwhile. When the daemon hosts chats, main builds no service and
 * the tabs go to `core.chat.scope.importTabs` instead (CAN-9908), in calls
 * under its tab and byte caps; each call is its own transaction, so a later
 * call's failure keeps the earlier calls' tabs.
 */
export async function saveImportedChatTabs(args: {
  projectId: string;
  worktreeId: string;
  tabs: PersistedChatTab[];
  aliasIdsByTabId: ReadonlyMap<string, readonly string[]>;
  activeTabId?: string;
}): Promise<ImportedChatTabsSave> {
  const heldAs = new Map<string, string>();
  if (isChatStateConstructionAdmitted()) {
    try {
      const result = await insertMissingPersistedChatTabs(args);
      // A tab the user deleted after an earlier run saved it lands as held:
      // its receipt is recorded so it is not offered again, and nothing is
      // announced for it.
      const alreadyHeldIds = new Set([
        ...result.existingIds,
        ...result.removedIds,
      ]);
      const landedIds = new Set([...result.insertedIds, ...alreadyHeldIds]);
      return {
        saved: args.tabs.filter((tab) => landedIds.has(tab.id)),
        alreadyHeldIds,
        heldAs: result.heldAs,
        oversized: [],
      };
    } catch (error) {
      return {
        saved: [],
        alreadyHeldIds: new Set(),
        heldAs,
        oversized: [],
        failure: { error, uncertain: false },
      };
    }
  }
  const { createChatScopeImportTabsRoute } =
    await import('../canopy-runtime/daemon-chat-scope-import-tabs-route');
  const route = createChatScopeImportTabsRoute();
  const saved: PersistedChatTab[] = [];
  const alreadyHeldIds = new Set<string>();
  const scope = { projectId: args.projectId, worktreeId: args.worktreeId };
  // CAN-6995: a tab whose earlier id (an earlier run's id for the same
  // session) the scope holds, live or archived, counts as held under that id
  // and is not sent, as the in-process insert does. Only the import mints
  // these ids, so one absent from the committed storage stays absent until
  // this import writes it.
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
  // One key per run: within a run a lost reply is resent under the same key
  // and answered from the first result, but a later run never replays an
  // earlier run's `applied` answer (the user may have archived or deleted
  // those tabs since). Its tab ids are stable, so ids an earlier run landed
  // are refused `already_exists` and counted as held, never announced.
  const runNonce = randomUUID();
  // No activation is sent: the daemon activates the first imported tab in a
  // scope with no active chat and otherwise keeps the user's, so the request
  // does not depend on this run's view of the destination.
  const send = (tabs: PersistedChatTab[]): Promise<ChatScopeImportTabsResult> =>
    route.importTabs(scope, tabs, {
      idempotencyKey: importTabsBatchKey(
        args.projectId,
        args.worktreeId,
        runNonce,
        tabs,
      ),
    });
  for (const batch of batches) {
    let pending = batch;
    try {
      let result: ChatScopeImportTabsResult;
      try {
        result = await send(pending);
      } catch (error) {
        // Tab ids are stable per destination and session, and only this
        // import mints them, so ids the scope already holds landed in an
        // earlier attempt whose reply was lost (its transcript may have
        // grown since). Count them, then send the rest once.
        const held = heldChatIds(error);
        const landed = pending.filter((tab) => held.has(tab.id));
        if (landed.length === 0) throw error;
        saved.push(...landed);
        for (const tab of landed) alreadyHeldIds.add(tab.id);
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

/**
 * Splits tabs, in order, into `core.chat.scope.importTabs` calls under its
 * tab and byte caps (the byte cap counts the tabs array's JSON). A tab that
 * alone exceeds the byte cap, or the message cap, is set aside. Exported for
 * its golden.
 */
export function importTabBatches(tabs: readonly PersistedChatTab[]): {
  batches: PersistedChatTab[][];
  oversized: PersistedChatTab[];
} {
  const batches: PersistedChatTab[][] = [];
  const oversized: PersistedChatTab[] = [];
  let batch: PersistedChatTab[] = [];
  /** The JSON size of `batch` as an array: brackets, tabs and commas. */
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

/** Joins per-chat notes, keeping the first few verbatim and counting the rest. */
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
  // Scan paths stay on this side of the connection. Only the daemon can
  // select a registration or allow this item to advance to chat import.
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
    return {
      ...base,
      status: 'skipped',
      message: candidate.statusReason ?? 'This folder is not available.',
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
    // Registration may already have committed. Never create a chat
    // destination after losing the answer. Count the unsaved chats using
    // the same projection budgets as a refused receipt.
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
        // Chats already landed under stable ids. A retry can record
        // their receipts, unless the ledger itself is full.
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
    // An unanswered finish may already have run. Never repeat a cleanup
    // against a destination whose save is uncertain.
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

/** core-daemon confirmed it refused the write before running it. */
const refusedBeforeRunning = (error: unknown): boolean =>
  (isCanopyAnswer(error) || isElectronDaemonPreForwardRefusal(error)) &&
  toCanopyClientError(error).payload.retry.kind === 'same_request';

/**
 * Records the receipts of chats that already landed. Daemon backpressure
 * refuses a write before running it and says to send it again, so the write
 * is resent a few times (it is idempotent: the same sessions, the same
 * records) rather than leaving saved chats unrecorded.
 */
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

/** In-flight `importOne` per candidate id, so same-candidate runs queue. */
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
    } catch {
      // Progress is advisory; a window going away must not fail the batch.
    }
  };

  // One store reader for the whole request, started only if a T3 Code or
  // OpenCode chat needs its store.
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
    // Overlapping runs for one candidate (a double-trigger, a second surface)
    // would each decide and create a destination on the same stale view;
    // serialize them so the later one sees what the earlier one recorded.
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
      // One project's unexpected failure is its own row, never the batch's.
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
