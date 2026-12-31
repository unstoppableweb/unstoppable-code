import { realpath, stat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  CanopyOperationError,
  isDesktopPeerCaller,
  type CanopyHandlerContext,
} from '@canopy/core-runtime';
import { migrateStandaloneHistorySnapshot } from '@canopy/core-runtime/node/chat/history-archive-migration';
import { openMigratedStandaloneHistory } from '@canopy/core-runtime/node/chat/history-archive-open';
import { withHistoryWorkspaceQueue } from '@canopy/core-runtime/node/chat/history-writes';
import type { ChatScopeKey } from '@canopy/core-runtime/node/chat/state/services/chat-state-contracts';
import { ChatStateV2Backend } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-backend';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  isValidId,
  isWindowsDeviceName,
} from '@canopy/core-runtime/node/identifiers';
import type { StorageOwnershipRow } from '@canopy/core-runtime/storage';
import {
  APP_ADVISOR_PROJECT_ID,
  APP_ADVISOR_WORKTREE_ID,
  COWORK_HOME_WORKTREE_ID,
} from '@canopy/protocol/chat-targets';
import { isDaemonWorkflowChatScope } from './chat-host-events';
import { assertBundleTreeHasNoLinks } from './chat-host-ports';
import type { assertNoSymlinkChain } from './chat-host-reads';

type HistoryScope = { workspaceId: string; worktreeId: string; chatId: string };
type TranscriptReader = Pick<
  ChatStateV2Repository,
  'page' | 'blocks' | 'visual' | 'toolOutput' | 'content'
>;

export function servesHistoryScope(
  scope: Omit<HistoryScope, 'chatId'>,
  context: CanopyHandlerContext,
): boolean {
  const { workspaceId, worktreeId } = scope;
  return (
    isDesktopPeerCaller(context.caller) &&
    isValidId(workspaceId) &&
    !isWindowsDeviceName(workspaceId) &&
    !isDaemonWorkflowChatScope(workspaceId, worktreeId) &&
    worktreeId ===
      (workspaceId === APP_ADVISOR_PROJECT_ID
        ? APP_ADVISOR_WORKTREE_ID
        : COWORK_HOME_WORKTREE_ID)
  );
}

type HistoryStore = Awaited<
  ReturnType<typeof migrateStandaloneHistorySnapshot>
>;

export type AdmitHistoryWrite = <T>(
  scope: ChatScopeKey,
  run: () => Promise<T>,
) => Promise<T>;

function withoutScopeCode(error: unknown): unknown {
  if (
    !(error instanceof CanopyOperationError) ||
    !error.payload.code?.startsWith('core.chat.scope.')
  )
    return error;
  const { kind, message, retry } = error.payload;
  return new CanopyOperationError({ kind, message, retry }, error);
}

export async function openHistoryStore(options: {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly chatId: string;
  readonly present: () => Promise<boolean>;
  readonly ownershipRows?: readonly StorageOwnershipRow[] | undefined;
  readonly admitScopeWrite?: AdmitHistoryWrite | undefined;
}): Promise<HistoryStore | null> {
  const { dataRoot, workspaceId, chatId, present, ownershipRows } = options;
  if (!(await present())) return null;
  const file = join(
    dataRoot,
    'workspaces',
    workspaceId,
    'chat-history',
    chatId,
    'conversation.json',
  );
  const opened = await openMigratedStandaloneHistory(chatId, file);
  if (opened.kind === 'migrated') return opened.store;
  if (opened.kind === 'missing') return null;
  const migrate = (): Promise<HistoryStore | null> =>
    withHistoryWorkspaceQueue(dataRoot, workspaceId, async () =>
      (await present())
        ? migrateStandaloneHistorySnapshot(chatId, file, {
            writerPrincipal: 'daemon',
            ...(ownershipRows ? { ownershipRows } : {}),
          })
        : null,
    );
  if (!options.admitScopeWrite) return migrate();
  try {
    return await options.admitScopeWrite(
      { projectId: workspaceId, worktreeId: COWORK_HOME_WORKTREE_ID },
      migrate,
    );
  } catch (error) {
    throw withoutScopeCode(error);
  }
}

export function createHistoryTranscriptReader(
  dataRoot: string,
  confine: typeof assertNoSymlinkChain,
  ownershipRows: readonly StorageOwnershipRow[],
  admitScopeWrite?: AdmitHistoryWrite,
) {
  const cache = new Map<string, Promise<ChatStateV2Backend>>();
  return async (scope: HistoryScope): Promise<TranscriptReader> => {
    const backend = await historyBackend(dataRoot, scope, confine, {
      ownershipRows,
      admitScopeWrite,
      cache,
    });
    return transcriptReader(backend);
  };
}

function transcriptReader(backend: ChatStateV2Backend): TranscriptReader {
  return {
    page: (_scope, ...args) => backend.page(...args),
    blocks: backend.blocks.bind(backend),
    visual: (_scope, ...args) => backend.visual(...args),
    toolOutput: (_scope, ...args) => backend.toolOutput(...args),
    content: backend.content.bind(backend),
  };
}

export async function historyBackend(
  dataRoot: string,
  scope: HistoryScope,
  confine: typeof assertNoSymlinkChain,
  options: {
    readonly ownershipRows: readonly StorageOwnershipRow[];
    readonly admitScopeWrite?: AdmitHistoryWrite | undefined;
    readonly cache?: Map<string, Promise<ChatStateV2Backend>>;
  },
): Promise<ChatStateV2Backend> {
  const { cache, ownershipRows, admitScopeWrite } = options;
  const { workspaceId, chatId } = scope;
  if (!isValidId(chatId) || isWindowsDeviceName(chatId)) throw unavailable();
  const segments = ['workspaces', workspaceId, 'chat-history', chatId];
  const directory = join(dataRoot, ...segments);
  const realRoot = await realpath(dataRoot);
  const present = async (): Promise<boolean> => {
    if (!(await confine(dataRoot, segments, 'directory', realRoot)))
      return false;
    await assertBundleTreeHasNoLinks(directory);
    return true;
  };
  const load = async (): Promise<ChatStateV2Backend> => {
    const store = await openHistoryStore({
      dataRoot,
      workspaceId,
      chatId,
      present,
      ownershipRows,
      admitScopeWrite,
    });
    if (!store) throw unavailable();
    return new ChatStateV2Backend(store, {
      writerPrincipal: 'daemon',
      ownershipRows,
    });
  };
  if (!cache) return load();
  if (!(await present())) throw unavailable();
  const identity = await stat(directory, { bigint: true });
  const key = JSON.stringify([
    directory,
    String(identity.dev),
    String(identity.ino),
    String(identity.birthtimeNs),
  ]);
  const existing = cache.get(key);
  if (existing) cache.delete(key);
  const pending = existing ?? load();
  cache.set(key, pending);
  if (cache.size > 16) {
    const oldest = cache.keys().next();
    if (!oldest.done) cache.delete(oldest.value);
  }
  try {
    return await pending;
  } catch (error) {
    if (cache.get(key) === pending) cache.delete(key);
    throw error;
  }
}

function unavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'not_found',
    message: 'The archived chat was not found.',
    retry: { kind: 'never' },
  });
}
