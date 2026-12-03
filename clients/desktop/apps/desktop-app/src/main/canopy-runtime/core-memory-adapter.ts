import { CHAT_LEARNING_SCHEDULER_CALLER } from '../memory/local/transcript-learning-caller';
import { CanopyOperationError } from '@canopy/core-runtime';
import { KeyedOutcomes } from '@canopy/core-runtime/node/operations';
import type {
  CanopyCallerDescriptor,
  CanopyOperationCode,
  CanopyWorkspaceScope,
  MemoryScopeKind,
  MemorySearchResult,
} from '@canopy/protocol/canopy-core';
import { isBotProjectId, type BotId } from '@canopy/protocol/chat-targets';
import type {
  LocalMemoryScopeRequest,
  SearchHit,
} from '@canopy/desktop-shared/types';
import {
  BotMemoryUnavailableError,
  type LocalMemoryPolicy,
} from '../memory/local/policy';
import {
  desktopBotPinnedMemoryAccess,
  type BotPinnedMemoryAccess,
} from '../memory/local/bot-pinned-memory';
import type { LocalMemoryStore } from '../memory/local/memory-store';
import { LocalMemoryScopeReadOnlyError } from '../memory/local/scope-manifest';
import type { DesktopDomainAdapter } from './desktop-runtime';
import { LOCAL_DESKTOP_AUTHORITY_ID } from './desktop-runtime-identity';

/**
 * One turn of a Bot's own chat, as the Bot memory admission sees it: the Bot
 * from the memory policy, the chat's project ID, and the chat the calling
 * executor names in its caller descriptor.
 */
export interface BotMemoryTurn {
  botId: BotId;
  projectId: string;
  chatId: string;
}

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
   * started by the person at this computer. A Portal, paired-viewer or bridge
   * turn, a turn whose origin is not known, and a chat of another project
   * answer false. Without this member no caller gets a Bot's memory: the
   * App Advisor chat service supplies it when Bot chats get the memory tools
   * (phase 02c).
   */
  isLocalPersonBotTurn?(turn: BotMemoryTurn): Promise<boolean>;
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
  memoryBots?(): Promise<readonly BotId[]>;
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

const desktopMemoryHost: CoreMemoryHost = {
  enabled: async () => {
    const { readPreferencesFile } = await import('../lib/preferences-store');
    return (await readPreferencesFile()).localMemoryEnabled;
  },
  policy: async (location) => {
    const { resolveLocalMemoryPolicy } = await import('../memory/local/policy');
    return resolveLocalMemoryPolicy(location);
  },
  // The App Advisor chat service's record of each Bot chat's session and
  // the origin of its current turn (BOTS-25 phase 02c).
  isLocalPersonBotTurn: async (turn) =>
    (await import('../bots/memory-session')).isLocalPersonBotMemoryTurn(turn),
  pinnedMemory: desktopBotPinnedMemoryAccess(),
  memoryBots: async () =>
    (await import('../bots/visibility')).readMemoryBotIds(),
  store: {
    saveNote: async (...args) =>
      (await import('../memory/local/memory-store')).localMemoryStore.saveNote(
        ...args,
      ),
    search: async (...args) =>
      (await import('../memory/local/memory-store')).localMemoryStore.search(
        ...args,
      ),
    readFile: async (...args) =>
      (await import('../memory/local/memory-store')).localMemoryStore.readFile(
        ...args,
      ),
    recordUsage: async (...args) =>
      (
        await import('../memory/local/memory-store')
      ).localMemoryStore.recordUsage(...args),
    seedUsage: async (...args) =>
      (await import('../memory/local/memory-store')).localMemoryStore.seedUsage(
        ...args,
      ),
  },
  learnFromChats: async (scope, signal) =>
    (await import('../memory/local/transcript-learning')).learnFromChats(
      scope,
      signal,
    ),
  changed: (scope) => {
    void import('../memory/local/change-events').then(
      ({ broadcastLocalMemoryChanged }) => broadcastLocalMemoryChanged(scope),
    );
  },
};

const refused = (
  code: CanopyOperationCode,
  message: string,
): CanopyOperationError =>
  new CanopyOperationError({
    kind: 'failed_precondition',
    code,
    message,
    retry: { kind: 'never' },
  });

const DISABLED = (): CanopyOperationError =>
  refused('core.memory.disabled', 'Local memory is disabled');
const POLICY_UNAVAILABLE = (): CanopyOperationError =>
  refused(
    'core.memory.policyUnavailable',
    'Project memory is unavailable because its configuration could not be read.',
  );
/**
 * Every Bot memory refusal: a Bot deleted, never created or unreadable in the
 * registry, the `bots` experiment off, a caller that is not the Bot's own
 * chat on a local person's turn, or any of these found again where the data
 * is returned or a save commits. One answer, so a refusal never tells the
 * causes apart (CAN-8146).
 */
const BOT_MEMORY_UNAVAILABLE = POLICY_UNAVAILABLE;
/**
 * The default Bot's answer while the `bots` experiment is off (R7-D06): its
 * memory is off, typed as the disabled refusal. A custom Bot gets
 * {@link BOT_MEMORY_UNAVAILABLE} instead. Under canopy#24 option A a session
 * that started with the memory tools keeps them after the experiment turns
 * off, and each call gets this answer.
 */
const BOT_MEMORY_OFF = (): CanopyOperationError =>
  refused(
    'core.memory.disabled',
    'Memory is off for this Bot. Do not call SaveMemory, SearchMemory or ReadMemory.',
  );
const USER_IN_PRIVATE_PROJECT = (): CanopyOperationError =>
  refused(
    'core.memory.scopeUnavailable',
    'User memory is unavailable in a private-memory project. Use workspace scope.',
  );

function chatLocation(scope: CanopyWorkspaceScope): {
  projectId: string;
  worktreeId: string;
} {
  if (scope.workspaceId === undefined || scope.worktreeId === undefined)
    throw new CanopyOperationError({
      kind: 'invalid_argument',
      message: 'Name the calling chat’s project and worktree.',
      retry: { kind: 'never' },
    });
  return { projectId: scope.workspaceId, worktreeId: scope.worktreeId };
}

type AdmittedPolicy = Exclude<LocalMemoryPolicy, { kind: 'blocked' }>;

const AGENT_ACTION_INSTANCE = 'agent-action:';

/**
 * The chat an agent-action executor names, or null for any other caller.
 * The desktop host builds this descriptor in process for the chat that runs
 * the tool call (`app-advisor/advisor-*-host.ts`); a renderer relay caller is
 * `local-desktop-renderer:<surface>` and cannot take this shape.
 */
function executorChatId(caller: CanopyCallerDescriptor): string | null {
  if (
    caller.principalId !== 'local-desktop-user' ||
    caller.interfaceKind !== 'mcp' ||
    caller.authorityId !== LOCAL_DESKTOP_AUTHORITY_ID ||
    !caller.clientInstanceId.startsWith(AGENT_ACTION_INSTANCE)
  )
    return null;
  const chatId = caller.clientInstanceId.slice(AGENT_ACTION_INSTANCE.length);
  return chatId === '' ? null : chatId;
}

/**
 * Resolves the calling chat's memory policy once for the call. A `bot`
 * policy is served only to that Bot's own chat executor on a turn the host
 * says the person at this computer started; every other caller under it
 * (renderer relay, Portal, paired viewer, bridge, the generic agent tools,
 * an executor without a known local turn) gets the Bot refusal and reads or
 * writes nothing, not even user memory. An executor of a Bot project whose
 * policy is not `bot` is refused: the default Bot, whose policy is
 * `unscoped` while the experiment is off, gets the typed memory-off answer,
 * and a custom Bot the Bot refusal. Fails
 * closed: an absent or failing host answer is not a local turn.
 */
async function admittedPolicy(
  host: CoreMemoryHost,
  scope: CanopyWorkspaceScope,
  caller: CanopyCallerDescriptor,
): Promise<AdmittedPolicy> {
  const location = chatLocation(scope);
  if (!(await host.enabled())) throw DISABLED();
  const policy = await host.policy(location);
  if (policy.kind === 'blocked') throw POLICY_UNAVAILABLE();
  const chatId = executorChatId(caller);
  if (policy.kind === 'bot') {
    if (chatId === null) throw BOT_MEMORY_UNAVAILABLE();
    let local = false;
    try {
      local =
        (await host.isLocalPersonBotTurn?.({
          botId: policy.botId,
          projectId: location.projectId,
          chatId,
        })) === true;
    } catch {
      local = false;
    }
    if (!local) throw BOT_MEMORY_UNAVAILABLE();
    return policy;
  }
  if (chatId !== null && isBotProjectId(location.projectId))
    throw policy.kind === 'unscoped'
      ? BOT_MEMORY_OFF()
      : BOT_MEMORY_UNAVAILABLE();
  return policy;
}

/** The store scope one memory kind names under a policy, or the refusal. */
function scopeFor(
  policy: AdmittedPolicy,
  memory: MemoryScopeKind,
  noProjectMessage: string,
): LocalMemoryScopeRequest {
  if (policy.kind === 'bot')
    // A Bot has no project of its own: `workspace` means its Bot scope.
    return memory === 'user'
      ? { scope: 'user' }
      : { scope: 'bot', botId: policy.botId };
  if (memory === 'bot')
    throw refused(
      'core.memory.scopeUnavailable',
      'Bot memory is available only in a Bot’s own chat.',
    );
  if (policy.kind === 'scoped' && policy.privateMemory && memory === 'user')
    throw USER_IN_PRIVATE_PROJECT();
  if (memory === 'user') return { scope: 'user' };
  if (policy.kind !== 'scoped')
    throw refused('core.memory.scopeUnavailable', noProjectMessage);
  return { scope: 'workspace', workspaceId: policy.workspaceId };
}

/**
 * One answer for every pinned-project refusal: not pinned, private memory on,
 * access to the project lost, the project gone, or the caller not a Bot. It
 * does not say which.
 */
const PINNED_PROJECT_UNAVAILABLE = (): CanopyOperationError =>
  refused(
    'core.memory.scopeUnavailable',
    'This project’s memory is not available here.',
  );

/**
 * Searches each project the Bot is pinned to, read-only, and labels each hit
 * with its project (BOTS-25 phase 03). Access is checked before each project
 * is searched and again before its hits are returned, so a pin removed,
 * private memory turned on or access lost meanwhile returns nothing from
 * that project. A project whose memory cannot be read is skipped. Records no
 * usage in the project's folder.
 */
async function pinnedSearch(
  host: CoreMemoryHost,
  botId: BotId,
  query: string,
): Promise<MemorySearchResult['hits']> {
  const access = host.pinnedMemory;
  if (access === undefined) return [];
  const results: MemorySearchResult['hits'] = [];
  for (const projectId of await access.pinnedProjects(botId)) {
    const before = await access.access(botId, projectId);
    if (before === null) continue;
    let found: SearchHit[];
    try {
      found = await host.store.search(
        [{ scope: 'workspace', workspaceId: before.workspaceId }],
        query,
      );
    } catch {
      continue;
    }
    const after = await access.access(botId, projectId);
    if (after === null || after.workspaceId !== before.workspaceId) continue;
    for (const entry of found)
      if (entry.scope === 'workspace')
        results.push({ ...hit(entry), projectId });
  }
  return results;
}

/** The store's Bot refusal (CAN-8146) as the wire's one Bot refusal. */
async function botChecked<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof BotMemoryUnavailableError)
      throw BOT_MEMORY_UNAVAILABLE();
    throw error;
  }
}

const hit = (entry: SearchHit): MemorySearchResult['hits'][number] => ({
  memory: entry.scope,
  fileKey: entry.fileKey,
  heading: entry.heading ?? null,
  // Keep the closed v1 wire shape: archive context travels with the snippet
  // through every caller, including paired web chats.
  snippet: entry.archived
    ? `[Archived; saved ${entry.savedAt ?? 'date unknown'}] ${entry.snippet}`
    : entry.snippet,
});

/**
 * `core.memory.search`, `.entry.get` and `.entry.append` on the desktop
 * dispatcher (CAN-5993), over Electron main's local memory store. Each
 * resolves the calling chat's memory policy at the boundary; reads record
 * usage, and a save broadcasts the change and seeds the note's usage.
 */
export function createCoreMemoryAdapter(
  host: CoreMemoryHost = desktopMemoryHost,
): DesktopDomainAdapter {
  // A Bot save refused when it was about to commit is not kept for its key,
  // as a refusal at admission is not: a retry is admitted again, and writes
  // once if the Bot is admitted by then.
  const botCommitRefusals = new WeakSet<object>();
  const appends = new KeyedOutcomes<{
    memory: MemoryScopeKind;
    fileKey: string;
  }>({
    reusedError: (): CanopyOperationError =>
      new CanopyOperationError({
        kind: 'conflict',
        message: 'This idempotency key was used with other parameters.',
        retry: { kind: 'never' },
      }),
    forget: (error): boolean =>
      typeof error === 'object' &&
      error !== null &&
      botCommitRefusals.has(error),
  });
  return {
    queries: {
      'core.memory.search': async (params, context) => {
        const policy = await admittedPolicy(host, params.scope, context.caller);
        const userScope: LocalMemoryScopeRequest = { scope: 'user' };
        // A Bot's chat searches its own Bot scope first, then user memory.
        const ownScope: LocalMemoryScopeRequest | null =
          policy.kind === 'scoped'
            ? { scope: 'workspace', workspaceId: policy.workspaceId }
            : policy.kind === 'bot'
              ? { scope: 'bot', botId: policy.botId }
              : null;
        const scopes: LocalMemoryScopeRequest[] = [];
        if (policy.kind === 'bot' && ownScope !== null) scopes.push(ownScope);
        if (!(policy.kind === 'scoped' && policy.privateMemory))
          scopes.push(userScope);
        if (policy.kind === 'scoped' && ownScope !== null)
          scopes.push(ownScope);
        // The store checks a Bot scope's admission again before it returns.
        const hits = await botChecked(() =>
          host.store.search(scopes, params.query),
        );
        const keys = (memory: MemoryScopeKind): string[] =>
          Array.from(
            new Set(
              hits
                .filter((entry) => entry.scope === memory)
                .map((entry) => entry.fileKey),
            ),
          );
        const userKeys = keys('user');
        const ownKeys = ownScope === null ? [] : keys(ownScope.scope);
        await Promise.all([
          ...(userKeys.length > 0
            ? [host.store.recordUsage(userScope, userKeys)]
            : []),
          ...(ownScope !== null && ownKeys.length > 0
            ? [host.store.recordUsage(ownScope, ownKeys)]
            : []),
        ]);
        // Then the projects the Bot is pinned to, after its own memory.
        const pinned =
          policy.kind === 'bot'
            ? await pinnedSearch(host, policy.botId, params.query)
            : [];
        return { hits: [...hits.map(hit), ...pinned] };
      },
      'core.memory.entry.get': async (params, context) => {
        const policy = await admittedPolicy(host, params.scope, context.caller);
        if (params.projectId !== undefined) {
          // A pinned project's memory: a Bot only, project memory only, and
          // read-only. Access is checked before the read and again before
          // the content is returned; the read records no usage.
          const access = host.pinnedMemory;
          if (
            policy.kind !== 'bot' ||
            params.memory !== 'workspace' ||
            access === undefined
          )
            throw PINNED_PROJECT_UNAVAILABLE();
          const before = await access.access(policy.botId, params.projectId);
          if (before === null) throw PINNED_PROJECT_UNAVAILABLE();
          const content = await host.store.readFile(
            { scope: 'workspace', workspaceId: before.workspaceId },
            params.fileKey,
          );
          const after = await access.access(policy.botId, params.projectId);
          if (after === null || after.workspaceId !== before.workspaceId)
            throw PINNED_PROJECT_UNAVAILABLE();
          if (content === undefined)
            throw new CanopyOperationError({
              kind: 'not_found',
              code: 'core.memory.entry.notFound',
              message: `Local memory file not found: [project ${params.projectId}] ${params.fileKey}.`,
              retry: { kind: 'never' },
            });
          return { memory: 'workspace', fileKey: params.fileKey, content };
        }
        const scope = scopeFor(
          policy,
          params.memory,
          'Project memory is not available in this session because no project is selected.',
        );
        // The store checks a Bot scope's admission again before it returns.
        const content = await botChecked(() =>
          host.store.readFile(scope, params.fileKey),
        );
        if (content === undefined)
          throw new CanopyOperationError({
            kind: 'not_found',
            code: 'core.memory.entry.notFound',
            message: `Local memory file not found: [${params.memory}] ${params.fileKey}.`,
            retry: { kind: 'never' },
          });
        await host.store.recordUsage(scope, [params.fileKey]);
        return { memory: params.memory, fileKey: params.fileKey, content };
      },
      'core.memory.scopes.list': async (_params, context) => {
        // For the memory Explorer, never an agent tool.
        if (executorChatId(context.caller) !== null)
          throw new CanopyOperationError({
            kind: 'permission_denied',
            message: 'The memory scope list is not available to agents.',
            retry: { kind: 'never' },
          });
        if (host.memoryBots === undefined) return { botIds: [] };
        try {
          return { botIds: [...(await host.memoryBots())] };
        } catch {
          throw POLICY_UNAVAILABLE();
        }
      },
    },
    instructions: {
      'core.memory.chats.learn': async (params, context) => {
        const caller = context.caller;
        const scheduler = CHAT_LEARNING_SCHEDULER_CALLER;
        if (
          caller.principalId !== scheduler.principalId ||
          caller.clientInstanceId !== scheduler.clientInstanceId ||
          caller.authorityId !== scheduler.authorityId ||
          caller.interfaceKind !== scheduler.interfaceKind
        )
          throw new CanopyOperationError({
            kind: 'permission_denied',
            message: 'Chat learning is available only to the idle scheduler.',
            retry: { kind: 'never' },
          });
        if (!(await host.enabled())) throw DISABLED();
        if (
          (params.memory === 'workspace') !==
          (params.workspaceId !== undefined)
        )
          throw new CanopyOperationError({
            kind: 'invalid_argument',
            message: 'Name exactly one memory scope.',
            retry: { kind: 'never' },
          });
        const scope: LocalMemoryScopeRequest =
          params.memory === 'workspace' && params.workspaceId !== undefined
            ? { scope: 'workspace', workspaceId: params.workspaceId }
            : { scope: 'user' };
        return host.learnFromChats
          ? host.learnFromChats(scope, context.signal)
          : { status: 'skipped', notes: 0 };
      },
      'core.memory.entry.append': async (params, context) => {
        // A Bot project's admission runs before a saved outcome is replayed,
        // so a retry after the Bot is deleted or Bots is turned off is
        // refused and writes nothing (R4-D04). Other projects keep resolving
        // inside the keyed run, as before.
        const botAdmission = isBotProjectId(params.scope.workspaceId ?? '')
          ? await admittedPolicy(host, params.scope, context.caller)
          : null;
        return appends.run(context, params, async () => {
          const policy =
            botAdmission ??
            (await admittedPolicy(host, params.scope, context.caller));
          const scope = scopeFor(
            policy,
            params.memory,
            'Project memory is not available in this session because no project is selected; save with scope "user" instead.',
          );
          let fileKey: string;
          try {
            // A Bot scope's save checks admission again under the scope's
            // write lock before it commits (CAN-8146).
            fileKey = await host.store.saveNote(scope, {
              text: params.content,
              source: params.source,
              // Where the note was saved (design §10.4): a synced replica
              // records it, so an organization that keeps its work off the
              // cloud can.
              ...(policy.kind === 'scoped' && policy.owner !== undefined
                ? {
                    origin: {
                      organizationId: policy.owner.organizationId.toLowerCase(),
                      projectId: policy.owner.projectId.toLowerCase(),
                    },
                  }
                : {}),
            });
          } catch (error) {
            if (error instanceof LocalMemoryScopeReadOnlyError)
              throw refused('core.memory.scopeReadOnly', error.message);
            if (error instanceof BotMemoryUnavailableError) {
              const refusal = BOT_MEMORY_UNAVAILABLE();
              botCommitRefusals.add(refusal);
              throw refusal;
            }
            throw error;
          }
          if (!fileKey)
            throw new CanopyOperationError({
              kind: 'internal',
              message: 'The memory note could not be written.',
              retry: { kind: 'never' },
            });
          host.changed(scope);
          await host.store.seedUsage(scope, fileKey);
          return { memory: params.memory, fileKey };
        });
      },
    },
  };
}
