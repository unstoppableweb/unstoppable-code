import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import {
  CanopyOperationError,
  defineRuntimeModule,
  isDesktopPeerCaller,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  appendUnique,
  applyTerminalImport,
  resolveTurnDiffUserMessageId,
  terminalImportedMessages,
  terminalRootTurns,
  terminalSettingsSync,
  type PersistedChatMessage,
  type PersistedChatTab,
  type TurnDiffData,
} from '@canopy/core-runtime/node/chat/state/lib/terminal-transcript-merge';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { isPersistedChatMessage } from '@canopy/core-runtime/node/chat/storage/persisted-chat-message-validation';
import {
  CORE_CHAT_TERMINAL_TRANSCRIPT_INSTRUCTION_DEFINITIONS,
  CORE_CHAT_TERMINAL_TRANSCRIPT_MAX_ROOTS,
  type CoreChatTerminalTranscriptImportParams,
  type CoreChatTerminalTranscriptImportResult,
  type CoreChatTerminalTranscriptMessage,
} from '@canopy/protocol/canopy-core';
import { stableStringify } from '@canopy/protocol/plans';
import type { DaemonChatFileRoots } from './chat-host-file-roots';

/** The extra mutations a compatibility replacement commits with a tab. */
type TabMutations = ReturnType<
  NonNullable<
    NonNullable<
      Parameters<ChatStateV2Repository['replaceCompatibilityTabs']>[2]
    >['additionalTabMutations']
  >
>;

/*
 * CAN-6995 (push 12 item 4c): `core.chat.terminalTranscript.import`. Electron
 * main's Claude Code terminal transcript sync parses the terminal's JSONL and
 * sends what it parsed; this module reads the chat in full from the daemon's
 * own repository (input delivery and attachment paths included), runs the
 * same pure steps as main's in-process sync (terminal-transcript-merge.ts)
 * and commits the chat with one compatibility write. Its result carries ids
 * and outcomes only, checked against its bounds before anything is written.
 */

export const DAEMON_CHAT_TERMINAL_TRANSCRIPT_MODULE =
  'core.daemon.chat-terminal-transcript';

/** The operations this module serves, part of the chat host's served list. */
export const DAEMON_CHAT_TERMINAL_TRANSCRIPT_OPERATIONS: readonly string[] = [
  'core.chat.terminalTranscript.import',
];

export interface DaemonChatTerminalTranscriptModuleOptions {
  /** The composed chat repository, once the chat host starts. */
  readonly getRepository: () => ChatStateV2Repository | undefined;
  /**
   * The scope file roots, for the scope's attachments root. Without them a
   * transcript attachment is refused typed (`attachmentsUnavailable`).
   */
  readonly fileRoots?: DaemonChatFileRoots;
  /**
   * The chat host's scope deletion admission (chat-host.ts `admitScope`), so
   * a service fence drains and excludes imports like every chat write.
   */
  readonly admit?: (module: RuntimeModule) => RuntimeModule;
  /** Test seam: the most root turns a result lists. */
  readonly maxResultRoots?: number;
  /** Test seam: the clock that settles correlated agent inputs. */
  readonly now?: () => number;
}

type Scope = { readonly projectId: string; readonly worktreeId: string };

/**
 * Pending imports and settled receipts share this limit. The protocol page
 * generator (scripts/generate-core-chat-terminal-transcript-specs.mjs)
 * hard-codes 512 too: change both together.
 */
const MAX_REMEMBERED_KEYS = 512;

/**
 * Attempts at one import when this chat's delivery ledger or messages move
 * between its read and its commit. Each attempt re-reads, so a retry never replays the
 * snapshot that went stale.
 */
const MAX_IMPORT_ATTEMPTS = 3;

/** The chat state moved between an import's read and its commit. */
class StaleTranscriptSnapshotError extends CanopyOperationError {
  constructor() {
    super({
      kind: 'conflict',
      message: 'Chat state changed during transcript import.',
      retry: { kind: 'same_idempotency_key' },
    });
  }
}

/** A key's params and its first outcome, replayed to a repeat of it. */
interface KeyBinding {
  readonly fingerprint: string;
  readonly outcome: Promise<CoreChatTerminalTranscriptImportResult>;
}

function keyConflict(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'conflict',
    message: 'This idempotency key was used with other parameters.',
    retry: { kind: 'never' },
  });
}

function refuseUnlessDesktopPeer(
  caller: Parameters<typeof isDesktopPeerCaller>[0],
): void {
  if (!isDesktopPeerCaller(caller))
    throw new CanopyOperationError({
      kind: 'permission_denied',
      message: 'Only the launching desktop imports terminal transcripts.',
      retry: { kind: 'never' },
    });
}

function precondition(
  code: `core.chat.terminalTranscript.${string}`,
  message: string,
  details?: Record<string, string | number>,
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code,
    message,
    ...(details ? { details } : {}),
    retry: { kind: 'never' },
  });
}

/** An attachment named by file name, resolved under the scope's own root. */
async function attachmentPathsOf(
  names: readonly string[],
  root: string | null,
): Promise<string[]> {
  if (!root)
    throw precondition(
      'core.chat.terminalTranscript.attachmentsUnavailable',
      'This chat has no attachments folder.',
    );
  const paths: string[] = [];
  for (const name of names) {
    const path = join(root, name);
    const inside = relative(root, path);
    if (!inside || isAbsolute(inside) || inside.includes(sep))
      throw precondition(
        'core.chat.terminalTranscript.attachmentsUnavailable',
        'A transcript attachment is outside the chat attachments folder.',
      );
    const stats = await lstat(path).catch(() => null);
    if (!stats?.isFile())
      throw precondition(
        'core.chat.terminalTranscript.attachmentsUnavailable',
        'A transcript attachment is missing.',
      );
    paths.push(path);
  }
  return paths;
}

/** A parsed message as the chat stores it, with its attachments resolved. */
function storedMessage(
  message: CoreChatTerminalTranscriptMessage,
  attachmentPaths: readonly string[],
): PersistedChatMessage {
  const candidate: unknown = {
    id: message.id,
    role: message.role,
    timestamp: message.timestamp,
    blocks: message.blocks,
    ...(message.claudeUuid !== undefined
      ? { claudeUuid: message.claudeUuid }
      : {}),
    ...(message.parentToolUseId !== undefined
      ? { parentToolUseId: message.parentToolUseId }
      : {}),
    ...(attachmentPaths.length > 0 ? { attachmentPaths } : {}),
  };
  if (!isPersistedChatMessage(candidate))
    throw new CanopyOperationError({
      kind: 'invalid_argument',
      message: 'A transcript message is not a chat message.',
      retry: { kind: 'never' },
    });
  return candidate;
}

/** Electron main's compatibility write: the role is kept only when Primary. */
function withStoredRole(
  next: PersistedChatTab,
  existing: PersistedChatTab,
): PersistedChatTab {
  const { role: _role, ...roleFree } = next;
  void _role;
  return existing.role === 'primary'
    ? { ...roleFree, role: 'primary' }
    : roleFree;
}

/**
 * One import, retried with the same key while another write to this chat
 * lands between its read and its commit. Only the last attempt's conflict is
 * surfaced.
 */
async function importTranscript(
  options: DaemonChatTerminalTranscriptModuleOptions,
  params: CoreChatTerminalTranscriptImportParams,
): Promise<CoreChatTerminalTranscriptImportResult> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await importTranscriptOnce(options, params);
    } catch (error) {
      if (
        !(error instanceof StaleTranscriptSnapshotError) ||
        attempt >= MAX_IMPORT_ATTEMPTS
      )
        throw error;
    }
  }
}

async function importTranscriptOnce(
  options: DaemonChatTerminalTranscriptModuleOptions,
  params: CoreChatTerminalTranscriptImportParams,
): Promise<CoreChatTerminalTranscriptImportResult> {
  // The idempotency key is the commit's mutation id, so after a restart a
  // repeat of an applied import commits nothing twice.
  const mutationId = params._meta.idempotencyKey;
  const repository = options.getRepository();
  if (!repository)
    throw precondition(
      'core.chat.terminalTranscript.hostNotReady',
      'The daemon chat state host is not ready.',
    );
  const scope: Scope = params.scope;
  const state = await repository.getState(scope, {
    chatIds: [params.chatId],
    fullTranscript: true,
  });
  const tab = state.tabsFile.tabs.find(
    (candidate) => candidate.id === params.chatId,
  );
  if (
    params.persist &&
    params.cursorAdvanced &&
    (tab === undefined || tab.messages.length === 0)
  )
    return { outcome: 'reconcile', imported: [], turnDiff: 'none', roots: [] };

  const attachmentsRoot = params.messages.some(
    (message) => message.attachmentFileNames !== undefined,
  )
    ? ((await options.fileRoots?.resolveAttachmentsRoot?.(scope)) ?? null)
    : null;
  const parsed: PersistedChatMessage[] = [];
  for (const message of params.messages)
    parsed.push(
      storedMessage(
        message,
        message.attachmentFileNames
          ? await attachmentPathsOf(
              message.attachmentFileNames,
              attachmentsRoot,
            )
          : [],
      ),
    );

  const imported = terminalImportedMessages(tab, parsed, {
    replayedFromStart: params.replayedFromStart,
    ...(params.fallbackTurnTimer
      ? { fallbackTurnTimer: params.fallbackTurnTimer }
      : {}),
  });
  const importedMessages = imported.map(({ message }) => message);
  const settingsSync = terminalSettingsSync(tab, params.detected ?? {});
  const hasSettingsSync = Object.keys(settingsSync).length > 0;
  const turnDiffUserMessageId =
    params.turnDiff && tab
      ? resolveTurnDiffUserMessageId(
          tab.messages,
          importedMessages,
          tab.turnDiffs,
        )
      : undefined;
  const turnDiff: TurnDiffData | undefined = params.turnDiff;
  const turnDiffs =
    turnDiff && turnDiffUserMessageId
      ? { [turnDiffUserMessageId]: turnDiff }
      : undefined;

  // Checked before anything is written: a result is never truncated.
  const roots = terminalRootTurns(
    importedMessages.reduce(appendUnique, tab?.messages ?? []),
  );
  const maxRoots =
    options.maxResultRoots ?? CORE_CHAT_TERMINAL_TRANSCRIPT_MAX_ROOTS;
  if (roots.length > maxRoots)
    throw precondition(
      'core.chat.terminalTranscript.resultTooLarge',
      'This chat has more turns than a transcript import answers for.',
      { roots: roots.length, maxRoots },
    );

  const result: Omit<CoreChatTerminalTranscriptImportResult, 'outcome'> = {
    imported: imported.map(({ message, sourceId, kind }) => ({
      id: message.id,
      ...(sourceId !== undefined ? { sourceId } : {}),
      kind,
    })),
    ...(hasSettingsSync ? { settingsSync } : {}),
    turnDiff: !params.turnDiff
      ? 'none'
      : turnDiffUserMessageId
        ? 'matched'
        : 'unmatched',
    ...(turnDiffUserMessageId ? { turnDiffUserMessageId } : {}),
    roots: roots.map((root) => ({ ...root })),
  };

  const changed =
    importedMessages.length > 0 ||
    (hasSettingsSync && tab !== undefined) ||
    turnDiffs !== undefined;
  if (!params.persist || !changed) return { outcome: 'unchanged', ...result };
  if (!tab) return { outcome: 'tabMissing', ...result };
  const next = withStoredRole(
    applyTerminalImport(
      tab,
      importedMessages,
      settingsSync,
      turnDiffs,
      (options.now ?? Date.now)(),
    ),
    tab,
  );
  // The compatibility replacement keeps the stored input delivery ledger, so
  // the terminal pickup settlement computed above is written explicitly in
  // the same commit, or the next sync would see the pickup unsettled.
  const settledLedger = next.inputDelivery;
  const snapshot = correlationFingerprint(tab);
  // The replacement does not call back for a tab removed after the read, nor
  // for a mutation id it already committed.
  let reachedTab = false;
  await repository.replaceCompatibilityTabs(
    scope,
    {
      ...state.tabsFile,
      tabs: state.tabsFile.tabs.map((candidate) =>
        candidate.id === params.chatId ? next : candidate,
      ),
    },
    {
      changedTabIds: [params.chatId],
      source: 'migration',
      mutationId,
      additionalTabMutations: (nextTab, current): TabMutations => {
        if (nextTab.id !== params.chatId) return [];
        // This callback runs inside the serialized transaction. Reject the
        // entire merge if this chat's correlation inputs (its delivery ledger
        // and its transcript) moved since the read; importTranscript re-reads
        // and retries. Writes to other chats in the worktree bump the scope
        // revision but leave this chat alone, so they are not a conflict.
        // The repository's own freshness path (incoming.revision) is not
        // used: a stale changedTabIds replacement still commits there,
        // keeping the stored ledger instead of refusing.
        const stored = current.tabsFile.tabs.find(
          (candidate) => candidate.id === params.chatId,
        );
        if (!stored || correlationFingerprint(stored) !== snapshot)
          throw new StaleTranscriptSnapshotError();
        reachedTab = true;
        if (settledLedger === tab.inputDelivery) return [];
        return [
          {
            type: 'tab.metadata_patched',
            tabId: params.chatId,
            patch: { inputDelivery: settledLedger ?? null },
          },
        ];
      },
    },
  );
  // A repeat whose binding was evicted or lost in a restart stays applied.
  if (!reachedTab && !(await repository.hasMutation(scope, mutationId)))
    return { outcome: 'tabMissing', ...result };
  return { outcome: 'applied', ...result };
}

/**
 * What an import correlates against in one chat: its delivery ledger's epoch
 * and row revisions, and its transcript descriptor. The transaction's view
 * leaves every chat's transcript unloaded (reading `messages` there throws),
 * so the transcript is compared through the descriptor the scope index keeps
 * for each chat: its revision moves with every committed or active row.
 */
function correlationFingerprint(tab: PersistedChatTab): string {
  const ledger = tab.inputDelivery;
  const transcript = tab.transcript;
  return JSON.stringify([
    ledger
      ? [ledger.epoch, ledger.rows.map((row) => [row.id, row.revision])]
      : null,
    transcript
      ? [
          transcript.transcriptRevision,
          transcript.committedMessageCount,
          transcript.committedByteLength,
          transcript.messageCount ?? null,
          transcript.lastMessageId ?? null,
        ]
      : null,
  ]);
}

/** The `core.chat.terminalTranscript.*` module, for the desktop peer only. */
export function createDaemonChatTerminalTranscriptModule(
  options: DaemonChatTerminalTranscriptModuleOptions,
): RuntimeModule {
  // Pending keys are pinned. Only successful outcomes enter the LRU, in
  // settlement order until a replay moves one to the back.
  const pending = new Map<string, KeyBinding>();
  const settled = new Map<string, KeyBinding>();
  const keyed = async (
    params: CoreChatTerminalTranscriptImportParams,
  ): Promise<CoreChatTerminalTranscriptImportResult> => {
    const { _meta: _ignored, ...canonical } = params;
    void _ignored;
    const fingerprint = createHash('sha256')
      .update(stableStringify(canonical) ?? 'null')
      .digest('hex');
    const memory = JSON.stringify([
      params.scope.projectId,
      params.scope.worktreeId,
      params._meta.idempotencyKey,
    ]);
    const prior = pending.get(memory) ?? settled.get(memory);
    if (prior) {
      if (prior.fingerprint !== fingerprint) throw keyConflict();
      if (settled.delete(memory)) settled.set(memory, prior);
      return prior.outcome;
    }
    if (pending.size + settled.size >= MAX_REMEMBERED_KEYS) {
      const oldest = settled.keys().next().value;
      if (oldest === undefined)
        throw new CanopyOperationError({
          kind: 'resource_exhausted',
          message: 'Too many terminal transcript imports are in progress.',
          retry: { kind: 'same_idempotency_key' },
        });
      settled.delete(oldest);
    }
    const binding = { fingerprint, outcome: importTranscript(options, params) };
    pending.set(memory, binding);
    try {
      const result = await binding.outcome;
      settled.set(memory, binding);
      return result;
    } finally {
      pending.delete(memory);
    }
  };
  const module = defineRuntimeModule({
    name: DAEMON_CHAT_TERMINAL_TRANSCRIPT_MODULE,
    plane: 'core',
    definitions: {
      queries: {},
      instructions: {
        'core.chat.terminalTranscript.import':
          CORE_CHAT_TERMINAL_TRANSCRIPT_INSTRUCTION_DEFINITIONS[
            'core.chat.terminalTranscript.import'
          ],
      },
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: {
        'core.chat.terminalTranscript.import': async (params, context) => {
          refuseUnlessDesktopPeer(context.caller);
          return keyed(params);
        },
      },
      streams: {},
    },
  });
  return options.admit ? options.admit(module) : module;
}
