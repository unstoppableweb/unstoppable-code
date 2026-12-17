import { existsSync, watch, type FSWatcher } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import type {
  CanopyCallerDescriptor,
  CanopyOperationCode,
  CanopyWorkspaceScope,
  ExplorerMemoryTarget,
  MemoryEntryAppendParams,
  MemoryEntryGetResult,
  MemoryScopeEventsItem,
  MemoryScopeKind,
  MemoryScopesListResult,
  MemorySearchResult,
} from '@canopy/protocol/canopy-core';
import { isBotProjectId, type BotId } from '@canopy/protocol/chat-targets';
import { CanopyOperationError } from '../../runtime/errors';
import type { CanopyHandlerContext } from '../../runtime/types';
import { KeyedOutcomes } from '../operations/keyed-outcomes';

/** Whose memory: the user's own, one named workspace, or one Bot. */
export type LocalMemoryScopeRequest = ExplorerMemoryTarget;

export type LocalMemoryPolicy =
  | { kind: 'unscoped' }
  /**
   * A Bot's chat: its own Bot scope, resolved from the calling chat's
   * project ID (never from a tool argument).
   */
  | { kind: 'bot'; botId: BotId }
  | { kind: 'blocked'; workspaceId: string }
  | {
      kind: 'scoped';
      workspaceId: string;
      privateMemory: boolean;
      /** The organization project the workspace belongs to, when it has one. */
      owner?: { organizationId: string; projectId: string };
    };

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

export interface MemoryNoteSource {
  provider: string;
  chatId: string;
  sessionId?: string;
}

export interface MemoryNoteOrigin {
  projectId?: string;
  organizationId?: string;
}

export interface MemoryNoteInput {
  text: string;
  source: MemoryNoteSource;
  origin?: MemoryNoteOrigin;
}

export interface MemorySearchHit {
  fileKey: string;
  scope: MemoryScopeKind;
  heading?: string;
  snippet: string;
  archived?: boolean;
  savedAt?: string;
}

/**
 * Bot memory is not admitted: the Bot was deleted, never existed, its
 * registry cannot be read, or the `bots` experiment is off. One answer for
 * every case, so a refusal never says whether a Bot exists (CAN-8146).
 */
export class BotMemoryUnavailableError extends Error {
  constructor() {
    super('Choose a memory workspace.');
    this.name = 'BotMemoryUnavailableError';
  }
}

/** The project memory one pinned read may use, checked at that read. */
export interface BotPinnedMemoryProject {
  projectId: string;
  workspaceId: string;
}

export interface BotPinnedMemoryAccess {
  /** The Bot's pinned project IDs in pin order, none when not admitted. */
  pinnedProjects(botId: BotId): Promise<readonly string[]>;
  /**
   * The project's memory when the Bot may read it now, or null. Every check
   * runs on every call, and any failure is null (fail closed).
   */
  access(
    botId: BotId,
    projectId: string,
  ): Promise<BotPinnedMemoryProject | null>;
}

/** Storage operations injected into the portable `core.memory.*` handlers. */
/** `accountId`: the request's `replicaAccountId` (revision 2, CAN-9910). */
export interface CoreMemoryStorePort {
  saveNote(
    scope: LocalMemoryScopeRequest,
    note: MemoryNoteInput,
    maySave?: () => boolean | Promise<boolean>,
    accountId?: string,
    routing?: number,
  ): Promise<string>;
  search(
    scopes: readonly LocalMemoryScopeRequest[],
    query: string,
    accountId?: string,
  ): Promise<MemorySearchHit[]>;
  readFile(
    scope: LocalMemoryScopeRequest,
    fileKey: string,
    accountId?: string,
  ): Promise<string | undefined>;
  recordUsage(
    scope: LocalMemoryScopeRequest,
    fileKeys: string[],
    accountId?: string,
    routing?: number,
  ): Promise<void>;
  seedUsage(
    scope: LocalMemoryScopeRequest,
    fileKey: string,
    accountId?: string,
    routing?: number,
  ): Promise<void>;
  /**
   * Refuses (throws) once `accountId` is no longer the signed-in account, or
   * replica routing changed since `routing` ({@link routingMark}).
   */
  confirmAccount?(accountId: string, routing?: number): Promise<void>;
  /** The replica routing version a named read starts under. */
  routingMark?(): number;
}

/** Policy and admission answers injected into the portable `core.memory.*` handlers. */
export interface CoreMemoryPolicyPort {
  enabled(): Promise<boolean>;
  policy(location: {
    projectId: string;
    worktreeId: string;
  }): Promise<LocalMemoryPolicy>;
  isLocalPersonBotTurn?(turn: BotMemoryTurn): Promise<boolean>;
  pinnedMemory?: BotPinnedMemoryAccess;
  memoryBots?(): Promise<readonly BotId[]>;
  isReadOnlyError?(error: unknown): boolean;
  isBotUnavailableError?(error: unknown): boolean;
  isPathNotContainedError?(error: unknown): boolean;
}

export function localMemoryScopeKey(scope: LocalMemoryScopeRequest): string {
  switch (scope.scope) {
    case 'user':
      return 'user';
    case 'workspace':
      return `workspace:${scope.workspaceId}`;
    case 'bot':
      return `bot:${scope.botId}`;
  }
}

/**
 * What a Bot's pinned-project memory read checks, each answered now (BOTS-25
 * phase 03, D29, R3-D08).
 */
export interface BotPinnedMemoryDependencies {
  /** The memory policy admits the Bot's own memory: Bots on, Bot not deleted. */
  botAdmitted(botId: BotId): Promise<boolean>;
  /** The Bot's pins to saved local projects, from the Bot registry snapshot. */
  pinnedProjectIds(botId: BotId): Promise<readonly string[]>;
  /** The project's own memory policy, as its chats resolve it. */
  projectPolicy(projectId: string): Promise<LocalMemoryPolicy>;
  /** The signed-in account belongs to the organization now. */
  organizationMember(organizationId: string): Promise<boolean>;
}

/**
 * A Bot reads the memory of a project it is pinned to, read-only, when all of
 * these hold at the read: the Bot's own memory is admitted, the pin is still
 * there, the project's memory policy is `scoped` with private memory off, and
 * for an organization project the account still belongs to the organization.
 */
export function createBotPinnedMemoryAccess(
  dependencies: BotPinnedMemoryDependencies,
): BotPinnedMemoryAccess {
  async function pinnedProjects(botId: BotId): Promise<readonly string[]> {
    try {
      if (!(await dependencies.botAdmitted(botId))) return [];
      const ids = await dependencies.pinnedProjectIds(botId);
      return Array.from(new Set(ids)).filter((id) => !isBotProjectId(id));
    } catch {
      return [];
    }
  }

  async function access(
    botId: BotId,
    projectId: string,
  ): Promise<BotPinnedMemoryProject | null> {
    try {
      if (isBotProjectId(projectId)) return null;
      if (!(await dependencies.botAdmitted(botId))) return null;
      if (!(await dependencies.pinnedProjectIds(botId)).includes(projectId))
        return null;
      const policy = await dependencies.projectPolicy(projectId);
      if (
        policy.kind !== 'scoped' ||
        policy.privateMemory ||
        policy.workspaceId !== projectId
      )
        return null;
      if (
        policy.owner !== undefined &&
        !(await dependencies.organizationMember(policy.owner.organizationId))
      )
        return null;
      return { projectId, workspaceId: policy.workspaceId };
    } catch {
      return null;
    }
  }

  return { pinnedProjects, access };
}

export interface CoreMemoryHandlersOptions {
  readonly policy: CoreMemoryPolicyPort;
  readonly store: CoreMemoryStorePort;
  /** The local authority ID accepted for `agent-action:<chatId>` callers. */
  readonly trustedAuthorityId: string;
  /** Called after a note is appended so open windows / streams learn of the change. */
  readonly onScopeChanged?: (scope: LocalMemoryScopeRequest) => void;
}

export interface CoreMemoryHandlers {
  readonly queries: {
    'core.memory.search': (
      params: {
        scope: CanopyWorkspaceScope;
        query: string;
        replicaAccountId?: string | undefined;
      },
      context: CanopyHandlerContext,
    ) => Promise<MemorySearchResult>;
    'core.memory.entry.get': (
      params: {
        scope: CanopyWorkspaceScope;
        memory: MemoryScopeKind;
        projectId?: string;
        fileKey: string;
        replicaAccountId?: string | undefined;
      },
      context: CanopyHandlerContext,
    ) => Promise<MemoryEntryGetResult>;
    'core.memory.scopes.list': (
      params: Record<string, unknown>,
      context: CanopyHandlerContext,
    ) => Promise<MemoryScopesListResult>;
  };
  readonly instructions: {
    'core.memory.entry.append': (
      params: MemoryEntryAppendParams,
      context: CanopyHandlerContext,
    ) => Promise<{ memory: MemoryScopeKind; fileKey: string }>;
  };
}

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
 * Every Bot memory refusal shares one answer so a refusal never tells causes
 * apart (CAN-8146).
 */
const BOT_MEMORY_UNAVAILABLE = POLICY_UNAVAILABLE;

/** The default Bot's answer while the `bots` experiment is off (R7-D06). */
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

const PINNED_PROJECT_UNAVAILABLE = (): CanopyOperationError =>
  refused(
    'core.memory.scopeUnavailable',
    'This project’s memory is not available here.',
  );

const AGENT_ACTION_INSTANCE = 'agent-action:';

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

/**
 * The chat an agent-action executor names, or null for any other caller.
 */
export function memoryExecutorChatId(
  caller: CanopyCallerDescriptor,
  trustedAuthorityId: string,
): string | null {
  if (
    caller.principalId !== 'local-desktop-user' ||
    caller.interfaceKind !== 'mcp' ||
    caller.authorityId !== trustedAuthorityId ||
    !caller.clientInstanceId.startsWith(AGENT_ACTION_INSTANCE)
  )
    return null;
  const chatId = caller.clientInstanceId.slice(AGENT_ACTION_INSTANCE.length);
  return chatId === '' ? null : chatId;
}

async function admittedPolicy(
  policyPort: CoreMemoryPolicyPort,
  scope: CanopyWorkspaceScope,
  caller: CanopyCallerDescriptor,
  trustedAuthorityId: string,
): Promise<AdmittedPolicy> {
  const location = chatLocation(scope);
  if (!(await policyPort.enabled())) throw DISABLED();
  const policy = await policyPort.policy(location);
  if (policy.kind === 'blocked') throw POLICY_UNAVAILABLE();
  const chatId = memoryExecutorChatId(caller, trustedAuthorityId);
  if (policy.kind === 'bot') {
    if (chatId === null) throw BOT_MEMORY_UNAVAILABLE();
    let local = false;
    try {
      local =
        (await policyPort.isLocalPersonBotTurn?.({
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

function scopeFor(
  policy: AdmittedPolicy,
  memory: MemoryScopeKind,
  noProjectMessage: string,
): LocalMemoryScopeRequest {
  if (policy.kind === 'bot')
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

const wireHit = (
  entry: MemorySearchHit,
): MemorySearchResult['hits'][number] => ({
  memory: entry.scope,
  fileKey: entry.fileKey,
  heading: entry.heading ?? null,
  snippet: entry.archived
    ? `[Archived; saved ${entry.savedAt ?? 'date unknown'}] ${entry.snippet}`
    : entry.snippet,
});

async function pinnedSearch(
  policyPort: CoreMemoryPolicyPort,
  store: CoreMemoryStorePort,
  botId: BotId,
  query: string,
): Promise<MemorySearchResult['hits']> {
  const access = policyPort.pinnedMemory;
  if (access === undefined) return [];
  const results: MemorySearchResult['hits'] = [];
  for (const projectId of await access.pinnedProjects(botId)) {
    const before = await access.access(botId, projectId);
    if (before === null) continue;
    let found: MemorySearchHit[];
    try {
      found = await store.search(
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
        results.push({ ...wireHit(entry), projectId });
  }
  return results;
}

/**
 * Portable `core.memory.search`, `core.memory.entry.get`,
 * `core.memory.scopes.list`, and `core.memory.entry.append` handlers
 * (CAN-9910 M1b), shared by `core-daemon` and Electron main's fallback path.
 */
export function createCoreMemoryHandlers(
  options: CoreMemoryHandlersOptions,
): CoreMemoryHandlers {
  const { policy: policyPort, store, trustedAuthorityId } = options;
  const isBotUnavailable = (error: unknown): boolean =>
    error instanceof BotMemoryUnavailableError ||
    policyPort.isBotUnavailableError?.(error) === true;
  const isPathNotContained = (error: unknown): boolean =>
    policyPort.isPathNotContainedError?.(error) === true ||
    (error instanceof Error && error.name === 'MemoryPathNotContainedError');

  async function botChecked<T>(
    run: () => Promise<T>,
    isBotScope: boolean,
  ): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (isBotUnavailable(error)) throw BOT_MEMORY_UNAVAILABLE();
      if (isBotScope && isPathNotContained(error))
        throw BOT_MEMORY_UNAVAILABLE();
      throw error;
    }
  }

  // A Bot save refused when it was about to commit is not kept for its key,
  // as a refusal at admission is not: a retry is admitted again, and writes
  // once if the Bot is admitted by then. Nor is a named save's refusal.
  const botCommitRefusals = new WeakSet<object>();
  // A named call (`replicaAccountId`) needs a store that confirms the
  // account: refused up front elsewhere, rechecked before it answers.
  const confirmNamed = async (
    accountId: string | undefined,
    routing?: number,
  ): Promise<void> => {
    if (accountId === undefined) return;
    if (!store.confirmAccount)
      throw new CanopyOperationError({
        kind: 'capability_unavailable',
        message: 'This host cannot serve a named memory account.',
        retry: { kind: 'never' },
      });
    await store.confirmAccount(accountId, routing);
  };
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
        const routing = store.routingMark?.(); // before policy; named only
        await confirmNamed(params.replicaAccountId, routing);
        const policy = await admittedPolicy(
          policyPort,
          params.scope,
          context.caller,
          trustedAuthorityId,
        );
        const userScope: LocalMemoryScopeRequest = { scope: 'user' };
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
        const use = (
          scope: LocalMemoryScopeRequest,
          keys: string[],
        ): Promise<void> =>
          store.recordUsage(scope, keys, params.replicaAccountId, routing);
        const hits = await botChecked(
          () => store.search(scopes, params.query, params.replicaAccountId),
          policy.kind === 'bot',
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
          ...(userKeys.length > 0 ? [use(userScope, userKeys)] : []),
          ...(ownScope !== null && ownKeys.length > 0
            ? [
                botChecked(
                  () => use(ownScope, ownKeys),
                  ownScope.scope === 'bot',
                ),
              ]
            : []),
        ]);
        const pinned =
          policy.kind === 'bot'
            ? await pinnedSearch(policyPort, store, policy.botId, params.query)
            : [];
        // A named read answers only if still confirmed after every await.
        await confirmNamed(params.replicaAccountId, routing);
        return { hits: [...hits.map(wireHit), ...pinned] };
      },

      'core.memory.entry.get': async (params, context) => {
        const routing = store.routingMark?.(); // before policy; named only
        await confirmNamed(params.replicaAccountId, routing);
        const policy = await admittedPolicy(
          policyPort,
          params.scope,
          context.caller,
          trustedAuthorityId,
        );
        if (params.projectId !== undefined) {
          const access = policyPort.pinnedMemory;
          if (
            policy.kind !== 'bot' ||
            params.memory !== 'workspace' ||
            access === undefined
          )
            throw PINNED_PROJECT_UNAVAILABLE();
          const before = await access.access(policy.botId, params.projectId);
          if (before === null) throw PINNED_PROJECT_UNAVAILABLE();
          const content = await store.readFile(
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
        let content: string | undefined;
        try {
          content = await botChecked(
            () =>
              store.readFile(scope, params.fileKey, params.replicaAccountId),
            scope.scope === 'bot',
          );
        } catch (error) {
          if (scope.scope !== 'bot' && isPathNotContained(error)) {
            content = undefined;
          } else {
            throw error;
          }
        }
        if (content === undefined) {
          // A miss answers a signed-out account as a hit would.
          await confirmNamed(params.replicaAccountId, routing);
          throw new CanopyOperationError({
            kind: 'not_found',
            code: 'core.memory.entry.notFound',
            message: `Local memory file not found: [${params.memory}] ${params.fileKey}.`,
            retry: { kind: 'never' },
          });
        }
        await botChecked(
          () =>
            store.recordUsage(
              scope,
              [params.fileKey],
              params.replicaAccountId,
              routing,
            ),
          scope.scope === 'bot',
        );
        await confirmNamed(params.replicaAccountId, routing);
        return { memory: params.memory, fileKey: params.fileKey, content };
      },

      'core.memory.scopes.list': async (_params, context) => {
        if (memoryExecutorChatId(context.caller, trustedAuthorityId) !== null)
          throw new CanopyOperationError({
            kind: 'permission_denied',
            message: 'The memory scope list is not available to agents.',
            retry: { kind: 'never' },
          });
        if (policyPort.memoryBots === undefined) return { botIds: [] };
        try {
          return { botIds: [...(await policyPort.memoryBots())] };
        } catch {
          throw POLICY_UNAVAILABLE();
        }
      },
    },

    instructions: {
      'core.memory.entry.append': async (params, context) => {
        const routing = store.routingMark?.(); // named: saved, seeded under it
        await confirmNamed(params.replicaAccountId, routing);
        const botAdmission = isBotProjectId(params.scope.workspaceId ?? '')
          ? await admittedPolicy(
              policyPort,
              params.scope,
              context.caller,
              trustedAuthorityId,
            )
          : null;
        const outcome = await appends.run(context, params, async () => {
          const policy =
            botAdmission ??
            (await admittedPolicy(
              policyPort,
              params.scope,
              context.caller,
              trustedAuthorityId,
            ));
          const scope = scopeFor(
            policy,
            params.memory,
            'Project memory is not available in this session because no project is selected; save with scope "user" instead.',
          );
          let fileKey: string;
          try {
            fileKey = await store.saveNote(
              scope,
              {
                text: params.content,
                source: params.source,
                ...(policy.kind === 'scoped' && policy.owner !== undefined
                  ? {
                      origin: {
                        organizationId:
                          policy.owner.organizationId.toLowerCase(),
                        projectId: policy.owner.projectId.toLowerCase(),
                      },
                    }
                  : {}),
              },
              undefined,
              params.replicaAccountId,
              routing,
            );
          } catch (error) {
            if (policyPort.isReadOnlyError?.(error) === true) {
              const message =
                error instanceof Error
                  ? error.message
                  : 'This memory scope is read-only.';
              throw refused('core.memory.scopeReadOnly', message);
            }
            if (
              isBotUnavailable(error) ||
              (scope.scope === 'bot' && isPathNotContained(error))
            ) {
              const refusal = BOT_MEMORY_UNAVAILABLE();
              botCommitRefusals.add(refusal);
              throw refusal;
            }
            if (params.replicaAccountId !== undefined && error instanceof Error)
              botCommitRefusals.add(error);
            throw error;
          }
          if (!fileKey)
            throw new CanopyOperationError({
              kind: 'internal',
              message: 'The memory note could not be written.',
              retry: { kind: 'never' },
            });
          options.onScopeChanged?.(scope);
          await botChecked(
            () =>
              store.seedUsage(scope, fileKey, params.replicaAccountId, routing),
            scope.scope === 'bot',
          );
          return { memory: params.memory, fileKey };
        });
        // A replayed (cached) save answers a signed-out account as a new one.
        await confirmNamed(params.replicaAccountId, routing);
        return outcome;
      },
    },
  };
}

/** Trailing debounce collapsing internal writes and OS fs.watch bursts. */
export const MEMORY_SCOPE_WATCH_DEBOUNCE_MS = 300;
/** Backoff for re-establishing a watcher that errored: 1 s doubling to 30 s. */
export const MEMORY_SCOPE_WATCH_RETRY_MIN_MS = 1_000;
export const MEMORY_SCOPE_WATCH_RETRY_MAX_MS = 30_000;

export type MemoryScopeWatchListener = (item: MemoryScopeEventsItem) => void;

export interface MemoryScopeWatchRegistryOptions {
  readonly scopeDir: (target: LocalMemoryScopeRequest) => string;
  readonly assertBotScopeContained?: (scopeDir: string) => Promise<void>;
  readonly isBotScopeEnabled?: () => boolean;
  readonly isBotScopeAdmitted?: (botId: BotId) => Promise<boolean>;
  /** True on case-sensitive filesystems (Linux); injected from PlatformServices. */
  readonly caseSensitivePaths?: boolean;
  readonly debounceMs?: number;
  readonly retryMinMs?: number;
  readonly retryMaxMs?: number;
  readonly onWarn?: (
    message: string,
    details?: Record<string, unknown>,
  ) => void;
  readonly watch?: typeof watch;
  readonly existsSync?: typeof existsSync;
}

export interface MemoryScopeWatchRegistry {
  watchScope(
    target: LocalMemoryScopeRequest,
    listener: MemoryScopeWatchListener,
    onDropped?: () => void,
  ): Promise<() => void>;
  notifyChanged(target: LocalMemoryScopeRequest): void;
  /**
   * Re-resolves each watched user and project scope's folder: a moved scope
   * is rewatched at its new folder and announced as changed. One that cannot
   * resolve now keeps its subscribers with its folder watch suspended, and is
   * reopened and announced once it resolves, even to the same folder. Bot
   * scopes are untouched.
   */
  retargetScopes(): void;
  dropBotWatches(): void;
  close(): void;
  watchedDirectories(target: LocalMemoryScopeRequest): string[];
}

interface ScopeWatchSubscriber {
  readonly listener: MemoryScopeWatchListener;
  readonly onDropped?: (() => void) | undefined;
}

interface ScopeWatchEntry {
  target: LocalMemoryScopeRequest;
  scopeDir: string;
  watchers: Map<string, FSWatcher>;
  listeners: Set<ScopeWatchSubscriber>;
  retry: { timer: ReturnType<typeof setTimeout>; delayMs: number } | null;
  /** Routing is unsettled: nothing is watched until `retargetScopes`. */
  suspended?: boolean;
}

function isNodeError(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === code
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function rawFilename(filename: string | Buffer | null): string {
  return typeof filename === 'string'
    ? filename
    : Buffer.isBuffer(filename)
      ? filename.toString('utf8')
      : '';
}

function isDerivedCacheFile(filename: string | Buffer | null): boolean {
  const raw = rawFilename(filename);
  if (raw === '') return false;
  const segments = raw
    .split(/[\\/]/)
    .filter((segment) => segment.length > 0 && segment !== '.');
  if (segments.length === 0) return false;
  if (
    segments.some(
      (segment) =>
        segment === '.usage.lock' ||
        segment.startsWith('.usage.lock.') ||
        segment === '.lock' ||
        segment.startsWith('.lock.'),
    )
  ) {
    return true;
  }
  const name = segments[segments.length - 1] ?? '';
  return (
    name === '.search-index.json' ||
    name === '.inbox-manifest.json' ||
    name === '.usage.invalid' ||
    name.startsWith('.memory-unlocked-') ||
    (name.startsWith('usage.json.') && name.endsWith('.tmp'))
  );
}

function isParentEventRelevantToScope(
  scopeDir: string,
  filename: string | Buffer | null,
  caseSensitivePaths: boolean,
): boolean {
  const raw = rawFilename(filename);
  const topSegment = raw
    .split(/[\\/]/)
    .find((segment) => segment.length > 0 && segment !== '.');
  if (topSegment !== undefined) {
    const scopeName = basename(scopeDir);
    return caseSensitivePaths
      ? topSegment === scopeName
      : topSegment.toLowerCase() === scopeName.toLowerCase();
  }
  return true;
}

/**
 * Portable, Electron-free filesystem watcher and debounced change fan-out for
 * local memory scopes (`core.memory.scope.events`, CAN-9910 M1b).
 */
export function createMemoryScopeWatchRegistry(
  options: MemoryScopeWatchRegistryOptions,
): MemoryScopeWatchRegistry {
  const debounceMs = options.debounceMs ?? MEMORY_SCOPE_WATCH_DEBOUNCE_MS;
  const retryMinMs = options.retryMinMs ?? MEMORY_SCOPE_WATCH_RETRY_MIN_MS;
  const retryMaxMs = options.retryMaxMs ?? MEMORY_SCOPE_WATCH_RETRY_MAX_MS;
  const caseSensitivePaths = options.caseSensitivePaths ?? false;
  const fsWatch = options.watch ?? watch;
  const fsExists = options.existsSync ?? existsSync;

  const entries = new Map<string, ScopeWatchEntry>();
  const debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const botBroadcastVersions = new Map<string, number>();
  let closed = false;

  const isBotAllowed = (target: LocalMemoryScopeRequest): boolean => {
    if (target.scope !== 'bot') return true;
    if (options.isBotScopeEnabled === undefined) return true;
    return options.isBotScopeEnabled();
  };

  function clearRetry(entry: ScopeWatchEntry): void {
    if (!entry.retry) return;
    clearTimeout(entry.retry.timer);
    entry.retry = null;
  }

  function closeWatcher(entry: ScopeWatchEntry, directory: string): void {
    const watcher = entry.watchers.get(directory);
    if (!watcher) return;
    entry.watchers.delete(directory);
    try {
      watcher.close();
    } catch {
      // Already closed by the runtime after an error.
    }
  }

  function releaseEntry(key: string, entry: ScopeWatchEntry): void {
    clearRetry(entry);
    for (const directory of Array.from(entry.watchers.keys())) {
      closeWatcher(entry, directory);
    }
    if (entries.get(key) === entry) entries.delete(key);
  }

  function dropBotScope(key: string): void {
    botBroadcastVersions.set(key, (botBroadcastVersions.get(key) ?? 0) + 1);
    const timer = debounceTimers.get(key);
    if (timer) {
      clearTimeout(timer);
      debounceTimers.delete(key);
    }
    const entry = entries.get(key);
    if (entry?.target.scope === 'bot') {
      const droppedSubscribers = Array.from(entry.listeners);
      entry.listeners.clear();
      releaseEntry(key, entry);
      for (const subscriber of droppedSubscribers) {
        try {
          subscriber.onDropped?.();
        } catch {
          // A failing drop hook never blocks cleanup of remaining subscribers.
        }
      }
    }
  }

  function deliver(entry: ScopeWatchEntry): void {
    if (closed) return;
    const item: MemoryScopeEventsItem = {
      kind: 'changed',
      target: entry.target,
    };
    for (const subscriber of Array.from(entry.listeners)) {
      try {
        subscriber.listener(item);
      } catch {
        // A failing listener never blocks delivery to other subscribers.
      }
    }
  }

  function scheduleRetry(entry: ScopeWatchEntry, previousDelayMs = 0): void {
    if (closed || entry.suspended || entry.retry || entry.listeners.size === 0)
      return;
    const key = localMemoryScopeKey(entry.target);
    if (entries.get(key) !== entry) return;
    const delayMs =
      previousDelayMs === 0
        ? retryMinMs
        : Math.min(previousDelayMs * 2, retryMaxMs);
    const timer = setTimeout((): void => {
      entry.retry = null;
      if (closed || entries.get(key) !== entry) return;
      const before = entry.watchers.size;
      if (entry.target.scope === 'bot') {
        void reconcileBotWatchers(entry)
          .then(() => {
            if (
              !closed &&
              entries.get(key) === entry &&
              entry.watchers.size <= before
            ) {
              scheduleRetry(entry, delayMs);
            }
          })
          .catch((error: unknown) => {
            options.onWarn?.('Bot memory watcher retry failed', {
              error: errorMessage(error),
            });
            scheduleRetry(entry, delayMs);
          });
        return;
      }
      reconcileWatchersNow(entry);
      if (entry.watchers.size <= before) scheduleRetry(entry, delayMs);
    }, delayMs);
    timer.unref?.();
    entry.retry = { timer, delayMs };
  }

  function watchDirectory(
    entry: ScopeWatchEntry,
    directory: string,
    recursive: boolean,
  ): void {
    if (closed || entry.watchers.has(directory)) return;
    let watcher: FSWatcher;
    try {
      watcher = fsWatch(
        directory,
        { persistent: false, recursive },
        (_event, filename): void => {
          if (closed) return;
          if (isDerivedCacheFile(filename)) return;
          const key = localMemoryScopeKey(entry.target);
          if (entries.get(key) !== entry) return;
          if (entry.watchers.get(directory) !== watcher) return;
          if (entry.listeners.size === 0) return;
          if (
            directory !== entry.scopeDir &&
            !isParentEventRelevantToScope(
              entry.scopeDir,
              filename,
              caseSensitivePaths,
            )
          ) {
            return;
          }
          if (entry.target.scope === 'bot' && !isBotAllowed(entry.target)) {
            dropBotScope(key);
            return;
          }
          if (
            directory !== entry.scopeDir &&
            entry.watchers.has(entry.scopeDir) &&
            (entry.target.scope === 'bot' || fsExists(entry.scopeDir))
          ) {
            return;
          }
          notifyChanged(entry.target);
        },
      );
    } catch (error) {
      if (!isNodeError(error, 'ENOENT')) {
        options.onWarn?.('Local memory watcher could not start', {
          directory,
          error: errorMessage(error),
        });
      }
      return;
    }
    watcher.on('error', (error: unknown): void => {
      if (entry.watchers.get(directory) !== watcher) return;
      options.onWarn?.('Local memory watcher stopped', {
        directory,
        error: errorMessage(error),
      });
      entry.watchers.delete(directory);
      scheduleRetry(entry);
    });
    entry.watchers.set(directory, watcher);
    clearRetry(entry);
  }

  function reconcileWatchersNow(entry: ScopeWatchEntry): void {
    if (closed || entry.suspended) return;
    for (const directory of Array.from(entry.watchers.keys())) {
      if (!fsExists(directory)) closeWatcher(entry, directory);
    }
    if (fsExists(entry.scopeDir)) {
      watchDirectory(entry, entry.scopeDir, true);
      const parent = dirname(entry.scopeDir);
      if (parent !== entry.scopeDir && entry.watchers.has(entry.scopeDir)) {
        closeWatcher(entry, parent);
      }
      return;
    }
    const parent = dirname(entry.scopeDir);
    if (parent !== entry.scopeDir && fsExists(parent)) {
      watchDirectory(entry, parent, false);
    }
  }

  async function reconcileBotWatchers(entry: ScopeWatchEntry): Promise<void> {
    const key = localMemoryScopeKey(entry.target);
    if (closed || entries.get(key) !== entry || entry.target.scope !== 'bot')
      return;
    if (entry.listeners.size === 0) {
      releaseEntry(key, entry);
      return;
    }
    if (!isBotAllowed(entry.target)) {
      dropBotScope(key);
      return;
    }
    if (options.assertBotScopeContained) {
      try {
        await options.assertBotScopeContained(entry.scopeDir);
      } catch {
        if (entries.get(key) === entry) dropBotScope(key);
        return;
      }
    }
    if (options.isBotScopeAdmitted) {
      let admitted = false;
      try {
        admitted = await options.isBotScopeAdmitted(entry.target.botId);
      } catch {
        admitted = false;
      }
      if (!admitted) {
        if (entries.get(key) === entry) dropBotScope(key);
        return;
      }
    }
    if (
      closed ||
      entries.get(key) !== entry ||
      entry.listeners.size === 0 ||
      !isBotAllowed(entry.target)
    ) {
      if (entries.get(key) === entry && entry.listeners.size === 0) {
        releaseEntry(key, entry);
      }
      return;
    }
    reconcileWatchersNow(entry);
  }

  function notifyChanged(target: LocalMemoryScopeRequest): void {
    if (closed) return;
    const key = localMemoryScopeKey(target);
    // A suspended scope announces nothing; its recovery is announced instead.
    if (entries.get(key)?.suspended) return;
    if (target.scope === 'bot' && !isBotAllowed(target)) {
      dropBotScope(key);
      return;
    }
    if (target.scope === 'bot') {
      botBroadcastVersions.set(key, (botBroadcastVersions.get(key) ?? 0) + 1);
    }
    const existing = debounceTimers.get(key);
    if (existing) clearTimeout(existing);
    const timer = setTimeout((): void => {
      debounceTimers.delete(key);
      if (closed) return;
      const entry = entries.get(key);
      if (!entry || entry.listeners.size === 0 || entry.suspended) return;
      if (target.scope === 'bot') {
        const version = botBroadcastVersions.get(key);
        if (version === undefined) return;
        void reconcileBotWatchers(entry)
          .then(() => {
            if (
              closed ||
              entries.get(key) !== entry ||
              !isBotAllowed(target) ||
              botBroadcastVersions.get(key) !== version
            ) {
              return;
            }
            deliver(entry);
          })
          .catch((error: unknown) => {
            options.onWarn?.('Bot memory change notification failed', {
              error: errorMessage(error),
            });
          });
        return;
      }
      reconcileWatchersNow(entry);
      deliver(entry);
    }, debounceMs);
    timer.unref?.();
    debounceTimers.set(key, timer);
  }

  return {
    async watchScope(target, listener, onDropped): Promise<() => void> {
      if (closed) throw new Error('Memory scope watch registry is closed.');
      const key = localMemoryScopeKey(target);
      const scopeDir = resolve(options.scopeDir(target));
      if (target.scope === 'bot') {
        if (!isBotAllowed(target)) {
          throw new BotMemoryUnavailableError();
        }
        if (options.assertBotScopeContained) {
          await options.assertBotScopeContained(scopeDir);
        }
        if (options.isBotScopeAdmitted) {
          const admitted = await options
            .isBotScopeAdmitted(target.botId)
            .catch(() => false);
          if (!admitted) {
            throw new BotMemoryUnavailableError();
          }
        }
        if (closed || !isBotAllowed(target)) {
          throw new BotMemoryUnavailableError();
        }
      }
      let entry = entries.get(key);
      if (!entry) {
        entry = {
          target,
          scopeDir,
          watchers: new Map(),
          listeners: new Set(),
          retry: null,
        };
        entries.set(key, entry);
      }
      const resumed = entry.suspended === true;
      if (resumed || entry.scopeDir !== scopeDir) {
        for (const directory of Array.from(entry.watchers.keys())) {
          closeWatcher(entry, directory);
        }
        clearRetry(entry);
        entry.scopeDir = scopeDir;
        entry.suspended = false;
      }
      const subscriber: ScopeWatchSubscriber = { listener, onDropped };
      entry.listeners.add(subscriber);
      reconcileWatchersNow(entry);
      if (resumed) notifyChanged(target);

      let active = true;
      return (): void => {
        if (!active) return;
        active = false;
        const current = entries.get(key);
        if (!current) return;
        current.listeners.delete(subscriber);
        if (current.listeners.size === 0) {
          releaseEntry(key, current);
        }
      };
    },

    notifyChanged,

    retargetScopes(): void {
      if (closed) return;
      for (const entry of Array.from(entries.values())) {
        if (entry.target.scope === 'bot') continue;
        let scopeDir: string | null;
        try {
          scopeDir = resolve(options.scopeDir(entry.target));
        } catch {
          scopeDir = null;
        }
        if (scopeDir === entry.scopeDir && !entry.suspended) {
          reconcileWatchersNow(entry);
          continue;
        }
        for (const directory of Array.from(entry.watchers.keys())) {
          closeWatcher(entry, directory);
        }
        clearRetry(entry);
        // Fail closed without ending the streams: no folder is watched and
        // no pending change is delivered while the routing is unsettled, and
        // the watch reopens when it settles.
        entry.suspended = scopeDir === null;
        if (scopeDir === null) {
          const key = localMemoryScopeKey(entry.target);
          clearTimeout(debounceTimers.get(key));
          debounceTimers.delete(key);
          continue;
        }
        entry.scopeDir = scopeDir;
        reconcileWatchersNow(entry);
        notifyChanged(entry.target);
      }
    },

    dropBotWatches(): void {
      for (const key of new Set([
        ...botBroadcastVersions.keys(),
        ...entries.keys(),
      ])) {
        if (key.startsWith('bot:')) dropBotScope(key);
      }
    },

    close(): void {
      if (closed) return;
      closed = true;
      for (const timer of Array.from(debounceTimers.values())) {
        clearTimeout(timer);
      }
      debounceTimers.clear();
      botBroadcastVersions.clear();
      for (const [key, entry] of Array.from(entries.entries())) {
        releaseEntry(key, entry);
      }
    },

    watchedDirectories(target): string[] {
      const entry = entries.get(localMemoryScopeKey(target));
      return entry ? Array.from(entry.watchers.keys()) : [];
    },
  };
}
