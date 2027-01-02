import {
  McpAccountScopeRefusal,
  type McpAccountProjectEffect,
} from './accountMcpProjects';

export const MCP_SIGN_IN_PLACEMENT_WINDOW_MS = 30 * 60_000;
const KEEP_ENDED_MS = 24 * 60 * 60_000;
const MAX_RECORDS = 20;
const STORAGE_KEY = 'canopy.mcpSignInPlacements.v1';

export type McpSignInPlacementChoice = 'all' | 'specific';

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
  readonly attemptId: string;
  readonly accountKey: string;
  readonly serverKey: string;
  readonly configId: string;
  readonly scopeKey: string;
  readonly expectedClaimId: string | null;
  readonly startedAt: number;
  readonly state:
    | 'waiting'
    | 'claiming'
    | { readonly outcome: McpSignInPlacementOutcome; readonly at: number };
  readonly connectionId?: string;
  readonly started?: true;
}

export interface McpSignInPlacementObserved {
  readonly now: number;
  readonly accountKey: string | null;
  readonly scopeKey: string | null;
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
  | { readonly kind: 'end'; readonly outcome: McpSignInPlacementOutcome | null }
  | { readonly kind: 'claim'; readonly connectionId: string };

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
    ...(isString(connectionId, 64) ? { connectionId } : {}),
    ...(started === true ? { started } : {}),
  };
}

export type McpSignInPlacementStorage = Pick<Storage, 'getItem' | 'setItem'>;

export interface McpSignInPlacementBegin {
  readonly attemptId: string;
  readonly accountKey: string;
  readonly serverKey: string;
  readonly configId: string;
  readonly scopeKey: string;
  readonly expectedClaimId: string | null;
  readonly choice: McpSignInPlacementChoice;
  readonly contextRevision?: number;
}

export interface McpSignInPlacementStore {
  readonly subscribe: (listener: () => void) => () => void;
  readonly getSnapshot: () => readonly McpSignInPlacement[];
  readonly begin: (input: McpSignInPlacementBegin) => void;
  readonly noteContext: (context: {
    readonly accountKey?: string;
    readonly accountChanged?: boolean;
    readonly scopeKey: string | null;
  }) => void;
  readonly contextRevision: () => number;
  readonly noteSignInStart: (start: {
    readonly serverKey: string;
    readonly configId: string;
    readonly attemptId: string | null;
  }) => void;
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
    records = next.filter((record) =>
      record.state === 'waiting'
        ? true
        : record.state === 'claiming'
          ? record.startedAt > cutoff
          : record.state.at > cutoff,
    );
    while (records.length > MAX_RECORDS) {
      const oldest = records.findIndex(
        (record) => typeof record.state !== 'string',
      );
      records = records.filter((_, index) => index !== Math.max(0, oldest));
    }
    try {
      storage?.setItem(STORAGE_KEY, JSON.stringify(records));
    } catch {}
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
      const context = accountChanged
        ? null
        : `${accountKey ?? ''}\n${scopeKey ?? ''}`;
      if (context === null || context !== lastContext) revision += 1;
      lastContext = context;
      let changed = false;
      const next = records.flatMap((record): McpSignInPlacement[] => {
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

export interface McpSignInPlacementScopeRead {
  readonly accountKey: string;
  readonly claimId: string | null;
}

export interface McpSignInPlacementPort {
  readonly claim: (
    effect: Extract<McpAccountProjectEffect, { kind: 'claim' }>,
    serverKey: string,
    accountKey: string,
  ) => Promise<void>;
  readonly read: (request: {
    readonly serverKey: string;
    readonly scopeKey: string;
    readonly releaseHold?: string;
  }) => Promise<McpSignInPlacementScopeRead | null>;
}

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
  return after.claimId !== null &&
    (accepted || after.claimId !== expectedClaimId)
    ? 'held'
    : 'failed';
}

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

export function mcpSignInPlacementBesideConnect<T>(
  placement: T | null,
  card: { readonly connected: boolean; readonly accountConnection: boolean },
): T | null {
  return card.connected || card.accountConnection ? null : placement;
}
