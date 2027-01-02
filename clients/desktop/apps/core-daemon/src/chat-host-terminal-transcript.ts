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
  CORE_CHAT_TERMINAL_TRANSCRIPT_TURN_WINDOW_REVISION,
  type CoreChatTerminalTranscriptImportParams,
  type CoreChatTerminalTranscriptImportResult,
  type CoreChatTerminalTranscriptMessage,
} from '@canopy/protocol/canopy-core';
import { stableStringify } from '@canopy/protocol/plans';
import type { DaemonChatFileRoots } from './chat-host-file-roots';

type TabMutations = ReturnType<
  NonNullable<
    NonNullable<
      Parameters<ChatStateV2Repository['replaceCompatibilityTabs']>[2]
    >['additionalTabMutations']
  >
>;

export const DAEMON_CHAT_TERMINAL_TRANSCRIPT_MODULE =
  'core.daemon.chat-terminal-transcript';

export const DAEMON_CHAT_TERMINAL_TRANSCRIPT_OPERATIONS: readonly string[] = [
  'core.chat.terminalTranscript.import',
];

export interface DaemonChatTerminalTranscriptModuleOptions {
  readonly getRepository: () => ChatStateV2Repository | undefined;
  readonly fileRoots?: DaemonChatFileRoots;
  readonly admit?: (module: RuntimeModule) => RuntimeModule;
  readonly maxResultRoots?: number;
  readonly now?: () => number;
}

type Scope = { readonly projectId: string; readonly worktreeId: string };

const MAX_REMEMBERED_KEYS = 512;

const MAX_IMPORT_ATTEMPTS = 3;

class StaleTranscriptSnapshotError extends CanopyOperationError {
  constructor() {
    super({
      kind: 'conflict',
      message: 'Chat state changed during transcript import.',
      retry: { kind: 'same_idempotency_key' },
    });
  }
}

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
    ...(params.turnWindow ? { turnWindow: params.turnWindow } : {}),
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
          params.turnWindow,
        )
      : undefined;
  const turnDiff: TurnDiffData | undefined = params.turnDiff;
  const turnDiffs =
    turnDiff && turnDiffUserMessageId
      ? { [turnDiffUserMessageId]: turnDiff }
      : undefined;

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
  const settledLedger = next.inputDelivery;
  const snapshot = correlationFingerprint(tab);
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
  if (!reachedTab && !(await repository.hasMutation(scope, mutationId)))
    return { outcome: 'tabMissing', ...result };
  return { outcome: 'applied', ...result };
}

function correlationFingerprint(tab: PersistedChatTab): string {
  const ledger = tab.inputDelivery;
  const transcript = tab.transcript;
  return JSON.stringify([
    [
      tab.title,
      tab.customTitle ?? null,
      tab.description ?? null,
      tab.automaticTitleState ?? null,
    ],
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

export function createDaemonChatTerminalTranscriptModule(
  options: DaemonChatTerminalTranscriptModuleOptions,
): RuntimeModule {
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
    schemaRevisions: {
      'core.chat.terminalTranscript.import':
        CORE_CHAT_TERMINAL_TRANSCRIPT_TURN_WINDOW_REVISION,
    },
  });
  return options.admit ? options.admit(module) : module;
}
