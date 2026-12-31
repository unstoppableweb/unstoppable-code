import { randomUUID } from 'node:crypto';
import {
  CORE_INTEGRATION_ACCOUNT_PROXY_MAX_SESSION_ACCOUNTS,
  CORE_INTEGRATION_ACCOUNT_PROXY_SESSION_ACCOUNTS_INSTRUCTION_DEFINITIONS,
  CORE_INTEGRATION_ACCOUNT_PROXY_SESSION_ACCOUNTS_QUERY_DEFINITIONS,
  type CoreIntegrationAccountProxySessionAccount,
  type CoreIntegrationAccountProxySessionAccountsListResult,
  type CoreIntegrationAccountProxySessionAccountsRecordParams,
  type CoreIntegrationAccountProxySessionAccountsRecordResult,
} from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import {
  canopyCancelledError,
  canopyPermissionDeniedError,
} from '../../runtime/errors';
import { isDesktopPeerCaller } from '../../runtime/dispatch-tag-scope';

/*
 * `core.integration.accountProxy.sessionAccounts.*` (CAN-9912 L6 row 33):
 * in-memory LRU registry tracking which account-proxy accounts served each
 * chat session's requests.
 *
 * Parity with `apps/desktop-app/src/main/account-proxy/attribution.ts`:
 * - Bounded to MAX_SESSIONS (500) sessions, evicting least-recently-updated.
 * - Ignores `ephemeral:` unaddressable helper sessions.
 * - Moving a session to another connectionId resets its account counts
 *   (because `authIndex` is scoped to one proxy connection).
 * - `movesChat !== false` advances `lastAuthIndex` (`current: true`).
 * - Returns accounts sorted descending by `requests`.
 */

export const ACCOUNT_PROXY_SESSION_ATTRIBUTION_MAX_SESSIONS = 500;
export const ACCOUNT_PROXY_SESSION_ATTRIBUTION_MAX_PUBLISHERS = 8;
export const ACCOUNT_PROXY_SESSION_ATTRIBUTION_UNADDRESSABLE_PREFIX =
  'ephemeral:';

interface AccountRecord {
  requests: number;
  label: string | null;
  provider: string | null;
}

interface SessionRecord {
  connectionId: string;
  lastAuthIndex: string | null;
  readonly accounts: Map<string, AccountRecord>;
}

export interface AccountProxySessionAttributionStore {
  readonly storeInstanceId: string;
  record(
    input: Omit<
      CoreIntegrationAccountProxySessionAccountsRecordParams,
      '_meta'
    >,
  ): CoreIntegrationAccountProxySessionAccountsRecordResult;
  list(sessionId: string): CoreIntegrationAccountProxySessionAccountsListResult;
}

export interface AccountProxySessionAttributionStoreOptions {
  readonly storeInstanceId?: string;
  readonly maxSessions?: number;
  readonly maxPublishers?: number;
}

function projectSessionAccounts(
  record: SessionRecord | undefined,
): CoreIntegrationAccountProxySessionAccount[] {
  if (!record) return [];
  return Array.from(record.accounts.entries())
    .map(([authIndex, account]) => ({
      connectionId: record.connectionId,
      authIndex,
      requests: account.requests,
      current: authIndex === record.lastAuthIndex,
      label: account.label,
      provider: account.provider,
    }))
    .sort((a, b) => b.requests - a.requests);
}

export function createAccountProxySessionAttributionStore(
  options: AccountProxySessionAttributionStoreOptions = {},
): AccountProxySessionAttributionStore {
  const storeInstanceId = options.storeInstanceId ?? randomUUID();
  const maxSessions =
    options.maxSessions ?? ACCOUNT_PROXY_SESSION_ATTRIBUTION_MAX_SESSIONS;
  const maxPublishers =
    options.maxPublishers ?? ACCOUNT_PROXY_SESSION_ATTRIBUTION_MAX_PUBLISHERS;

  const sessions = new Map<string, SessionRecord>();
  const lastSeqByPublisher = new Map<string, number>();

  const list = (
    sessionId: string,
  ): CoreIntegrationAccountProxySessionAccountsListResult => ({
    storeInstanceId,
    accounts: projectSessionAccounts(sessions.get(sessionId)),
  });

  const record = (
    input: Omit<
      CoreIntegrationAccountProxySessionAccountsRecordParams,
      '_meta'
    >,
  ): CoreIntegrationAccountProxySessionAccountsRecordResult => {
    if (input.publisherId !== undefined && input.seq !== undefined) {
      const lastSeq = lastSeqByPublisher.get(input.publisherId);
      if (lastSeq !== undefined && input.seq <= lastSeq) {
        return {
          storeInstanceId,
          recorded: false,
          accounts: projectSessionAccounts(sessions.get(input.sessionId)),
        };
      }
      lastSeqByPublisher.delete(input.publisherId);
      lastSeqByPublisher.set(input.publisherId, input.seq);
      while (lastSeqByPublisher.size > maxPublishers) {
        const oldest = lastSeqByPublisher.keys().next().value;
        if (oldest === undefined) break;
        lastSeqByPublisher.delete(oldest);
      }
    }

    if (
      input.sessionId.startsWith(
        ACCOUNT_PROXY_SESSION_ATTRIBUTION_UNADDRESSABLE_PREFIX,
      )
    ) {
      return {
        storeInstanceId,
        recorded: false,
        accounts: [],
      };
    }

    if (input.replaceAccounts === undefined && input.authIndex === undefined) {
      return {
        storeInstanceId,
        recorded: false,
        accounts: projectSessionAccounts(sessions.get(input.sessionId)),
      };
    }

    const existing = sessions.get(input.sessionId);
    if (existing) {
      // Map order is insertion order; re-inserting marks this session most recent.
      sessions.delete(input.sessionId);
    } else if (sessions.size >= maxSessions) {
      const leastRecent = sessions.keys().next().value;
      if (leastRecent !== undefined) sessions.delete(leastRecent);
    }

    if (input.replaceAccounts !== undefined) {
      const accounts = new Map<string, AccountRecord>();
      let lastAuthIndex: string | null = null;
      for (const item of input.replaceAccounts) {
        if (
          accounts.size >= CORE_INTEGRATION_ACCOUNT_PROXY_MAX_SESSION_ACCOUNTS
        )
          break;
        accounts.set(item.authIndex, {
          requests: Math.min(Number.MAX_SAFE_INTEGER, item.requests),
          label: item.label ?? null,
          provider: item.provider ?? null,
        });
        if (item.current) lastAuthIndex = item.authIndex;
      }
      const replaced: SessionRecord = {
        connectionId: input.connectionId,
        lastAuthIndex,
        accounts,
      };
      sessions.set(input.sessionId, replaced);
      return {
        storeInstanceId,
        recorded: true,
        accounts: projectSessionAccounts(replaced),
      };
    }

    const authIndex = input.authIndex;
    if (authIndex === undefined) {
      if (existing) sessions.set(input.sessionId, existing);
      return {
        storeInstanceId,
        recorded: false,
        accounts: projectSessionAccounts(existing),
      };
    }

    let entry = existing;
    if (!entry || entry.connectionId !== input.connectionId) {
      entry = {
        connectionId: input.connectionId,
        lastAuthIndex: null,
        accounts: new Map(),
      };
    }
    sessions.set(input.sessionId, entry);

    let account = entry.accounts.get(authIndex);
    if (!account) {
      if (
        entry.accounts.size >=
        CORE_INTEGRATION_ACCOUNT_PROXY_MAX_SESSION_ACCOUNTS
      ) {
        // Bound per-session cardinality to the wire schema ceiling.
        const oldestAccount = entry.accounts.keys().next().value;
        if (oldestAccount !== undefined) entry.accounts.delete(oldestAccount);
      }
      account = { requests: 0, label: null, provider: null };
      entry.accounts.set(authIndex, account);
    }

    const increment = input.requests ?? 1;
    account.requests = Math.min(
      Number.MAX_SAFE_INTEGER,
      account.requests + increment,
    );
    if (input.label !== undefined && input.label !== null) {
      account.label = input.label;
    }
    if (input.provider !== undefined && input.provider !== null) {
      account.provider = input.provider;
    }
    if (input.movesChat !== false) {
      entry.lastAuthIndex = authIndex;
    }

    return {
      storeInstanceId,
      recorded: true,
      accounts: projectSessionAccounts(entry),
    };
  };

  return { storeInstanceId, record, list };
}

/**
 * `core.integration.accountProxy.sessionAccounts.*` for the launching
 * desktop's proven peer.
 */
export function createCoreAccountProxySessionAccountsModule(
  store: AccountProxySessionAttributionStore = createAccountProxySessionAttributionStore(),
): RuntimeModule {
  return defineRuntimeModule({
    name: 'core.integration.accountProxy.sessionAccounts',
    plane: 'core',
    definitions: {
      queries:
        CORE_INTEGRATION_ACCOUNT_PROXY_SESSION_ACCOUNTS_QUERY_DEFINITIONS,
      instructions:
        CORE_INTEGRATION_ACCOUNT_PROXY_SESSION_ACCOUNTS_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {
        'core.integration.accountProxy.sessionAccounts.list': (
          params,
          context,
        ) => {
          if (!isDesktopPeerCaller(context.caller))
            throw canopyPermissionDeniedError(
              'Only the launching desktop reads its account proxy session accounts.',
            );
          if (context.signal.aborted) throw canopyCancelledError();
          return Promise.resolve(store.list(params.sessionId));
        },
      },
      instructions: {
        'core.integration.accountProxy.sessionAccounts.record': (
          params,
          context,
        ) => {
          if (!isDesktopPeerCaller(context.caller))
            throw canopyPermissionDeniedError(
              'Only the launching desktop records account proxy session accounts.',
            );
          if (context.signal.aborted) throw canopyCancelledError();
          return Promise.resolve(store.record(params));
        },
      },
      streams: {},
    },
  });
}
