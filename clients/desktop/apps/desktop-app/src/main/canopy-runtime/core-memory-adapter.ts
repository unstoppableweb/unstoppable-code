import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  createBotPinnedMemoryAccess,
  createCoreMemoryHandlers,
  type BotMemoryTurn,
  type BotPinnedMemoryAccess,
} from '@canopy/core-runtime/node/memory/tools-handlers';
import type { LocalMemoryScopeRequest } from '@canopy/desktop-shared/types';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import type { CanopyWorkspaceScope } from '@canopy/protocol/canopy-core';
import { MemoryPathNotContainedError } from '@canopy/memory-store/memory-files';
import type * as BotsVisibilityModule from '../bots/visibility';
import {
  appendMemoryEntryInDaemon,
  getMemoryEntryInDaemon,
  listMemoryScopesInDaemon,
  searchMemoryInDaemon,
} from '../lib/daemon-memory-tools-route';
import { learnFromChatsInDaemon } from '../lib/daemon-memory-chats-learn-route';
import type { LocalMemoryStore } from '../memory/local/memory-store';
import type * as LocalMemoryPolicyModule from '../memory/local/policy';
import {
  BotMemoryUnavailableError,
  type LocalMemoryPolicy,
} from '../memory/local/policy';
import { LocalMemoryScopeReadOnlyError } from '../memory/local/scope-manifest';
import { canopyMemoryEnabled } from '../lib/canopy-memory-setting';
import { CHAT_LEARNING_SCHEDULER_CALLER } from '../memory/local/transcript-learning-caller';
import type { DesktopDomainAdapter } from './desktop-runtime';
import { LOCAL_DESKTOP_AUTHORITY_ID } from './desktop-runtime-identity';

export type { BotMemoryTurn };

interface CoreMemoryHost {
  enabled(): Promise<boolean>;
  policy(location: {
    projectId: string;
    worktreeId: string;
  }): Promise<LocalMemoryPolicy>;
  isLocalPersonBotTurn: (turn: BotMemoryTurn) => Promise<boolean>;
  pinnedMemory: BotPinnedMemoryAccess;
  store: Pick<
    LocalMemoryStore,
    'saveNote' | 'search' | 'readFile' | 'recordUsage' | 'seedUsage'
  >;
  changed(scope: LocalMemoryScopeRequest): void;
}

const loadPolicy = (): Promise<typeof LocalMemoryPolicyModule> =>
  import('../memory/local/policy');
const loadBotsVisibility = (): Promise<typeof BotsVisibilityModule> =>
  import('../bots/visibility');
const loadMemoryStore = (): Promise<LocalMemoryStore> =>
  import('../memory/local/memory-store').then((m) => m.localMemoryStore);

function desktopBotPinnedMemoryAccess(): BotPinnedMemoryAccess {
  return createBotPinnedMemoryAccess({
    botAdmitted: (botId) =>
      loadPolicy().then((m) => m.isBotMemoryAdmitted(botId)),
    pinnedProjectIds: (botId) =>
      loadBotsVisibility().then((m) => m.readBotPinnedProjectIds(botId)),
    projectPolicy: (projectId) =>
      loadPolicy().then((m) =>
        m.resolveLocalMemoryPolicy({ projectId, worktreeId: projectId }),
      ),
    organizationMember: (organizationId) =>
      import('../lib/app-advisor-project-agent-access').then((m) =>
        m.isCurrentOrganizationMember(organizationId),
      ),
  });
}

const desktopMemoryHost: CoreMemoryHost = {
  enabled: () =>
    import('../lib/preferences-store')
      .then((m) => m.readPreferencesFile())
      .then(canopyMemoryEnabled),
  policy: (location) =>
    loadPolicy().then((m) => m.resolveLocalMemoryPolicy(location)),
  isLocalPersonBotTurn: (turn) =>
    import('../bots/memory-session').then((m) =>
      m.isLocalPersonBotMemoryTurn(turn),
    ),
  pinnedMemory: desktopBotPinnedMemoryAccess(),
  store: {
    saveNote: (...args) => loadMemoryStore().then((s) => s.saveNote(...args)),
    search: (...args) => loadMemoryStore().then((s) => s.search(...args)),
    readFile: (...args) => loadMemoryStore().then((s) => s.readFile(...args)),
    recordUsage: (...args) =>
      loadMemoryStore().then((s) => s.recordUsage(...args)),
    seedUsage: (...args) => loadMemoryStore().then((s) => s.seedUsage(...args)),
  },
  changed: (scope) => {
    void import('../memory/local/change-events').then(
      ({ broadcastLocalMemoryChanged }) => broadcastLocalMemoryChanged(scope),
    );
  },
};

const opError = (
  kind: 'failed_precondition' | 'permission_denied' | 'invalid_argument',
  message: string,
  code?: 'core.memory.disabled',
): CanopyOperationError =>
  new CanopyOperationError({
    kind,
    ...(code ? { code } : {}),
    message,
    retry: { kind: 'never' },
  });

export function createCoreMemoryAdapter(): DesktopDomainAdapter {
  const host = desktopMemoryHost;
  const onChanged = (scope: LocalMemoryScopeRequest): void =>
    host.changed(scope);
  const botChats = createCoreMemoryHandlers({
    policy: {
      enabled: () => host.enabled(),
      policy: (location) => host.policy(location),
      isLocalPersonBotTurn: host.isLocalPersonBotTurn,
      pinnedMemory: host.pinnedMemory,
      isReadOnlyError: (error) =>
        error instanceof LocalMemoryScopeReadOnlyError,
      isBotUnavailableError: (error) =>
        error instanceof BotMemoryUnavailableError,
      isPathNotContainedError: (error) =>
        error instanceof MemoryPathNotContainedError,
    },
    store: host.store,
    trustedAuthorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    onScopeChanged: onChanged,
  });
  const isBotChat = (scope: CanopyWorkspaceScope): boolean =>
    scope.workspaceId !== undefined && isBotProjectId(scope.workspaceId);

  return {
    queries: {
      'core.memory.search': (params, context) =>
        isBotChat(params.scope)
          ? botChats.queries['core.memory.search'](params, context)
          : searchMemoryInDaemon(params, context),
      'core.memory.entry.get': (params, context) =>
        isBotChat(params.scope)
          ? botChats.queries['core.memory.entry.get'](params, context)
          : getMemoryEntryInDaemon(params, context),
      'core.memory.scopes.list': (_params, context) =>
        listMemoryScopesInDaemon(context),
    },
    instructions: {
      'core.memory.chats.learn': async (params, context) => {
        const caller = context.caller;
        const scheduler = CHAT_LEARNING_SCHEDULER_CALLER;
        if (
          (
            [
              'principalId',
              'clientInstanceId',
              'authorityId',
              'interfaceKind',
            ] as const
          ).some((k) => caller[k] !== scheduler[k])
        )
          throw opError(
            'permission_denied',
            'Chat learning is available only to the idle scheduler.',
          );
        if (!(await host.enabled()))
          throw opError(
            'failed_precondition',
            'Local memory is disabled',
            'core.memory.disabled',
          );
        if (
          (params.memory === 'workspace') !==
          (params.workspaceId !== undefined)
        )
          throw opError('invalid_argument', 'Name exactly one memory scope.');
        const scope =
          params.memory === 'workspace' && params.workspaceId !== undefined
            ? ({
                scope: 'workspace',
                workspaceId: params.workspaceId,
              } as const)
            : ({ scope: 'user' } as const);
        return learnFromChatsInDaemon(params, scope, context, onChanged);
      },
      'core.memory.entry.append': (params, context) =>
        isBotChat(params.scope)
          ? botChats.instructions['core.memory.entry.append'](params, context)
          : appendMemoryEntryInDaemon(params, context, onChanged),
    },
  };
}
