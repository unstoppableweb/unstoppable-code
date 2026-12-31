import { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  rethrowConfinementError,
  stat,
} from '@canopy/core-runtime/node/chat/storage/confined-fs';
import type { StorageOwnershipRow } from '@canopy/core-runtime/storage';
import {
  ChatTurnLaunchAttemptsUnreadableError,
  type ChatTurnLaunchAttemptRecord,
  type ChatTurnLaunchAttemptsView,
} from './chat-host-ports';
import { assertDerivedChatStorageConfined } from './chat-host-reads';
import { chatsReturningToQueue } from './chat-host-reconcile';
import {
  chatScopeStorageIdentity,
  chatScopeStorageUnresolvedError,
  requireDaemonChatWriter,
} from './chat-host-scope';
import {
  chatRecoveryPendingError,
  registerChatRecoveryFences,
} from './chat-recovery-fences';

type Scope = Parameters<ChatStateV2Repository['getState']>[0];
type Args<Name extends 'getState' | 'getTurnLaunchAttempts' | 'transactWith'> =
  Parameters<ChatStateV2Repository[Name]>;

export type DaemonChatRecoveryRepository = Pick<
  ChatStateV2Repository,
  'getState' | 'getTurnLaunchAttempts' | 'transactWith'
>;

type DaemonChatStoredRepository = DaemonChatRecoveryRepository &
  Pick<ChatStateV2Repository, 'hasMessage'>;

export interface UnsettledChat {
  readonly fenced: boolean;
  readonly undecided: boolean;
}

export interface DaemonChatScopeRecoveryOptions {
  readonly recover: (
    repository: DaemonChatStoredRepository,
    scope: Scope,
    only?: ReadonlySet<string>,
    giveUp?: ReadonlySet<string>,
  ) => Promise<ReadonlyMap<string, UnsettledChat>>;
  readonly dataRoot: string;
  readonly ownership: readonly StorageOwnershipRow[];
  readonly fences: () => {
    isFenced(scope: Scope): boolean;
    runAdmitted<T>(scope: Scope, run: () => Promise<T>): Promise<T>;
  };
  readonly closed: () => boolean;
  readonly onError: (error: unknown, context: string) => void;
}

function isMissingPath(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const code: unknown = Reflect.get(error, 'code');
  return code === 'ENOENT' || code === 'ENOTDIR';
}

class ChatScopeUnloadedError extends Error {}

interface UnsettledChats {
  readonly chats: ReadonlyMap<
    string,
    { readonly fenced: boolean; readonly undecidedTries: number }
  >;
  readonly retryAt: number;
  readonly delayMs: number;
}

const RETRY_MIN_MS = 30_000;
const RETRY_MAX_MS = 10 * 60_000;
export const UNDECIDED_RECOVERY_TRIES = 3;
const NO_CHATS: ReadonlySet<string> = new Set();
const NONE_LEFT: ReadonlyMap<string, UnsettledChat> = new Map();

type Build = Args<'transactWith'>[1];
type Mutation = Awaited<ReturnType<Build>>[number];

function changesTurnsOf(
  chats: ReadonlySet<string>,
  mutation: Mutation,
): boolean {
  switch (mutation.type) {
    case 'message.upserted':
    case 'message.removed':
    case 'messages.replaced':
    case 'pending_question.removed':
    case 'runtime.patched':
      return chats.has(mutation.chatId);
    case 'pending_question.upserted':
      return chats.has(mutation.question.chatId);
    case 'tab.created':
      return chats.has(mutation.tab.id);
    case 'tab.removed':
      return chats.has(mutation.tabId);
    case 'archive.upserted':
      return chats.has(mutation.entry.tab.id);
    default:
      return false;
  }
}

function attemptsIn(
  view: ChatTurnLaunchAttemptsView | undefined,
): readonly ChatTurnLaunchAttemptRecord[] {
  try {
    return view?.toLedger().records ?? [];
  } catch (error) {
    if (error instanceof ChatTurnLaunchAttemptsUnreadableError) return [];
    throw error;
  }
}

class DaemonChatScopeRecovery {
  private readonly settledStorage = new Set<string>();
  private readonly settling = new Map<string, Promise<void>>();
  private readonly reported = new Set<string>();
  private readonly unsettled = new Map<string, UnsettledChats>();

  public constructor(
    private readonly repository: ChatStateV2Repository,
    private readonly stored: DaemonChatStoredRepository,
    private readonly recovery: DaemonChatScopeRecoveryOptions,
  ) {
    registerChatRecoveryFences(
      repository,
      (scope) => this.fencedChats(scope),
      (scope) => this.cutOffLaunchChats(scope),
    );
  }

  private async cutOffLaunchChats(scope: Scope): Promise<readonly string[]> {
    const options = { initializeIfMissing: false };
    const attempts = await this.stored.getTurnLaunchAttempts(scope, options);
    if (attempts === undefined) return [];
    return chatsReturningToQueue(
      await this.stored.getState(scope, { chatIds: [] }, options),
      scope,
      attempts,
    );
  }

  private fencedChats(scope: Scope): ReadonlySet<string> {
    if (this.unsettled.size === 0) return NO_CHATS;
    const left = this.unsettled.get(chatScopeStorageIdentity(scope));
    if (!left) return NO_CHATS;
    return new Set(
      [...left.chats].flatMap(([chatId, { fenced }]) =>
        fenced ? [chatId] : [],
      ),
    );
  }

  public getState(
    ...args: Args<'getState'>
  ): ReturnType<ChatStateV2Repository['getState']> {
    const settling = this.settleForRead(args[0]);
    return settling
      ? settling.then(() => this.stored.getState(...args))
      : this.stored.getState(...args);
  }

  public async afterSettling<T>(
    scope: Scope,
    read: () => Promise<T>,
  ): Promise<T> {
    await this.settleForRead(scope);
    return read();
  }

  public async inspectTurnLaunchAttempts(
    scope: Scope,
    plain: () => Promise<unknown>,
  ): Promise<unknown> {
    const key = chatScopeStorageIdentity(scope);
    if (
      this.recovery.closed() ||
      this.recovery.fences().isFenced(scope) ||
      !this.settledStorage.has(key) ||
      this.settling.has(key)
    )
      return undefined;
    await assertDerivedChatStorageConfined(this.recovery.dataRoot, {
      workspaceId: scope.projectId,
      worktreeId: scope.worktreeId,
    });
    return plain();
  }

  public getTurnLaunchAttempts(
    ...args: Args<'getTurnLaunchAttempts'>
  ): Promise<unknown> {
    const settling = this.settleForWrite(args[0]);
    return settling
      ? settling.then(() => this.stored.getTurnLaunchAttempts(...args))
      : this.stored.getTurnLaunchAttempts(...args);
  }

  public transactWith(
    ...args: Args<'transactWith'>
  ): ReturnType<ChatStateV2Repository['transactWith']> {
    const [scope, build, options] = args;
    if (options.allowDuringScopeDeletion)
      return this.stored.transactWith(...args);
    const settling = this.settleForWrite(scope);
    const write = (): ReturnType<ChatStateV2Repository['transactWith']> =>
      this.stored.transactWith(
        scope,
        this.outsideFences(scope, build),
        options,
      );
    return settling ? settling.then(write) : write();
  }

  private outsideFences(scope: Scope, build: Build): Build {
    return (current, revision, context) => {
      const fenced = this.fencedChats(scope);
      if (fenced.size === 0) return build(current, revision, context);
      const attempts = context.turnLaunchAttempts;
      const before = new Set(attemptsIn(attempts));
      const check = (mutations: Mutation[]): Mutation[] => {
        if (
          mutations.some((mutation) => changesTurnsOf(fenced, mutation)) ||
          attemptsIn(attempts).some(
            (record) => fenced.has(record.chatId) && !before.has(record),
          )
        )
          throw chatRecoveryPendingError();
        return mutations;
      };
      const built = build(current, revision, context);
      return Array.isArray(built) ? check(built) : built.then(check);
    };
  }

  private settleForRead(scope: Scope): Promise<void> | undefined {
    const { recovery } = this;
    if (recovery.closed()) return undefined;
    let key: string;
    try {
      key = chatScopeStorageIdentity(scope);
    } catch {
      return undefined;
    }
    const settled = this.settledStorage.has(key);
    if (settled && !this.retryDue(key)) return undefined;
    if (recovery.fences().isFenced(scope)) return undefined;
    const admit = (run: () => Promise<void>): Promise<void> =>
      recovery.fences().runAdmitted(scope, run);
    return settled
      ? this.retry(key, scope, admit)
      : this.settle(key, scope, admit).catch(() => undefined);
  }

  private settleForWrite(scope: Scope): Promise<void> | undefined {
    if (this.recovery.closed()) return undefined;
    let key: string;
    try {
      key = chatScopeStorageIdentity(scope);
    } catch (error) {
      return Promise.reject(chatScopeStorageUnresolvedError(error));
    }
    if (this.settledStorage.has(key))
      return this.retryDue(key)
        ? this.retry(key, scope, (run) => run())
        : undefined;
    return this.settle(key, scope, (run) => run()).catch((error: unknown) => {
      if (error instanceof ChatScopeUnloadedError) return;
      rethrowConfinementError(error);
      throw chatRecoveryPendingError(error);
    });
  }

  private settle(
    key: string,
    scope: Scope,
    admit: (run: () => Promise<void>) => Promise<void>,
  ): Promise<void> {
    const current = this.settling.get(key);
    if (current) return current;
    const started = admit(async () => {
      this.keepUnsettled(key, await this.recoverScope(key, scope));
    }).then(
      () => {
        this.settledStorage.add(key);
        this.settling.delete(key);
      },
      (error: unknown) => {
        this.settling.delete(key);
        if (!this.reported.has(key)) {
          this.reported.add(key);
          this.recovery.onError(
            error,
            error instanceof ChatScopeUnloadedError
              ? 'chat-host:interrupted-turn:scope-unloaded'
              : 'chat-host:interrupted-turn:settle',
          );
        }
        throw error;
      },
    );
    this.settling.set(key, started);
    return started;
  }

  private retryDue(key: string): boolean {
    const left = this.unsettled.get(key);
    return (
      left !== undefined &&
      (this.settling.has(key) || Date.now() >= left.retryAt)
    );
  }

  private retry(
    key: string,
    scope: Scope,
    admit: (run: () => Promise<void>) => Promise<void>,
  ): Promise<void> {
    const current = this.settling.get(key);
    if (current) return current.catch(() => undefined);
    const left = this.unsettled.get(key)?.chats;
    const giveUp = new Set(
      [...(left ?? [])].flatMap(([chatId, { undecidedTries }]) =>
        undecidedTries >= UNDECIDED_RECOVERY_TRIES - 1 ? [chatId] : [],
      ),
    );
    const started = admit(async () => {
      this.keepUnsettled(
        key,
        await this.recoverScope(key, scope, new Set(left?.keys()), giveUp),
      );
    })
      .catch(() =>
        this.keepUnsettled(
          key,
          new Map(
            [...(left ?? [])].map(([chatId, { fenced }]) => [
              chatId,
              { fenced, undecided: false },
            ]),
          ),
        ),
      )
      .finally(() => this.settling.delete(key));
    this.settling.set(key, started);
    return started;
  }

  private keepUnsettled(
    key: string,
    left: ReadonlyMap<string, UnsettledChat>,
  ): void {
    const before = this.unsettled.get(key);
    if (left.size === 0) {
      this.unsettled.delete(key);
      return;
    }
    const longest = [...left.values()].some(({ fenced }) => fenced)
      ? RETRY_MIN_MS
      : RETRY_MAX_MS;
    const delayMs = before
      ? Math.min(Math.max(before.delayMs * 2, RETRY_MIN_MS), longest)
      : 0;
    this.unsettled.set(key, {
      chats: new Map(
        [...left].map(([chatId, { fenced, undecided }]) => [
          chatId,
          {
            fenced,
            undecidedTries:
              (before?.chats.get(chatId)?.undecidedTries ?? 0) +
              (undecided ? 1 : 0),
          },
        ]),
      ),
      retryAt: Date.now() + delayMs,
      delayMs,
    });
  }

  private async recoverScope(
    key: string,
    scope: Scope,
    only?: ReadonlySet<string>,
    giveUp?: ReadonlySet<string>,
  ): Promise<ReadonlyMap<string, UnsettledChat>> {
    const { recovery } = this;
    const storage = await stat(key).catch((error: unknown) => {
      if (isMissingPath(error)) return undefined;
      throw error;
    });
    if (!storage?.isDirectory()) return NONE_LEFT;
    requireDaemonChatWriter(recovery.ownership);
    await assertDerivedChatStorageConfined(recovery.dataRoot, {
      workspaceId: scope.projectId,
      worktreeId: scope.worktreeId,
    });
    if (await this.repository.scopeStorageMissing(scope)) return NONE_LEFT;
    try {
      await this.stored.getState(scope, { chatIds: [] });
    } catch (error) {
      throw Object.assign(
        new ChatScopeUnloadedError('The chat scope did not load.'),
        { cause: error },
      );
    }
    return recovery.recover(this.stored, scope, only, giveUp);
  }
}

export function withChatScopeRecovery(
  repository: ChatStateV2Repository,
  recovery: DaemonChatScopeRecoveryOptions | undefined,
): ChatStateV2Repository {
  if (!recovery) return repository;
  const plain = ChatStateV2Repository.prototype;
  const stored: DaemonChatStoredRepository = {
    getState: (...args) => plain.getState.apply(repository, args),
    getTurnLaunchAttempts: (...args) =>
      plain.getTurnLaunchAttempts.apply(repository, args),
    transactWith: (...args) => plain.transactWith.apply(repository, args),
    hasMessage: (...args) => plain.hasMessage.apply(repository, args),
  };
  const scopes = new DaemonChatScopeRecovery(repository, stored, recovery);
  return Object.assign(repository, {
    getState: (...args) => scopes.getState(...args),
    getTurnLaunchAttempts: (...args) => scopes.getTurnLaunchAttempts(...args),
    transactWith: (...args) => scopes.transactWith(...args),
    inspectTurnLaunchAttempts: (scope: Scope) =>
      scopes.inspectTurnLaunchAttempts(scope, () =>
        plain.inspectTurnLaunchAttempts.call(repository, scope),
      ),
    page: (...args) =>
      scopes.afterSettling(args[0], () => plain.page.apply(repository, args)),
    pageWithState: <T>(
      ...args: Parameters<typeof plain.pageWithState<T>>
    ): ReturnType<typeof plain.pageWithState<T>> =>
      scopes.afterSettling(args[0], () =>
        plain.pageWithState.call<
          ChatStateV2Repository,
          typeof args,
          ReturnType<typeof plain.pageWithState<T>>
        >(repository, ...args),
      ),
    readTranscriptTail: <T>(
      ...args: Parameters<typeof plain.readTranscriptTail<T>>
    ): ReturnType<typeof plain.readTranscriptTail<T>> =>
      scopes.afterSettling(args[0], () =>
        plain.readTranscriptTail.call<
          ChatStateV2Repository,
          typeof args,
          ReturnType<typeof plain.readTranscriptTail<T>>
        >(repository, ...args),
      ),
  } satisfies DaemonChatRecoveryRepository &
    Pick<
      ChatStateV2Repository,
      | 'inspectTurnLaunchAttempts'
      | 'page'
      | 'pageWithState'
      | 'readTranscriptTail'
    >);
}
