import { readdir, readFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import {
  CanopyOperationError,
  defineRuntimeModule,
  isDesktopPeerCaller,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  pinChatToInheritedDefaults,
  pruneChatSelections,
  type SavedChatSelectionTab,
} from '@canopy/core-runtime/node/catalog/installed-items/saved-chat-selections';
import { createLabsChoicesBotsGate } from '@canopy/core-runtime/node/bots/labs-gate';
import { validateChatScopeIds } from '@canopy/core-runtime/node/chat/host/workspace/chat-scope-paths';
import type { ChatScopeKey } from '@canopy/core-runtime/node/chat/state/services/chat-state-contracts';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { readCommittedChatIndexes } from '@canopy/core-runtime/node/chat/storage/chat-storage-read';
import { worktreeIdForStorageKey } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import {
  CORE_CHAT_SELECTIONS_INSTRUCTION_DEFINITIONS,
  CORE_CHAT_SELECTIONS_MAX_FAILED_SCOPES,
  type CoreChatSelectionChange,
  type CoreChatSelectionsRewriteParams,
  type CoreChatSelectionsRewriteResult,
} from '@canopy/protocol/canopy-core';
import {
  APP_ADVISOR_PROJECT_ID,
  classifyChatScopeProject,
} from '@canopy/protocol/chat-targets';
import * as catalogSelection from './catalog-selection';
import { chatStorageScopeIds } from './chat-host-ports';
import {
  assertDerivedChatStorageConfined,
  assertNoSymlinkChain,
} from './chat-host-reads';
import { isRetiringWorkEntry } from './chat-host-scope';
import { daemonBotStorageAuthority } from './chat-repository-port';

type ChatMutation = Parameters<ChatStateV2Repository['transact']>[1][number];
type MetadataPatch = Extract<
  ChatMutation,
  { type: 'tab.metadata_patched' }
>['patch'];

export const DAEMON_CHAT_SELECTION_OPERATIONS = [
  'core.chat.selections.rewrite',
] as const;

const SCOPE_DELETING_CODE = 'core.chat.scope.deleting';
const SCOPE_FILE = /^([a-zA-Z0-9_-]+)\.json$/;

export interface DaemonChatSelectionRewriteOptions {
  readonly dataRoot: string;
  readonly getRepository: () => ChatStateV2Repository | undefined;
  readonly requireWriter: () => void;
  readonly admit: <T>(scope: ChatScopeKey, run: () => Promise<T>) => Promise<T>;
  readonly onError?: (error: unknown, context: string) => void;
}

const rules = (): typeof catalogSelection.DAEMON_SAVED_CHAT_SELECTION_RULES =>
  catalogSelection.DAEMON_SAVED_CHAT_SELECTION_RULES;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function changedTab<Tab extends SavedChatSelectionTab>(
  tab: Tab,
  change: CoreChatSelectionChange,
): Tab | null {
  switch (change.kind) {
    case 'pruneItem':
      return pruneChatSelections(tab, { kind: 'item', ref: change.ref });
    case 'pruneMarketplace':
      return pruneChatSelections(tab, {
        kind: 'marketplace',
        marketplaceId: change.marketplaceId,
      });
    case 'pinInheritedDefaults':
      return pinChatToInheritedDefaults(
        rules(),
        tab,
        change.previous.defaultPluginSelections,
        {
          global: change.global,
          projectTombstones: change.previous.disabledGlobalPluginSelections,
        },
      );
    case 'keepMcpServerChoices': {
      const { choices } = change;
      const pinned = pinChatToInheritedDefaults(
        rules(),
        tab,
        choices.previous.defaultPluginSelections,
        {
          global: choices.global,
          projectTombstones: choices.previous.disabledGlobalPluginSelections,
        },
      );
      return (
        catalogSelection.keepTabMcpServerChoices(pinned ?? tab, {
          serverKeys: choices.serverKeys,
          previous: choices.previous,
          next: choices.next,
          connectorScope: choices.next.connectorScope,
          global: choices.global,
        }) ?? pinned
      );
    }
  }
}

function selectionPatch(
  tab: SavedChatSelectionTab,
  next: SavedChatSelectionTab,
): MetadataPatch {
  return {
    ...(next.pluginSelections !== tab.pluginSelections && {
      pluginSelections: next.pluginSelections ?? null,
    }),
    ...(next.disabledGlobalPluginSelections !==
      tab.disabledGlobalPluginSelections && {
      disabledGlobalPluginSelections:
        next.disabledGlobalPluginSelections ?? null,
    }),
    ...(next.inheritedPluginDefaultsVersion !==
      tab.inheritedPluginDefaultsVersion && {
      inheritedPluginDefaultsVersion:
        next.inheritedPluginDefaultsVersion ?? null,
    }),
  };
}

function storedSelections(tab: unknown): SavedChatSelectionTab {
  const stored = isRecord(tab) ? tab : {};
  const version = stored.inheritedPluginDefaultsVersion;
  const tombstones = rules().normalizeTombstones(
    stored.disabledGlobalPluginSelections,
  );
  return {
    kind: stored.kind,
    pluginSelections: rules().normalize(stored.pluginSelections),
    ...(tombstones && { disabledGlobalPluginSelections: tombstones }),
    ...(typeof version === 'number' && {
      inheritedPluginDefaultsVersion: version,
    }),
  };
}

function listOf(value: unknown, field: string): unknown[] {
  const list = isRecord(value) ? value[field] : undefined;
  if (!Array.isArray(list)) throw new Error('Unexpected chat file');
  return list;
}

export function createDaemonChatSelectionRewriteModule(
  options: DaemonChatSelectionRewriteOptions,
): RuntimeModule {
  const { dataRoot } = options;
  const botsGate = createLabsChoicesBotsGate(dataRoot);

  async function scopeIds(
    segments: readonly string[],
    realRoot: string,
  ): Promise<string[]> {
    const present = (family: string): Promise<boolean> =>
      assertNoSymlinkChain(
        dataRoot,
        [...segments, family],
        'directory',
        realRoot,
      );
    const ids = new Set<string>();
    if (await present('chat-storage-manifests'))
      for (const id of await chatStorageScopeIds(join(dataRoot, ...segments)))
        ids.add(id);
    for (const family of ['chats', 'chat-archives'])
      if (await present(family))
        for (const entry of await readdir(join(dataRoot, ...segments, family), {
          withFileTypes: true,
        })) {
          const id = SCOPE_FILE.exec(entry.name)?.[1];
          if (id && entry.isFile()) ids.add(id);
        }
    return [...ids].sort();
  }

  async function mayChange(
    segments: readonly string[],
    scopeId: string,
    realRoot: string,
    change: CoreChatSelectionChange,
  ): Promise<boolean> {
    const touches = (tab: unknown): boolean =>
      changedTab(storedSelections(tab), change) !== null;
    try {
      const root = join(dataRoot, ...segments);
      const paths = {
        tabs: join(root, 'chats', `${scopeId}.json`),
        archives: join(root, 'chat-archives', `${scopeId}.json`),
        journal: join(root, 'chat-journals', `${scopeId}.jsonl`),
      };
      const held = (family: string, name: string): Promise<boolean> =>
        assertNoSymlinkChain(
          dataRoot,
          [...segments, family, name],
          'file',
          realRoot,
        );
      if (await held('chat-storage-manifests', `${scopeId}.json`)) {
        await assertNoSymlinkChain(
          dataRoot,
          [...segments, 'chat-storage-v2', scopeId],
          'directory',
          realRoot,
        );
        const committed = await readCommittedChatIndexes(paths);
        if (!committed) return true;
        return (
          committed.live.tabs.some(touches) ||
          committed.archive.archived.some(({ tab }) => touches(tab))
        );
      }
      if (await held('chat-journals', `${scopeId}.jsonl`)) return true;
      const read = async (path: string): Promise<unknown> =>
        JSON.parse(await readFile(path, 'utf8'));
      return (
        ((await held('chats', `${scopeId}.json`)) &&
          listOf(await read(paths.tabs), 'tabs').some(touches)) ||
        ((await held('chat-archives', `${scopeId}.json`)) &&
          listOf(await read(paths.archives), 'archived').some(
            (entry) => isRecord(entry) && touches(entry.tab),
          ))
      );
    } catch {
      return true;
    }
  }

  function rewriteScope(
    repository: ChatStateV2Repository,
    scope: ChatScopeKey,
    change: CoreChatSelectionChange,
  ): Promise<number | 'skipped'> {
    return options.admit(scope, async () => {
      if (
        classifyChatScopeProject(scope.projectId) === 'bot' &&
        scope.projectId !== APP_ADVISOR_PROJECT_ID &&
        (await botsGate.refreshState?.()) === 'disabled' &&
        (await daemonBotStorageAuthority(dataRoot).hasCustomBot(
          scope.projectId,
        ))
      )
        return 'skipped';
      if (await isRetiringWorkEntry(dataRoot, scope)) return 'skipped';
      await assertDerivedChatStorageConfined(dataRoot, {
        workspaceId: scope.projectId,
        worktreeId: scope.worktreeId,
      });
      await repository.getState(scope, { chatIds: [] });
      if (repository.isAbsentScope(scope)) return 'skipped';
      let changed = 0;
      await repository.transactWith(
        scope,
        (current) => {
          const mutations: ChatMutation[] = [];
          for (const tab of current.tabsFile.tabs) {
            const next = changedTab(tab, change);
            if (next)
              mutations.push({
                type: 'tab.metadata_patched',
                tabId: tab.id,
                patch: selectionPatch(tab, next),
              });
          }
          for (const entry of current.archivesFile.archived) {
            const tab = changedTab(entry.tab, change);
            if (tab)
              mutations.push({
                type: 'archive.upserted',
                entry: { ...entry, tab },
              });
          }
          changed = mutations.length;
          return mutations;
        },
        { source: 'migration' },
      );
      return changed;
    });
  }

  const rewrite = async (
    { workspaceId, change }: CoreChatSelectionsRewriteParams,
    context: CanopyHandlerContext,
  ): Promise<CoreChatSelectionsRewriteResult> => {
    if (!isDesktopPeerCaller(context.caller))
      throw new CanopyOperationError({
        kind: 'permission_denied',
        message: 'Only the launching desktop changes saved chat selections.',
        retry: { kind: 'never' },
      });
    options.requireWriter();
    const kind = classifyChatScopeProject(workspaceId);
    try {
      if (kind !== 'workspace' && kind !== 'bot') throw new Error('kind');
      validateChatScopeIds(workspaceId, 'scope');
    } catch {
      throw new CanopyOperationError({
        kind: 'invalid_argument',
        code: 'core.chat.selections.workspaceInvalid',
        message: 'This is not a project or a Bot.',
        retry: { kind: 'never' },
      });
    }
    const repository = options.getRepository();
    if (!repository)
      throw new CanopyOperationError({
        kind: 'unavailable',
        code: 'core.chat.selections.hostNotReady',
        message: 'The daemon chat state host is not ready.',
        retry: { kind: 'same_request', delayMs: 1_000 },
      });
    const segments = [
      kind === 'bot' ? 'app-workspaces' : 'workspaces',
      workspaceId,
    ];
    let realRoot: string;
    let ids: string[];
    try {
      realRoot = await realpath(dataRoot);
      ids = (await assertNoSymlinkChain(
        dataRoot,
        segments,
        'directory',
        realRoot,
      ))
        ? await scopeIds(segments, realRoot)
        : [];
    } catch (error) {
      throw new CanopyOperationError(
        {
          kind: 'failed_precondition',
          code: 'core.chat.selections.scopesUnreadable',
          message: "The project's chats could not be listed.",
          retry: { kind: 'never' },
        },
        error,
      );
    }
    let changedChats = 0;
    let skippedScopes = 0;
    const failedScopes: CoreChatSelectionsRewriteResult['failedScopes'] = [];
    for (const scopeId of ids) {
      context.signal.throwIfAborted();
      if (!(await mayChange(segments, scopeId, realRoot, change))) continue;
      try {
        const outcome = await rewriteScope(
          repository,
          {
            projectId: workspaceId,
            worktreeId: worktreeIdForStorageKey(workspaceId, scopeId),
          },
          change,
        );
        if (outcome === 'skipped') skippedScopes += 1;
        else changedChats += outcome;
      } catch (error) {
        options.onError?.(error, 'chat-selections:rewrite');
        failedScopes.push({
          scopeId,
          reason:
            error instanceof CanopyOperationError &&
            error.payload.code === SCOPE_DELETING_CODE
              ? 'deleting'
              : 'failed',
        });
      }
    }
    return {
      changedChats,
      skippedScopes,
      failedScopeCount: failedScopes.length,
      failedScopes: failedScopes.slice(
        0,
        CORE_CHAT_SELECTIONS_MAX_FAILED_SCOPES,
      ),
    };
  };

  return defineRuntimeModule({
    name: 'core.daemon.chat-selection-rewrite',
    plane: 'core',
    definitions: {
      queries: {},
      instructions: {
        'core.chat.selections.rewrite':
          CORE_CHAT_SELECTIONS_INSTRUCTION_DEFINITIONS[
            'core.chat.selections.rewrite'
          ],
      },
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: { 'core.chat.selections.rewrite': rewrite },
      streams: {},
    },
  });
}
