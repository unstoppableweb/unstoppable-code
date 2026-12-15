import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  createBotPinnedMemoryAccess,
  createCoreMemoryHandlers,
  type BotMemoryTurn,
  type BotPinnedMemoryAccess,
} from '@canopy/core-runtime/node/memory/tools-handlers';
import type { LocalMemoryScopeRequest } from '@canopy/desktop-shared/types';
import { MemoryPathNotContainedError } from '@canopy/memory-store/memory-files';
import type { BotId } from '@canopy/protocol/chat-targets';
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
import { learnFromChats } from '../memory/local/transcript-learning';
import { CHAT_LEARNING_SCHEDULER_CALLER } from '../memory/local/transcript-learning-caller';
import type { DesktopDomainAdapter } from './desktop-runtime';
import { LOCAL_DESKTOP_AUTHORITY_ID } from './desktop-runtime-identity';

export type { BotMemoryTurn };

/** What `core.memory.*` reads and writes; Electron main's store by default, tests inject one. */
export interface CoreMemoryHost {
  enabled(): Promise<boolean>;
  policy(location: {
    projectId: string;
    worktreeId: string;
  }): Promise<LocalMemoryPolicy>;
  /**
   * The Bot memory admission's host input (BOTS-25 phase 02, R8-D02). True
   * only when `chatId` is this Bot's own chat and its current turn was
   * started by the person at this computer. Absent fails closed.
   */
  isLocalPersonBotTurn?: (turn: BotMemoryTurn) => Promise<boolean>;
  /**
   * The memory of the projects a Bot is pinned to, read-only (BOTS-25 phase
   * 03, D29). Checked before and after each pinned read; without it a Bot
   * reads no project memory.
   */
  pinnedMemory?: BotPinnedMemoryAccess;
  /**
   * The Bots whose memory the person can browse on this computer: each Bot
   * the registry lists while the `bots` experiment is on, none while it is
   * off. Without it the list is empty.
   */
  memoryBots?: () => Promise<readonly BotId[]>;
  store: Pick<
    LocalMemoryStore,
    'saveNote' | 'search' | 'readFile' | 'recordUsage' | 'seedUsage'
  >;
  /** Tells open windows a scope changed. */
  changed(scope: LocalMemoryScopeRequest): void;
  /** Only the system scheduler receives core.memory.learn. */
  learnFromChats?(
    scope: LocalMemoryScopeRequest,
    signal?: AbortSignal,
  ): Promise<{ status: 'learned' | 'skipped'; notes: number }>;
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
      .then((p) => p.localMemoryEnabled),
  policy: (location) =>
    loadPolicy().then((m) => m.resolveLocalMemoryPolicy(location)),
  isLocalPersonBotTurn: (turn) =>
    import('../bots/memory-session').then((m) =>
      m.isLocalPersonBotMemoryTurn(turn),
    ),
  pinnedMemory: desktopBotPinnedMemoryAccess(),
  // No memoryBots: this host always sends core.memory.scopes.list to the
  // daemon and never reads the Bot list in process (CAN-9913 PR 7.11j).
  store: {
    saveNote: (...args) => loadMemoryStore().then((s) => s.saveNote(...args)),
    search: (...args) => loadMemoryStore().then((s) => s.search(...args)),
    readFile: (...args) => loadMemoryStore().then((s) => s.readFile(...args)),
    recordUsage: (...args) =>
      loadMemoryStore().then((s) => s.recordUsage(...args)),
    seedUsage: (...args) => loadMemoryStore().then((s) => s.seedUsage(...args)),
  },
  learnFromChats,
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

/**
 * Thin desktop dispatcher proxy for `core.memory.search`, `.entry.get`,
 * `.entry.append`, `.scopes.list` (CAN-9910 M1b), and `.chats.learn`
 * (CAN-9910 M2c).
 *
 * Production device-local calls route to `core-daemon` via
 * `daemon-memory-tools-route.ts` and `daemon-memory-chats-learn-route.ts` on
 * macOS, Linux, and Windows. Bot turns, account replicas (M3), fallback when
 * the daemon is unavailable, and test-injected hosts execute through the
 * shared portable handlers in `@canopy/core-runtime/node/memory`.
 * `core.memory.scopes.list` has no in-process fallback: only this computer's
 * windows ask, and an outage refuses as `unavailable` (CAN-9913 PR 7.11j).
 */
export function createCoreMemoryAdapter(
  host: CoreMemoryHost = desktopMemoryHost,
): DesktopDomainAdapter {
  const routeToDaemon = host === desktopMemoryHost;
  const onChanged = (scope: LocalMemoryScopeRequest): void =>
    host.changed(scope);
  const fallback = createCoreMemoryHandlers({
    policy: {
      enabled: () => host.enabled(),
      policy: (location) => host.policy(location),
      ...(host.isLocalPersonBotTurn
        ? { isLocalPersonBotTurn: host.isLocalPersonBotTurn }
        : {}),
      ...(host.pinnedMemory ? { pinnedMemory: host.pinnedMemory } : {}),
      ...(host.memoryBots ? { memoryBots: host.memoryBots } : {}),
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
  const fq = fallback.queries;
  const fi = fallback.instructions;

  return {
    queries: routeToDaemon
      ? {
          'core.memory.search': (params, context) =>
            searchMemoryInDaemon(params, context, () =>
              fq['core.memory.search'](params, context),
            ),
          'core.memory.entry.get': (params, context) =>
            getMemoryEntryInDaemon(params, context, () =>
              fq['core.memory.entry.get'](params, context),
            ),
          // Only this computer's windows ask; an outage fails closed
          // (CAN-9913 PR 7.11j), so there is no in-process read here.
          'core.memory.scopes.list': (_params, context) =>
            listMemoryScopesInDaemon(context),
        }
      : fq,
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
        const inProcess = (): Promise<{
          status: 'learned' | 'skipped';
          notes: number;
        }> =>
          host.learnFromChats
            ? host.learnFromChats(scope, context.signal)
            : Promise.resolve({ status: 'skipped', notes: 0 });
        return routeToDaemon
          ? learnFromChatsInDaemon(params, scope, context, inProcess, onChanged)
          : inProcess();
      },
      'core.memory.entry.append': routeToDaemon
        ? (params, context) =>
            appendMemoryEntryInDaemon(
              params,
              context,
              () => fi['core.memory.entry.append'](params, context),
              onChanged,
            )
        : fi['core.memory.entry.append'],
    },
  };
}
