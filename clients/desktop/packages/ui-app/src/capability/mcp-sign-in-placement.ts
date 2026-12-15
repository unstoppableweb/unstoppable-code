import {
  McpAccountScopeRefusal,
  type McpAccountProjectEffect,
} from './accountMcpProjects';

// ---------------------------------------------------------------------------
// "All projects" chosen while signing in (CAN-8552, CAN-7661 slice 6), shared
// by the desktop and the web. Nothing is armed on the server while the person
// signs in: one record holds the choice, and once the account it names is
// connected, one claim is made through the host's Projects editor writer.
// Only the record decides; mounts and sign-in recovery never create, end or
// delete it. An attempt is its own sign-in: a start of the same account by
// anything else (another entry point, a retry with no choice shown) ends it.
// ---------------------------------------------------------------------------

/** How long after its start a sign-in may still place its account. */
export const MCP_SIGN_IN_PLACEMENT_WINDOW_MS = 30 * 60_000;
/** How long an outcome waits to be seen. */
const KEEP_ENDED_MS = 24 * 60 * 60_000;
const MAX_RECORDS = 20;
const STORAGE_KEY = 'canopy.mcpSignInPlacements.v1';

export type McpSignInPlacementChoice = 'all' | 'specific';

/** What the person is told; a sign-in that never connected says nothing. */
export type McpSignInPlacementOutcome =
  | 'placed'
  | 'scope-switched'
  | 'held'
  | 'failed'
  | 'expired';

const OUTCOMES: readonly McpSignInPlacementOutcome[] = [
  'placed',
  'scope-switched',
  'held',
  'failed',
  'expired',
];

export interface McpSignInPlacement {
  /** Also the claim's id, so every send of it replays one claim. */
  readonly attemptId: string;
  /** The signed-in account the choice was made under. */
  readonly accountKey: string;
  readonly serverKey: string;
  /** The account being signed in, fixed before the sign-in starts. */
  readonly configId: string;
  readonly scopeKey: string;
  /** The scope's claim when the choice was shown. */
  readonly expectedClaimId: string | null;
  readonly startedAt: number;
  readonly state:
    | 'waiting'
    | 'claiming'
    | { readonly outcome: McpSignInPlacementOutcome; readonly at: number };
  /** The account a claim was sent for, once `claiming`. */
  readonly connectionId?: string;
  /**
   * Its own sign-in started (a start carrying `attemptId` was noted). One
   * refused before it started never claims: a row that connects then is
   * another sign-in's.
   */
  readonly started?: true;
}

/** What a host sees now, for {@link mcpSignInPlacementStep}. */
export interface McpSignInPlacementObserved {
  readonly now: number;
  /** The signed-in account; null when the host can't tell right now. */
  readonly accountKey: string | null;
  /** The scope the host shows, once settled; null while it restores it. */
  readonly scopeKey: string | null;
  /** The person's accounts of every server; null while unread. */
  readonly accounts:
    | readonly {
        readonly id: string;
        readonly serverKey: string;
        readonly configId: string;
        readonly status: string;
      }[]
    | null;
}

export type McpSignInPlacementStep =
  | { readonly kind: 'wait' }
  /** `outcome` null: ends without a word. */
  | { readonly kind: 'end'; readonly outcome: McpSignInPlacementOutcome | null }
  | { readonly kind: 'claim'; readonly connectionId: string };

/**
 * What a waiting record does now. It claims only for the signed-in account
 * it was made under, in the scope it was made in, within its window, once
 * its own account row is connected; the claim names that row.
 */
export function mcpSignInPlacementStep(
  placement: McpSignInPlacement,
  observed: McpSignInPlacementObserved,
): McpSignInPlacementStep {
  if (placement.state !== 'waiting') return { kind: 'wait' };
  if (
    observed.accountKey !== null &&
    observed.accountKey !== placement.accountKey
  )
    return { kind: 'end', outcome: null };
  if (observed.scopeKey === null || observed.accounts === null)
    return { kind: 'wait' };
  if (observed.scopeKey !== placement.scopeKey)
    return { kind: 'end', outcome: 'scope-switched' };
  const row = observed.accounts.find(
    (account) =>
      account.serverKey === placement.serverKey &&
      account.configId === placement.configId,
  );
  const connected = row?.status === 'CONNECTED' && placement.started === true;
  if (observed.now > placement.startedAt + MCP_SIGN_IN_PLACEMENT_WINDOW_MS)
    return { kind: 'end', outcome: connected ? 'expired' : null };
  return connected && row
    ? { kind: 'claim', connectionId: row.id }
    : { kind: 'wait' };
}

function isString(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max;
}

function isTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function parseState(state: unknown): McpSignInPlacement['state'] | null {
  if (state === 'waiting' || state === 'claiming') return state;
  if (typeof state !== 'object' || state === null) return null;
  if (!('outcome' in state) || !('at' in state)) return null;
  const { outcome, at } = state;
  const known = OUTCOMES.find((candidate) => candidate === outcome);
  return known !== undefined && isTime(at) ? { outcome: known, at } : null;
}

/** One stored record, checked as it is read; anything else is dropped. */
function parsePlacement(value: unknown): McpSignInPlacement | null {
  if (typeof value !== 'object' || value === null) return null;
  const get = (key: string): unknown =>
    Object.prototype.hasOwnProperty.call(value, key)
      ? Object.getOwnPropertyDescriptor(value, key)?.value
      : undefined;
  const state = parseState(get('state'));
  const attemptId = get('attemptId');
  const accountKey = get('accountKey');
  const serverKey = get('serverKey');
  const configId = get('configId');
  const scopeKey = get('scopeKey');
  const expectedClaimId = get('expectedClaimId');
  const startedAt = get('startedAt');
  const connectionId = get('connectionId');
  const started = get('started');
  if (
    state === null ||
    (state === 'claiming' && !isString(connectionId, 64)) ||
    !isString(attemptId, 64) ||
    !isString(accountKey, 200) ||
    !isString(serverKey, 256) ||
    !isString(configId, 256) ||
    !isString(scopeKey, 200) ||
    !(expectedClaimId === null || isString(expectedClaimId, 64)) ||
    !isTime(startedAt)
  )
    return null;
  return {
    attemptId,
    accountKey,
    serverKey,
    configId,
    scopeKey,
    expectedClaimId,
    startedAt,
    state,
    // A send cut off by a reload is sent again under its key.
    ...(isString(connectionId, 64) ? { connectionId } : {}),
    ...(started === true ? { started } : {}),
  };
}

/** Where a host keeps its records across reloads: the tab's session storage. */
export type McpSignInPlacementStorage = Pick<Storage, 'getItem' | 'setItem'>;

export interface McpSignInPlacementBegin {
  readonly attemptId: string;
  readonly accountKey: string;
  readonly serverKey: string;
  readonly configId: string;
  readonly scopeKey: string;
  readonly expectedClaimId: string | null;
  readonly choice: McpSignInPlacementChoice;
  /**
   * {@link McpSignInPlacementStore.contextRevision} when the choice was made,
   * for a host that awaits before recording it: a context change meanwhile
   * ends it as `scope-switched`.
   */
  readonly contextRevision?: number;
}

export interface McpSignInPlacementStore {
  readonly subscribe: (listener: () => void) => () => void;
  readonly getSnapshot: () => readonly McpSignInPlacement[];
  /**
   * Records a choice as its sign-in starts. It replaces a waiting choice for
   * the same account, and clears that server's shown outcome; Specific
   * projects records nothing.
   */
  readonly begin: (input: McpSignInPlacementBegin) => void;
  /**
   * A settled context the host now shows: waiting records of another
   * signed-in account end without a word (all of them for `accountChanged`,
   * a switch whose key the host doesn't know), then those of another scope
   * end `scope-switched`. Both are final, so returning revives nothing.
   */
  readonly noteContext: (context: {
    readonly accountKey?: string;
    readonly accountChanged?: boolean;
    readonly scopeKey: string | null;
  }) => void;
  /** Counts the context changes {@link noteContext} has seen. */
  readonly contextRevision: () => number;
  /**
   * A sign-in of one account starts, for the attempt `attemptId` (null: no
   * choice went with it). Every other attempt of that account that isn't
   * bound to its connected row yet ends without a word: the row that
   * connects now is this sign-in's, never theirs.
   */
  readonly noteSignInStart: (start: {
    readonly serverKey: string;
    readonly configId: string;
    readonly attemptId: string | null;
  }) => void;
  /** Waiting to claiming for `connectionId`, once: only its taker sends. */
  readonly take: (
    attemptId: string,
    connectionId: string,
  ) => McpSignInPlacement | null;
  readonly end: (
    attemptId: string,
    outcome: McpSignInPlacementOutcome | null,
  ) => void;
  readonly dismiss: (attemptId: string) => void;
}

export function createMcpSignInPlacementStore(
  storage: McpSignInPlacementStorage | null,
  now: () => number = Date.now,
): McpSignInPlacementStore {
  const listeners = new Set<() => void>();
  const read = (): McpSignInPlacement[] => {
    try {
      const raw = storage?.getItem(STORAGE_KEY);
      const parsed: unknown = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed)
        ? parsed.flatMap((item) => parsePlacement(item) ?? [])
        : [];
    } catch {
      return [];
    }
  };
  let records: readonly McpSignInPlacement[] = read();
  let revision = 0;
  let lastContext: string | null = null;
  const commit = (next: readonly McpSignInPlacement[]): void => {
    const cutoff = now() - KEEP_ENDED_MS;
    // A claim nothing could settle for a day goes without a word.
    records = next.filter((record) =>
      record.state === 'waiting'
        ? true
        : record.state === 'claiming'
          ? record.startedAt > cutoff
          : record.state.at > cutoff,
    );
    // Over the cap, the oldest outcomes go first.
    while (records.length > MAX_RECORDS) {
      const oldest = records.findIndex(
        (record) => typeof record.state !== 'string',
      );
      records = records.filter((_, index) => index !== Math.max(0, oldest));
    }
    try {
      storage?.setItem(STORAGE_KEY, JSON.stringify(records));
    } catch {
      // Storage full or off: the record still lives for this page.
    }
    for (const listener of [...listeners]) listener();
  };
  const ended = (
    record: McpSignInPlacement,
    outcome: McpSignInPlacementOutcome,
  ): McpSignInPlacement => ({ ...record, state: { outcome, at: now() } });
  return {
    subscribe: (listener) => {
      listeners.add(listener);
      return (): void => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => records,
    begin: (input) => {
      const { choice, contextRevision } = input;
      const kept = records.filter(
        (record) =>
          !(
            record.accountKey === input.accountKey &&
            record.serverKey === input.serverKey &&
            (typeof record.state !== 'string' ||
              (record.state === 'waiting' &&
                record.configId === input.configId))
          ),
      );
      // Only these fields: a record is never started before its own start.
      const record: McpSignInPlacement = {
        attemptId: input.attemptId,
        accountKey: input.accountKey,
        serverKey: input.serverKey,
        configId: input.configId,
        scopeKey: input.scopeKey,
        expectedClaimId: input.expectedClaimId,
        startedAt: now(),
        state: 'waiting',
      };
      commit(
        choice !== 'all'
          ? kept
          : [
              ...kept,
              contextRevision === undefined || contextRevision === revision
                ? record
                : ended(record, 'scope-switched'),
            ],
      );
    },
    contextRevision: () => revision,
    noteSignInStart: ({ serverKey, configId, attemptId }) => {
      let changed = false;
      const next = records.flatMap((record): McpSignInPlacement[] => {
        if (record.attemptId === attemptId) {
          if (record.started === true) return [record];
          changed = true;
          return [{ ...record, started: true }];
        }
        if (
          record.serverKey !== serverKey ||
          record.configId !== configId ||
          record.connectionId !== undefined
        )
          return [record];
        changed = true;
        return [];
      });
      if (changed) commit(next);
    },
    noteContext: ({ accountKey, accountChanged = false, scopeKey }) => {
      // Any change counts, even one that comes back: A to B to A is two.
      const context = accountChanged
        ? null
        : `${accountKey ?? ''}\n${scopeKey ?? ''}`;
      if (context === null || context !== lastContext) revision += 1;
      lastContext = context;
      let changed = false;
      const next = records.flatMap((record): McpSignInPlacement[] => {
        // A claim already sent was admitted; it settles as it lands.
        if (record.state !== 'waiting') return [record];
        if (
          accountChanged ||
          (accountKey !== undefined && record.accountKey !== accountKey)
        ) {
          changed = true;
          return [];
        }
        if (scopeKey === null || record.scopeKey === scopeKey) return [record];
        changed = true;
        return [ended(record, 'scope-switched')];
      });
      if (changed) commit(next);
    },
    take: (attemptId, connectionId) => {
      const record = records.find((item) => item.attemptId === attemptId);
      if (record?.state !== 'waiting') return null;
      const taken: McpSignInPlacement = {
        ...record,
        state: 'claiming',
        connectionId,
      };
      commit(records.map((item) => (item === record ? taken : item)));
      return taken;
    },
    end: (attemptId, outcome) => {
      commit(
        records.flatMap((record) =>
          record.attemptId !== attemptId || typeof record.state !== 'string'
            ? [record]
            : outcome === null
              ? []
              : [ended(record, outcome)],
        ),
      );
    },
    dismiss: (attemptId) => {
      commit(records.filter((record) => record.attemptId !== attemptId));
    },
  };
}

/** The scope's claim as the host reads it now, for the signed-in account. */
export interface McpSignInPlacementScopeRead {
  readonly accountKey: string;
  readonly claimId: string | null;
}

/** The host's Projects editor writer and scope read, for one claim. */
export interface McpSignInPlacementPort {
  /** Claims for `accountKey`, the signed-in account the record was made under. */
  readonly claim: (
    effect: Extract<McpAccountProjectEffect, { kind: 'claim' }>,
    serverKey: string,
    accountKey: string,
  ) => Promise<void>;
  /**
   * The scope's claim of `serverKey`, read afresh; `releaseHold` names a
   * claim the server refused for good. Null when it can't be read.
   */
  readonly read: (request: {
    readonly serverKey: string;
    readonly scopeKey: string;
    readonly releaseHold?: string;
  }) => Promise<McpSignInPlacementScopeRead | null>;
}

/**
 * Makes the claim and reads what the server holds after it, whatever the
 * send answered (a replayed success may be older than a takeover): this
 * claim current is placed, another one is held. A send with no answer goes
 * once more under the same key, which replays. Only a refusal, or a read
 * that shows no claim of ours, is a failure; with no read at all nothing is
 * decided (null), and the record stays `claiming` to be sent again.
 */
export async function settleMcpSignInPlacementClaim(
  placement: McpSignInPlacement,
  connectionId: string,
  port: McpSignInPlacementPort,
): Promise<McpSignInPlacementOutcome | null> {
  const { attemptId, serverKey, scopeKey, expectedClaimId } = placement;
  let refused = false;
  let accepted = false;
  for (let send = 0; send < 2 && !refused && !accepted; send += 1) {
    try {
      await port.claim(
        {
          kind: 'claim',
          scopeKey,
          connectionId,
          claimId: attemptId,
          expectedClaimId,
          excludedProjectIds: [],
          excludedFills: {},
        },
        serverKey,
        placement.accountKey,
      );
      accepted = true;
    } catch (error) {
      refused = error instanceof McpAccountScopeRefusal && error.definite;
    }
  }
  const after = await port
    .read({
      serverKey,
      scopeKey,
      ...(refused ? { releaseHold: attemptId } : {}),
    })
    .catch(() => null);
  if (after === null) return refused ? 'failed' : null;
  if (after.claimId === attemptId) return 'placed';
  // An accepted claim since replaced was held by whichever came after it.
  return after.claimId !== null &&
    (accepted || after.claimId !== expectedClaimId)
    ? 'held'
    : 'failed';
}

/**
 * The outcome to show for a server, for the signed-in account, while the
 * account it was about is listed and connected: its own row once it claimed
 * for one, else the row of its configuration (any other sign-in of that
 * configuration ended the record as it started). A sign-in that never
 * connected says nothing.
 */
export function mcpSignInPlacementOutcomeFor(
  records: readonly McpSignInPlacement[],
  accountKey: string | null,
  serverKey: string,
  accounts: readonly {
    readonly id: string;
    readonly serverKey: string;
    readonly configId: string;
    readonly status: string;
  }[],
): {
  readonly attemptId: string;
  readonly outcome: McpSignInPlacementOutcome;
  readonly scopeKey: string;
} | null {
  if (accountKey === null) return null;
  for (const record of [...records].reverse()) {
    if (
      record.accountKey === accountKey &&
      record.serverKey === serverKey &&
      typeof record.state !== 'string' &&
      accounts.some(
        (account) =>
          account.serverKey === serverKey &&
          account.configId === record.configId &&
          account.status === 'CONNECTED' &&
          (record.connectionId === undefined ||
            account.id === record.connectionId),
      )
    )
      return {
        attemptId: record.attemptId,
        outcome: record.state.outcome,
        scopeKey: record.scopeKey,
      };
  }
  return null;
}

/**
 * The placement a curated connector's card offers beside its Connect (Rule
 * P, CAN-8552): a sign-in carries a placement only when the person saw its
 * choice for that sign-in. The choice shows while nothing backs the card,
 * neither a connected copy nor an account connection, and only the Connect
 * beside it begins an attempt. Every other sign-in of the card ('Connect to
 * account' moving a device copy, a reconnect, a setup or OAuth-app retry)
 * carries the attempt it was given, or none.
 */
export function mcpSignInPlacementBesideConnect<T>(
  placement: T | null,
  card: { readonly connected: boolean; readonly accountConnection: boolean },
): T | null {
  return card.connected || card.accountConnection ? null : placement;
}
