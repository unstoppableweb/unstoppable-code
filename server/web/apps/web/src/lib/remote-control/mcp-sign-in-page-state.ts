import {
  isAccountMcpAuthorizationPending,
  type AccountMcpConnection,
} from '@canopy/protocol/mcp-servers';
import {
  MCP_CONNECTIONS_CHANNEL,
  MCP_OAUTH_FLOW_TTL_MS,
  parseMcpConnectionCompletion,
  type McpConnectionCompletion,
} from '@/lib/mcp-connections/completion-message';

/**
 * Page-wide state behind account MCP sign-in on the web (REG-3030): the
 * channel a sign-in tab reports back on, the sign-in attempts this tab
 * started and those still waiting, and the row store shared by the surfaces
 * that start and show sign-ins (the Plugins picker, the New Task strip, the
 * chat's Activity rail). Browser-only; nothing here renders.
 */

export type McpConnectionCompletionListener = (
  completion: McpConnectionCompletion,
) => void;

const completionListeners = new Set<McpConnectionCompletionListener>();
let completionChannel: BroadcastChannel | null = null;

// Accounts this tab's own sign-in connected, by server and configuration,
// with when (CAN-8460 phase 04d): Needs you finishes a Connect's setup only
// for one of these.
const ownConnectedAt = new Map<string, number>();
// The account each sign-in this tab started is for, by attempt id.
const attemptTargets = new Map<
  string,
  {
    readonly serverKey: string;
    readonly configId: string;
    /** When the attempt started: only one started after a Connect counts. */
    readonly startedAt: number;
  }
>();

function accountKey(serverKey: string, configId: string): string {
  return JSON.stringify([serverKey, configId]);
}

/**
 * Records that this tab's own sign-in, started at `startedAt`, connected this
 * account.
 */
export function noteOwnMcpConnected(
  serverKey: string,
  configId: string,
  startedAt: number = Date.now(),
): void {
  ownConnectedAt.set(accountKey(serverKey, configId), startedAt);
}

/**
 * Whether a sign-in this tab started at or after `since` connected this
 * account: one started earlier (a popup opened before Connect) never counts.
 */
export function ownMcpConnectedSince(
  account: { readonly serverKey: string; readonly configId: string },
  since: number,
): boolean {
  const at = ownConnectedAt.get(
    accountKey(account.serverKey, account.configId),
  );
  return at !== undefined && at >= since;
}

function onCompletionMessage(event: MessageEvent): void {
  const completion = parseMcpConnectionCompletion(event.data);
  if (completion === null) return;
  // Only an attempt id this tab minted is this tab's own sign-in, and it
  // names the account it was started for. Kept apart from the started set,
  // which a duplicate callback's failure may clear while the first exchange
  // still succeeds.
  if (
    completion.outcome === 'connected' &&
    completion.attemptId !== undefined
  ) {
    const target = attemptTargets.get(completion.attemptId);
    if (target !== undefined && target.serverKey === completion.server)
      noteOwnMcpConnected(target.serverKey, target.configId, target.startedAt);
  }
  // Every listener gets the same object, so one that several subscriptions
  // share can tell a message it has already handled.
  for (const listener of [...completionListeners]) listener(completion);
}

/**
 * Calls `listener` with each sign-in outcome a completion page posts on
 * {@link MCP_CONNECTIONS_CHANNEL}, validated, until the returned function is
 * called. The page opens one channel for its first listener and closes it
 * after its last; without `BroadcastChannel` nothing is delivered.
 */
export function subscribeMcpConnectionCompletions(
  listener: McpConnectionCompletionListener,
): () => void {
  completionListeners.add(listener);
  if (completionChannel === null && typeof BroadcastChannel !== 'undefined') {
    completionChannel = new BroadcastChannel(MCP_CONNECTIONS_CHANNEL);
    completionChannel.onmessage = onCompletionMessage;
  }
  return (): void => {
    completionListeners.delete(listener);
    if (completionListeners.size > 0 || completionChannel === null) return;
    completionChannel.close();
    completionChannel = null;
  };
}

// Every open tab hears every completion page on the channel; a tab acts on a
// failure that carries an attempt id only when this tab minted it and still
// owns its UI.
const startedAttempts = new Set<string>();

// The started attempts a row still waits on, with how many hosts hold each:
// a shared row is shown, and held, by every surface that shows it.
const waitingAttempts = new Map<string, number>();

/**
 * A fresh, opaque id for one sign-in this tab starts, sent with the
 * connection start and remembered as this tab's own.
 */
export function startMcpSignInAttempt(target?: {
  readonly serverKey: string;
  readonly configId: string;
}): string {
  const attemptId = crypto.randomUUID();
  startedAttempts.add(attemptId);
  if (target !== undefined)
    attemptTargets.set(attemptId, { ...target, startedAt: Date.now() });
  return attemptId;
}

/** Silence a closed panel's failure while keeping catalog refresh active. */
export function ignoreMcpSignInFailure(attemptId: string): void {
  startedAttempts.delete(attemptId);
  waitingAttempts.delete(attemptId);
}

/**
 * Marks sign-ins this tab started as still waiting for their sign-in tab,
 * until the returned function is called. Ids this tab did not mint are
 * ignored.
 */
export function holdMcpSignInWaits(attemptIds: readonly string[]): () => void {
  const held = attemptIds.filter((attemptId) => startedAttempts.has(attemptId));
  for (const attemptId of held)
    waitingAttempts.set(attemptId, (waitingAttempts.get(attemptId) ?? 0) + 1);
  let released = false;
  return (): void => {
    if (released) return;
    released = true;
    for (const attemptId of held) {
      const holders = (waitingAttempts.get(attemptId) ?? 0) - 1;
      if (holders > 0) waitingAttempts.set(attemptId, holders);
      else waitingAttempts.delete(attemptId);
    }
  };
}

/**
 * Whether this tab takes `completion` as its own. One with an attempt id is
 * the tab's that minted it. One without (a failure the callback could not
 * tie to a flow: no `state`, a flow that is gone or another account's, an
 * unexpected error; or a flow started before attempt ids) may be any tab's,
 * so every tab still waiting on a sign-in it started takes it; a tab with
 * none waiting only refreshes the catalog.
 */
export function isOwnMcpSignInCompletion(
  completion: McpConnectionCompletion,
): boolean {
  return completion.attemptId === undefined
    ? waitingAttempts.size > 0
    : startedAttempts.has(completion.attemptId);
}

export type McpSignInRows<Row> = Readonly<Record<string, Row>>;

/** A page-wide store of sign-in rows, keyed by server, for `useSyncExternalStore`. */
export interface McpSignInRowStore<Row> {
  readonly subscribe: (listener: () => void) => () => void;
  readonly getSnapshot: () => McpSignInRows<Row>;
  readonly update: (
    change: (rows: McpSignInRows<Row>) => McpSignInRows<Row>,
  ) => void;
}

/**
 * A row store every surface showing the rows subscribes to. Rows, with any
 * token or OAuth app drafts, are dropped once no surface shows them, but not
 * before the current commit has finished: when New Task turns into its chat,
 * React runs the New Task surfaces' cleanups before the chat's Activity rail
 * subscribes, and a sign-in waiting in its tab must still read as waiting
 * there. A subscriber arriving before the queued release cancels it.
 */
export function createMcpSignInRowStore<Row>(): McpSignInRowStore<Row> {
  const empty: McpSignInRows<Row> = {};
  let rows = empty;
  const listeners = new Set<() => void>();
  let releaseQueued = false;
  const release = (): void => {
    releaseQueued = false;
    if (listeners.size === 0) rows = empty;
  };
  return {
    subscribe(listener) {
      listeners.add(listener);
      return (): void => {
        listeners.delete(listener);
        if (listeners.size > 0 || releaseQueued) return;
        releaseQueued = true;
        queueMicrotask(release);
      };
    },
    getSnapshot: () => rows,
    update(change) {
      const next = change(rows);
      if (next === rows) return;
      rows = next;
      for (const listener of [...listeners]) listener();
    },
  };
}

export function accountMcpStartRequestKey(
  target: { serverKey: string } & (
    | { configId: string; addAccount?: true }
    | { addAccount: true }
  ),
): string {
  return JSON.stringify([
    target.serverKey,
    target.addAccount ? null : target.configId,
  ]);
}

type AddReadScope = {
  readonly configId: string;
  readonly afterRead: number;
};

type SavedAdd = AddReadScope & {
  readonly expiresAt: number;
  readonly authorizationEnded?: true;
  readonly unconfirmed?: true;
};

type AccountMcpReadRow = Pick<
  AccountMcpConnection,
  'serverKey' | 'configId' | 'status' | 'lastError'
>;

type AccountMcpAttempt = {
  readonly serverKey: string;
  readonly configId: string;
  readonly attemptId: string;
  /** Set when the accepted attempt completes and needs a newer catalog read. */
  readonly afterRead?: number;
};

export interface AccountMcpStartRequests {
  getAttempts(): ReadonlyMap<string, AccountMcpAttempt>;
  reconcileCompletion(serverKey: string, attemptId: string): void;
  getSavedAdds(): ReadonlyMap<string, SavedAdd>;
  recordSavedAdd(serverKey: string, configId: string, unconfirmed?: true): void;
  retryAddConfigId(serverKey: string): string | undefined;
  observeAccounts(
    accounts: readonly AccountMcpReadRow[],
    read: number | null | undefined,
  ): void;
  setCatalogRefresh(
    refresh?: () => Promise<void>,
    getReadStarted?: () => number,
  ): void;
  refreshCatalog(): Promise<void>;
  refreshForCatalogEvent(completion?: McpConnectionCompletion): Promise<void>;
  isRetryingSavedAdd(): boolean;
  retrySavedAdd(): Promise<void>;
  acceptAttempt(
    serverKey: string,
    configId: string,
    attemptId: string | undefined,
  ): boolean;
  endAuthorization(
    serverKey: string,
    configId: string,
    attemptId: string,
  ): void;
  clearAttempts(): void;
  subscribe(listener: () => void): () => void;
  getSnapshot(): ReadonlySet<string>;
  claim(key: string, exactKey?: string): (() => void) | null;
}

/** Own Marketplace starts through POST settlement, independently of the panel. */
export function createAccountMcpStartRequests(): AccountMcpStartRequests {
  let pending: ReadonlySet<string> = new Set();
  let savedAdds: ReadonlyMap<string, SavedAdd> = new Map();
  let refresh: (() => Promise<void>) | undefined;
  let getReadStarted: (() => number) | undefined;
  let recoveryRead: Promise<void> | undefined;
  let readAgain = false;
  let attempts: ReadonlyMap<string, AccountMcpAttempt> = new Map();
  const uncertainConfigs = new Map<string, AddReadScope>();
  const expiryReads = new Map<string, ReturnType<typeof setTimeout>>();
  const listeners = new Set<() => void>();
  const publish = (): void => {
    for (const listener of listeners) listener();
  };
  const refreshCatalog = async (): Promise<void> => {
    await refresh?.();
  };
  const refreshAccountRecovery = (afterCurrent: boolean): Promise<void> => {
    const readCatalog = refresh;
    if (!readCatalog) return Promise.resolve();
    if (recoveryRead) {
      // An acknowledgement or completion can arrive during a read that
      // started before it. Re-read afterward without superseding that result.
      readAgain ||= afterCurrent;
      return recoveryRead;
    }
    const read: Promise<void> = Promise.resolve()
      .then(async () => {
        if (recoveryRead !== read) return;
        do {
          readAgain = false;
          await readCatalog().catch(() => undefined);
        } while (recoveryRead === read && readAgain);
      })
      .finally(() => {
        if (recoveryRead !== read) return;
        recoveryRead = undefined;
        publish();
      });
    recoveryRead = read;
    publish();
    return read;
  };
  const clearExpiryRead = (key: string): void => {
    clearTimeout(expiryReads.get(key));
    expiryReads.delete(key);
  };
  const scheduleExpiryRead = (key: string, expiresAt: number): void => {
    clearExpiryRead(key);
    const timer = setTimeout(
      () => {
        if (expiryReads.get(key) !== timer) return;
        expiryReads.delete(key);
        if (refresh && savedAdds.has(key)) void refreshAccountRecovery(true);
      },
      Math.max(0, expiresAt - Date.now()),
    );
    expiryReads.set(key, timer);
  };
  const reconcileCompletion = (serverKey: string, attemptId: string): void => {
    if (!refresh || !getReadStarted) return;
    for (const [key, accepted] of attempts) {
      if (
        accepted.serverKey !== serverKey ||
        accepted.attemptId !== attemptId ||
        accepted.afterRead !== undefined
      )
        continue;
      ignoreMcpSignInFailure(attemptId);
      const afterRead = getReadStarted();
      attempts = new Map(attempts).set(key, { ...accepted, afterRead });
      const addKey = accountMcpStartRequestKey({ serverKey, addAccount: true });
      const saved = savedAdds.get(addKey);
      if (saved?.configId === accepted.configId)
        savedAdds = new Map(savedAdds).set(addKey, {
          ...saved,
          afterRead,
        });
      publish();
      break;
    }
  };
  return {
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return (): void => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => pending,
    getSavedAdds: () => savedAdds,
    getAttempts: () => attempts,
    reconcileCompletion,
    setCatalogRefresh: (next, getStarted) => {
      const changed = refresh !== next;
      refresh = next;
      getReadStarted = getStarted;
      if (!changed) return;
      for (const key of expiryReads.keys()) clearExpiryRead(key);
      if (next)
        for (const [key, saved] of savedAdds)
          scheduleExpiryRead(key, saved.expiresAt);
      if (recoveryRead) {
        recoveryRead = undefined;
        readAgain = false;
        publish();
      }
    },
    refreshCatalog,
    refreshForCatalogEvent(completion) {
      if (!refresh) return Promise.resolve();
      if (completion?.outcome === 'connected' && completion.attemptId)
        reconcileCompletion(completion.server, completion.attemptId);
      return savedAdds.size > 0 ||
        [...attempts.values()].some(
          (attempt) => attempt.afterRead !== undefined,
        )
        ? refreshAccountRecovery(true)
        : refreshCatalog();
    },
    isRetryingSavedAdd: () => recoveryRead !== undefined,
    retrySavedAdd: () => refreshAccountRecovery(false),
    retryAddConfigId: (serverKey) => uncertainConfigs.get(serverKey)?.configId,
    recordSavedAdd(serverKey, configId, unconfirmed) {
      if (!refresh || !getReadStarted) return;
      const key = accountMcpStartRequestKey({ serverKey, addAccount: true });
      const scope = { configId, afterRead: getReadStarted() };
      const expiresAt = Date.now() + MCP_OAUTH_FLOW_TTL_MS;
      savedAdds = new Map(savedAdds).set(key, {
        ...scope,
        expiresAt,
        ...(unconfirmed && { unconfirmed }),
      });
      if (unconfirmed) uncertainConfigs.set(serverKey, scope);
      else uncertainConfigs.delete(serverKey);
      scheduleExpiryRead(key, expiresAt);
      if (recoveryRead) {
        readAgain = true;
        publish();
      } else {
        void refreshAccountRecovery(false);
      }
    },
    observeAccounts(accounts, read) {
      if (read == null) return;
      // The retry can still be unconfirmed after a complete absence unlocked
      // Add. Retire its exact ID when a later complete read finds that row.
      for (const [serverKey, retry] of uncertainConfigs) {
        if (read <= retry.afterRead) continue;
        if (
          accounts.some(
            (row) =>
              row.serverKey === serverKey && row.configId === retry.configId,
          )
        ) {
          uncertainConfigs.delete(serverKey);
        } else {
          uncertainConfigs.set(serverKey, { ...retry, afterRead: read });
        }
      }
      let settledAttempts: Map<string, AccountMcpAttempt> | undefined;
      for (const [key, entry] of attempts) {
        if (entry.afterRead === undefined || read <= entry.afterRead) continue;
        const account = accounts.find(
          (row) =>
            row.serverKey === entry.serverKey &&
            row.configId === entry.configId,
        );
        // A complete absence also settles an account removed after sign-in.
        if (account && isAccountMcpAuthorizationPending(account)) continue;
        settledAttempts ??= new Map(attempts);
        settledAttempts.delete(key);
      }
      if (settledAttempts) attempts = settledAttempts;
      if (savedAdds.size === 0) {
        if (settledAttempts) publish();
        return;
      }
      const next = new Map(savedAdds);
      let changed = false;
      for (const [key, entry] of savedAdds) {
        if (read <= entry.afterRead) continue;
        const account = accounts.find(
          (row) =>
            row.configId === entry.configId &&
            accountMcpStartRequestKey({
              serverKey: row.serverKey,
              addAccount: true,
            }) === key,
        );
        if (!account || !isAccountMcpAuthorizationPending(account)) {
          next.delete(key);
          clearExpiryRead(key);
          changed = true;
        } else if (entry.unconfirmed) {
          next.set(key, {
            configId: entry.configId,
            afterRead: entry.afterRead,
            expiresAt: entry.expiresAt,
            authorizationEnded: true,
          });
          changed = true;
        }
      }
      if (changed) savedAdds = next;
      if (changed || settledAttempts) publish();
    },
    acceptAttempt(serverKey, configId, attemptId) {
      if (!refresh || !getReadStarted) return false;
      const key = accountMcpStartRequestKey({ serverKey, configId });
      const previous = attempts.get(key);
      if (previous !== undefined) ignoreMcpSignInFailure(previous.attemptId);
      const changed = previous !== undefined || attemptId !== undefined;
      if (changed) {
        const next = new Map(attempts);
        if (attemptId === undefined) next.delete(key);
        else next.set(key, { serverKey, configId, attemptId });
        attempts = next;
      }
      const addKey = accountMcpStartRequestKey({ serverKey, addAccount: true });
      if (savedAdds.get(addKey)?.configId !== configId) {
        if (changed) publish();
        return false;
      }
      // A replacement resets the row. Reads started before its acceptance
      // may still contain the previous attempt's denial or connected row.
      const expiresAt = Date.now() + MCP_OAUTH_FLOW_TTL_MS;
      savedAdds = new Map(savedAdds).set(addKey, {
        configId,
        afterRead: getReadStarted(),
        expiresAt,
      });
      scheduleExpiryRead(addKey, expiresAt);
      void refreshAccountRecovery(true);
      publish();
      return true;
    },
    endAuthorization(serverKey, configId, attemptId) {
      const attempt = attempts.get(
        accountMcpStartRequestKey({ serverKey, configId }),
      );
      if (
        !refresh ||
        attempt?.attemptId !== attemptId ||
        attempt.afterRead !== undefined
      )
        return;
      const addKey = accountMcpStartRequestKey({ serverKey, addAccount: true });
      const saved = savedAdds.get(addKey);
      if (saved?.configId !== configId || saved.authorizationEnded) return;
      savedAdds = new Map(savedAdds).set(addKey, {
        ...saved,
        authorizationEnded: true,
      });
      publish();
    },
    clearAttempts() {
      if (attempts.size === 0) return;
      for (const { attemptId } of attempts.values())
        ignoreMcpSignInFailure(attemptId);
      attempts = new Map();
      publish();
    },
    claim(key: string, exactKey = key): (() => void) | null {
      if (
        pending.has(key) ||
        pending.has(exactKey) ||
        savedAdds.has(key) ||
        attempts.get(exactKey)?.afterRead !== undefined
      )
        return null;
      pending = new Set([...pending, key, exactKey]);
      publish();
      let held = true;
      return (): void => {
        if (!held) return;
        held = false;
        const next = new Set(pending);
        next.delete(key);
        next.delete(exactKey);
        pending = next;
        publish();
      };
    },
  };
}

// Account MCP servers that need no sign-in turn on by themselves (REG-3030):
// each server and configuration gets one automatic start per page load, and
// a start a click made counts as that one, so nothing retries in a loop.
const autoStartedServers = new Set<string>();

/**
 * Claims the one automatic start `key` (`serverId/configId`) gets on this
 * page: true the first time, false after.
 */
export function claimMcpAutoStart(key: string): boolean {
  if (autoStartedServers.has(key)) return false;
  autoStartedServers.add(key);
  return true;
}

/** Whether `key` already had its start on this page. */
export function mcpAutoStartClaimed(key: string): boolean {
  return autoStartedServers.has(key);
}
