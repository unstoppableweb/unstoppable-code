import type * as MemoryExplorer from '@canopy/memory-store/explorer';
import type * as MemoryExplorerParser from './parse-runner';
import { lstat, rm, unlink } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import type { BotId } from '@canopy/protocol/chat-targets';
import { getBotMemoryDir, getDataDir } from '../../lib/paths';
import { isErrnoException } from '../../lib/type-guards';
import { waitForMemoryWrites } from '@canopy/memory-store/edit-coordination';
import type { MemoryConsolidationStatusRead } from '@canopy/memory-store/consolidation-status';
import {
  readMemoryFile,
  readMemoryIndex,
  readRecentInboxNoteEntries,
  saveInboxNote,
  searchMemory,
  type RecentInboxNote,
} from '@canopy/memory-store/store';
import type {
  LocalMemoryConsolidationStatus,
  LocalMemoryDocument,
  LocalMemoryFileSummary,
  LocalMemoryScopeRequest,
  LocalMemorySnapshotSummary,
  MemorySource,
  SearchHit,
} from '@canopy/desktop-shared/types';
import type { BoundaryClip } from '@canopy/memory-consolidation/boundary-truncation';
import type { LocalMemoryWriteTarget } from '@canopy/memory-store/explorer';
import { assertBotMemoryScopePathContained } from '@canopy/memory-store/memory-files';
import {
  confirmDeviceLocalRouting,
  LocalMemoryReplicaUnavailableError,
  localMemoryReplicaHooks,
  localMemoryRoutingSettled,
  type LocalMemoryNoteOrigin,
} from './replica-hooks';
import {
  localMemoryScopeDir,
  resolveLocalMemoryScope,
  type ResolvedLocalMemoryScope,
} from './scope-resolver';
import {
  readUsage,
  recordBotUsageSoon,
  recordUsage,
  recordUsageSoon,
  seedEntry,
  usageEntryFor,
  type DeferredUsageKeys,
} from './usage';

export type LocalMemoryConsolidationStatusRoute = (
  inProcess: () => Promise<MemoryConsolidationStatusRead>,
) => Promise<MemoryConsolidationStatusRead>;

export interface LocalMemoryStore {
  resolve(scope: LocalMemoryScopeRequest): ResolvedLocalMemoryScope;
  saveNote(
    scope: LocalMemoryScopeRequest,
    note: {
      text: string;
      source: MemorySource;
      origin?: LocalMemoryNoteOrigin;
    },
    maySave?: () => boolean | Promise<boolean>,
  ): Promise<string>;
  search(
    scopes: readonly LocalMemoryScopeRequest[],
    query: string,
  ): Promise<SearchHit[]>;
  readFile(
    scope: LocalMemoryScopeRequest,
    fileKey: string,
  ): Promise<string | undefined>;
  readIndex(scope: LocalMemoryScopeRequest): Promise<BoundaryClip>;
  readRecentNotes(
    scope: LocalMemoryScopeRequest,
    budget?: { maxNotes?: number; maxCharsPerNote?: number },
  ): Promise<RecentInboxNote[]>;
  listDocuments(
    scope: LocalMemoryScopeRequest,
  ): Promise<LocalMemoryFileSummary[]>;
  readDocument(
    scope: LocalMemoryScopeRequest,
    fileKey: string,
  ): Promise<LocalMemoryDocument>;
  writeDocument(
    scope: LocalMemoryScopeRequest,
    request: {
      fileKey: string;
      revision: string;
      title?: string;
      body: string;
    },
  ): Promise<LocalMemoryDocument>;
  deleteDocument(
    scope: LocalMemoryScopeRequest,
    request: { fileKey: string; revision: string },
  ): Promise<void>;
  mutateItem(
    scope: LocalMemoryScopeRequest,
    request: {
      fileKey: string;
      itemId: string;
      revision: string;
      text?: string;
    },
  ): Promise<LocalMemoryDocument>;
  consolidationStatus(
    scope: LocalMemoryScopeRequest,
    route: LocalMemoryConsolidationStatusRoute,
  ): Promise<LocalMemoryConsolidationStatus>;
  listSnapshots(
    scope: LocalMemoryScopeRequest,
  ): Promise<LocalMemorySnapshotSummary[]>;
  recordUsage(
    scope: LocalMemoryScopeRequest,
    fileKeys: string[],
  ): Promise<void>;
  recordUsageSoon(
    scope: LocalMemoryScopeRequest,
    fileKeys: string[],
    deferredKeys?: DeferredUsageKeys,
  ): void;
  seedUsage(scope: LocalMemoryScopeRequest, fileKey: string): Promise<void>;
}

function loadExplorer(): Promise<typeof MemoryExplorer> {
  return import('@canopy/memory-store/explorer');
}

function loadExplorerParser(): Promise<typeof MemoryExplorerParser> {
  return import('./parse-runner');
}

function dir(scope: LocalMemoryScopeRequest): string {
  return localMemoryScopeDir(scope);
}

async function settledLocalMemoryScope(
  scope: LocalMemoryScopeRequest,
): Promise<LocalMemoryWriteTarget> {
  await localMemoryRoutingSettled();
  const target = resolveLocalMemoryScope(scope);
  if (target.location !== 'device-local') return target;
  return {
    ...target,
    beforeCommit: async (): Promise<void> => {
      await confirmDeviceLocalRouting();
      const current = resolveLocalMemoryScope(scope);
      if (
        current.dir !== target.dir ||
        current.signedInAccountId !== target.signedInAccountId
      )
        throw new LocalMemoryReplicaUnavailableError();
    },
  };
}

type BotMemoryScopeRequest = Extract<LocalMemoryScopeRequest, { scope: 'bot' }>;

async function resolveContainedBotScope(
  scope: BotMemoryScopeRequest,
): Promise<ResolvedLocalMemoryScope> {
  const target = resolveLocalMemoryScope(scope);
  await assertBotMemoryScopePathContained(target.dir);
  return target;
}

async function assertBotAdmitted(scope: BotMemoryScopeRequest): Promise<void> {
  const { assertBotMemoryAdmitted } = await import('./policy');
  await assertBotMemoryAdmitted(scope.botId);
}

async function admittedBotRead<T>(
  scope: BotMemoryScopeRequest,
  read: Promise<T>,
): Promise<T> {
  const result = await read;
  await assertBotAdmitted(scope);
  return result;
}

async function admittedBotSave(
  scope: BotMemoryScopeRequest,
  save: (maySave: () => Promise<boolean>) => Promise<string>,
  maySave?: () => boolean | Promise<boolean>,
): Promise<string> {
  let refused = false;
  const fileKey = await save(async () => {
    const { isBotMemoryAdmitted } = await import('./policy');
    if (!(await isBotMemoryAdmitted(scope.botId))) {
      refused = true;
      return false;
    }
    return maySave ? maySave() : true;
  });
  if (refused) {
    const { BotMemoryUnavailableError } = await import('./policy');
    throw new BotMemoryUnavailableError();
  }
  return fileKey;
}

async function admittedBotWriteTarget(
  scope: BotMemoryScopeRequest,
): Promise<LocalMemoryWriteTarget> {
  const target = await resolveContainedBotScope(scope);
  return {
    dir: target.dir,
    accountId: target.accountId,
    beforeCommit: () => assertBotAdmitted(scope),
  };
}

async function listWithUsage(
  scopeDir: string,
): Promise<LocalMemoryFileSummary[]> {
  const { listLocalMemoryFiles } = await loadExplorer();
  const [files, usage] = await Promise.all([
    listLocalMemoryFiles(scopeDir),
    readUsage(scopeDir).catch(() => null),
  ]);
  if (!usage || usage.trackingSince === null) return files;
  return files.map((file) => {
    const entry = usageEntryFor(usage.entries, file.fileKey);
    return { ...file, usageCount: entry?.usageCount ?? 0 };
  });
}

export const localMemoryStore: LocalMemoryStore = {
  resolve: resolveLocalMemoryScope,
  saveNote: async (scope, note, maySave) => {
    if (scope.scope === 'bot') {
      const target = await resolveContainedBotScope(scope);
      return admittedBotSave(
        scope,
        (admitted) => saveInboxNote(() => target, note, admitted),
        maySave,
      );
    }
    return saveInboxNote(() => resolveLocalMemoryScope(scope), note, maySave);
  },
  search: (scopes, query) => {
    if (!scopes.some((scope) => scope.scope === 'bot')) {
      return searchMemory(
        scopes.map((scope) => ({ scope: scope.scope, dir: dir(scope) })),
        query,
      );
    }
    const targets = scopes.map((scope) => ({
      scope,
      target: resolveLocalMemoryScope(scope),
    }));
    const botScopes = scopes.filter(
      (scope): scope is BotMemoryScopeRequest => scope.scope === 'bot',
    );
    return Promise.all(
      targets.map(async ({ scope, target }) => {
        if (scope.scope === 'bot') {
          await assertBotMemoryScopePathContained(target.dir);
        }
        return { scope: target.scope.scope, dir: target.dir };
      }),
    )
      .then((resolvedScopes) => searchMemory(resolvedScopes, query))
      .then(async (hits) => {
        for (const scope of botScopes) await assertBotAdmitted(scope);
        return hits;
      });
  },
  readFile: async (scope, fileKey) => {
    if (scope.scope === 'bot') {
      const target = await resolveContainedBotScope(scope);
      return admittedBotRead(scope, readMemoryFile(target.dir, fileKey));
    }
    return readMemoryFile(dir(scope), fileKey);
  },
  readIndex: async (scope) => {
    if (scope.scope === 'bot') {
      const target = await resolveContainedBotScope(scope);
      return admittedBotRead(scope, readMemoryIndex(target.dir));
    }
    return readMemoryIndex(dir(scope));
  },
  readRecentNotes: async (scope, budget) => {
    if (scope.scope === 'bot') {
      const target = await resolveContainedBotScope(scope);
      return admittedBotRead(
        scope,
        readRecentInboxNoteEntries(target.dir, budget),
      );
    }
    return readRecentInboxNoteEntries(dir(scope), budget);
  },
  listDocuments: async (scope) => {
    if (scope.scope === 'bot') {
      const target = await resolveContainedBotScope(scope);
      return admittedBotRead(scope, listWithUsage(target.dir));
    }
    return listWithUsage(dir(scope));
  },
  readDocument: async (scope, fileKey) => {
    const target =
      scope.scope === 'bot' ? await resolveContainedBotScope(scope) : null;
    const { readLocalMemoryDocument } = await loadExplorer();
    const { parseMemoryDocumentInWorker } = await loadExplorerParser();
    const document = readLocalMemoryDocument(
      target ?? resolveLocalMemoryScope(scope),
      fileKey,
      parseMemoryDocumentInWorker,
    );
    return scope.scope === 'bot' ? admittedBotRead(scope, document) : document;
  },
  writeDocument: async (scope, request) => {
    const target =
      scope.scope === 'bot'
        ? await admittedBotWriteTarget(scope)
        : await settledLocalMemoryScope(scope);
    const { updateLocalMemoryFile } = await loadExplorer();
    const { parseMemoryDocumentInWorker } = await loadExplorerParser();
    return updateLocalMemoryFile(
      { ...target, replicaHooks: localMemoryReplicaHooks() },
      request,
      parseMemoryDocumentInWorker,
    );
  },
  deleteDocument: async (scope, request) => {
    const target =
      scope.scope === 'bot'
        ? await admittedBotWriteTarget(scope)
        : await settledLocalMemoryScope(scope);
    const { deleteLocalMemoryFile } = await loadExplorer();
    return deleteLocalMemoryFile(
      { ...target, replicaHooks: localMemoryReplicaHooks() },
      request,
    );
  },
  mutateItem: async (scope, request) => {
    const target =
      scope.scope === 'bot'
        ? await admittedBotWriteTarget(scope)
        : await settledLocalMemoryScope(scope);
    const { mutateLocalMemoryItem } = await loadExplorer();
    const { parseMemoryDocumentInWorker } = await loadExplorerParser();
    return mutateLocalMemoryItem(
      { ...target, replicaHooks: localMemoryReplicaHooks() },
      request,
      parseMemoryDocumentInWorker,
    );
  },
  consolidationStatus: async (scope, route) => {
    const readStatus = async (
      scopeDir: string,
    ): Promise<LocalMemoryConsolidationStatus> => {
      const [
        { readMemoryConsolidationStatus },
        { isLocalMemoryConsolidationRunning, isLocalMemoryRebuildRunning },
      ] = await Promise.all([
        import('@canopy/memory-store/consolidation-status'),
        import('./consolidation-run-tracker'),
      ]);
      const status = await route(() =>
        readMemoryConsolidationStatus(scopeDir, getDataDir()),
      );
      return {
        ...status,
        running: status.running || isLocalMemoryConsolidationRunning(scopeDir),
        rebuilding: status.rebuilding || isLocalMemoryRebuildRunning(scopeDir),
      };
    };
    if (scope.scope === 'bot') {
      const target = await resolveContainedBotScope(scope);
      return admittedBotRead(scope, readStatus(target.dir));
    }
    return readStatus(dir(scope));
  },
  listSnapshots: async (scope) => {
    if (scope.scope === 'bot') {
      const target = await resolveContainedBotScope(scope);
      const { listLocalMemorySnapshots } =
        await import('@canopy/memory-store/memory-snapshots');
      return admittedBotRead(scope, listLocalMemorySnapshots(target.dir));
    }
    const { listLocalMemorySnapshots } =
      await import('@canopy/memory-store/memory-snapshots');
    return listLocalMemorySnapshots(dir(scope));
  },
  recordUsage: async (scope, fileKeys) => {
    if (scope.scope === 'bot') {
      if (!fileKeys.length) return;
      const { writeBotUsageInDaemon } =
        await import('../../lib/daemon-memory-bot-usage-route');
      return writeBotUsageInDaemon(scope, { kind: 'record', fileKeys });
    }
    return recordUsage(dir(scope), fileKeys);
  },
  recordUsageSoon: (scope, fileKeys, deferredKeys) => {
    if (scope.scope === 'bot')
      return recordBotUsageSoon(scope, fileKeys, deferredKeys);
    recordUsageSoon(dir(scope), fileKeys, deferredKeys);
  },
  seedUsage: async (scope, fileKey) => {
    if (scope.scope === 'bot') {
      const { writeBotUsageInDaemon } =
        await import('../../lib/daemon-memory-bot-usage-route');
      return writeBotUsageInDaemon(scope, { kind: 'seed', fileKey }).catch(() =>
        assertBotAdmitted(scope),
      );
    }
    return seedEntry(dir(scope), fileKey);
  },
};

export async function removeDeletedBotMemory(botId: BotId): Promise<void> {
  const key = resolve(getBotMemoryDir(botId));
  await waitForMemoryWrites(key);
  const botDataDir = dirname(key);
  try {
    if ((await lstat(botDataDir)).isSymbolicLink()) {
      await unlink(botDataDir);
      return;
    }
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return;
    throw error;
  }
  await rm(botDataDir, { recursive: true, force: true });
}
