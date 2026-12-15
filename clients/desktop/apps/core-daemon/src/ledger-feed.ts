import { randomUUID } from 'node:crypto';
import type { CanopyHandlerContext } from '@canopy/core-runtime';
import type { CloudAccountRequestPort } from '@canopy/core-runtime/node/cloud-account/request-port';
import {
  LEDGER_USER_ACTOR_DISPLAY_NAME,
  type LedgerLiveChat,
} from '@canopy/core-runtime/node/ledger/actor-directory';
import type { LedgerCallerBinding } from '@canopy/core-runtime/node/ledger/caller-bindings';
import {
  onLedgerEntryChanged,
  onLedgerSyncChanged,
} from '@canopy/core-runtime/node/ledger/change-events';
import { createLedgerFeedMirrorReader } from '@canopy/core-runtime/node/ledger/feed-mirror-reader';
import {
  LedgerFeedService,
  type LedgerFeedAccount,
  type LedgerFeedLocalScope,
} from '@canopy/core-runtime/node/ledger/feed-service';
import { createLedgerFeedWorkContextReader } from '@canopy/core-runtime/node/ledger/feed-work-context';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '@canopy/core-runtime/node/ledger/host-ports';
import type { LedgerCoreService } from '@canopy/core-runtime/node/ledger/service';
import { ledgerViewScopeForContainer } from '@canopy/core-runtime/node/ledger/view-scope';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  LEDGER_GRANTS,
  LedgerErrorDetailsSchema,
  type CanopySchemaOutput,
  type LEDGER_FEED_QUERY_DEFINITIONS,
  type LedgerContainer,
} from '@canopy/protocol/canopy-core';
import type { LedgerViewResult } from '@canopy/protocol/ledger-view';
import type { DaemonLedgerHost } from './ledger-host';
import type { LedgerHostAsk } from './ledger-lifecycle';

/*
 * The Agent Ledger Feed on core-daemon (CAN-9905 LG-4, folded into LG-3b2,
 * Rulings 20:27 and 21:29 UK Dec 14). This device's scopes come from the
 * daemon's own store, each page read as the local user through a binding
 * registered for that one call; other devices' and teammates' rows come from
 * the mirror through the daemon's cloud custody. Project and task names and
 * live chats are main's, read over the host channel (names only).
 *
 * Every committed change, change in how entries sync, or account change drops
 * the cached first pages; sync runs here, so nothing crosses for that.
 */

type FeedDefinitions = typeof LEDGER_FEED_QUERY_DEFINITIONS;
type FeedHandlers = {
  [Name in keyof FeedDefinitions]: (
    params: CanopySchemaOutput<FeedDefinitions[Name]['params']>,
    context: CanopyHandlerContext,
  ) => Promise<CanopySchemaOutput<FeedDefinitions[Name]['result']>>;
};

export interface DaemonLedgerFeedOptions {
  readonly host: DaemonLedgerHost;
  readonly service: LedgerCoreService;
  /** The daemon's caller bindings, keyed by the principal a call runs as. */
  readonly bindings: Map<string, LedgerCallerBinding>;
  readonly ask: LedgerHostAsk;
  readonly isEnabled: () => boolean;
  /** The daemon's cloud custody; absent without a provisioned account. */
  readonly requests: () => CloudAccountRequestPort | undefined;
}

export interface DaemonLedgerFeed {
  readonly handlers: FeedHandlers;
  close(): void;
}

const USER_AUTHOR_DETAILS = {
  harness: null,
  model: null,
  thinkingEffort: null,
  mode: null,
  pipelineExecutionId: null,
  settingsRevision: null,
  unavailableReason: 'not_applicable',
} as const;

function errorResult(error: unknown): LedgerViewResult<never> {
  if (error instanceof CanopyOperationError) {
    const details = LedgerErrorDetailsSchema.safeParse(error.payload.details);
    return {
      status: 'error',
      reason: details.success ? details.data.reason : 'UNKNOWN',
      message: error.payload.message,
    };
  }
  return {
    status: 'error',
    reason: 'UNKNOWN',
    message: 'The Feed could not be read.',
  };
}

const failed = (message: string): LedgerViewResult<never> => ({
  status: 'error',
  reason: 'UNKNOWN',
  message,
});

export function createDaemonLedgerFeed({
  host,
  service,
  bindings,
  ask,
  isEnabled,
  requests,
}: DaemonLedgerFeedOptions): DaemonLedgerFeed {
  const inactive = Promise.resolve({
    kind: 'refused',
    reason: 'inactive',
  } as const);
  const port: CloudAccountRequestPort = {
    current: () => requests()?.current() ?? inactive,
    request: (input) => requests()?.request(input) ?? inactive,
    onAccountChanged: (listener) =>
      requests()?.onAccountChanged(listener) ?? ((): void => undefined),
  };

  const readAccount = async (): Promise<LedgerFeedAccount> => {
    const current = await port.current().catch(() => null);
    if (current?.kind === 'ready') {
      return current.accountId === null
        ? { kind: 'signed_out' }
        : { kind: 'signed_in', accountId: current.accountId };
    }
    return current !== null &&
      ['inactive', 'no_cloud', 'signed_out'].includes(current.reason)
      ? { kind: 'signed_out' }
      : { kind: 'unknown' };
  };

  /** This device's live scopes; none before the Ledger database exists. */
  const listScopes = async (): Promise<LedgerFeedLocalScope[]> => {
    if (!(await host.databaseMayExist())) return [];
    const records = await host.store().listSyncScopes();
    return records
      .filter((record) => record.scope.lifecycleState !== 'retirement_pending')
      .map((record) => ({
        ledgerId: record.scope.scope.ledgerId,
        accountId: record.scope.accountId,
        container: record.scope.scope.container,
        containerCreatedAt: record.scope.containerCreatedAt,
        archived: record.scope.lifecycleState === 'archived',
        lifecycleState:
          record.scope.lifecycleState === 'archived' ? 'archived' : 'active',
      }));
  };

  const feed = new LedgerFeedService({
    readAccount,
    listScopes,
    viewScope: ledgerViewScopeForContainer,
    mirror: createLedgerFeedMirrorReader(port),
    readWorkContext: createLedgerFeedWorkContextReader(service.actors, {
      workNames: (container) =>
        ask('workNames', { container }) as Promise<{
          projectName: string | null;
          taskName: string | null;
        }>,
      liveChats: (container) =>
        ask('liveChats', { container }) as Promise<readonly LedgerLiveChat[]>,
    }),
  });
  const stops = [
    onLedgerEntryChanged((): void => feed.invalidate()),
    onLedgerSyncChanged((): void => feed.invalidate()),
    port.onAccountChanged((): void => feed.invalidate()),
  ];

  /**
   * Runs one read of a local scope as the local user, through a binding
   * registered for that call only and holding only `core.ledger.read`.
   */
  const asLocalUser = async <Value>(
    incarnation: { container: LedgerContainer; containerCreatedAt: string },
    context: CanopyHandlerContext,
    clientInstanceId: string,
    read: (context: CanopyHandlerContext) => Promise<Value>,
  ): Promise<LedgerViewResult<Value>> => {
    if (!isEnabled()) return { status: 'unavailable', reason: 'disabled' };
    const key = randomUUID();
    bindings.set(key, {
      bindingId: key,
      container: incarnation.container,
      containerCreatedAt: incarnation.containerCreatedAt,
      actor: {
        kind: 'user',
        originKey: 'local',
        displayName: LEDGER_USER_ACTOR_DISPLAY_NAME,
      },
      role: 'user',
      authorDetails: USER_AUTHOR_DETAILS,
      runtimeGeneration: 0,
      registeredAt: Date.now(),
      expiresAt: null,
    });
    try {
      const value = await read({
        ...context,
        metadata: {},
        caller: {
          principalId: key,
          clientInstanceId,
          authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
          interfaceKind: 'desktop',
          grants: [LEDGER_GRANTS.read],
        },
      });
      return { status: 'ok', value };
    } catch (error) {
      return errorResult(error);
    } finally {
      bindings.delete(key);
    }
  };

  const handlers: FeedHandlers = {
    'core.ledger.feed.search': async (
      { request, clientInstanceId },
      context,
    ) => {
      if (!isEnabled())
        return { result: { status: 'unavailable', reason: 'disabled' } };
      try {
        return {
          result: await feed.search(request, {
            searchScope: async (_scope, params, incarnation) =>
              (await host.databaseMayExist())
                ? asLocalUser(incarnation, context, clientInstanceId, (as) =>
                    service.searchEntries(params, as),
                  )
                : {
                    status: 'ok',
                    value: {
                      entries: [],
                      nextCursor: null,
                      hasMore: false,
                      watermark: '0',
                      actors: [],
                    },
                  },
          }),
        };
      } catch {
        return { result: failed("Couldn't load the Feed.") };
      }
    },
    'core.ledger.feed.work': async ({ request, clientInstanceId }, context) => {
      if (!isEnabled())
        return { result: { status: 'unavailable', reason: 'disabled' } };
      try {
        if (!(await host.databaseMayExist())) {
          const empty = { rows: [], actors: [], actorHosts: {} };
          return {
            result: {
              status: 'ok',
              value: { ...empty, olderCount: 0, truncated: false },
            },
          };
        }
        return {
          result: await feed.listWork(request, {
            listRollups: (params, incarnation) =>
              asLocalUser(incarnation, context, clientInstanceId, (as) =>
                service.listRollups(params, as),
              ),
          }),
        };
      } catch (error) {
        return { result: errorResult(error) };
      }
    },
    'core.ledger.feed.entry.get': async ({ entryId, historyCursor }) => {
      if (!isEnabled())
        return { result: { status: 'unavailable', reason: 'disabled' } };
      try {
        return {
          result: await feed.getEntry({
            entryId,
            ...(historyCursor === undefined ? {} : { historyCursor }),
          }),
        };
      } catch {
        return { result: failed("Couldn't load this entry.") };
      }
    },
  } as FeedHandlers;

  return {
    handlers,
    close(): void {
      stops.splice(0).forEach((stop) => stop());
    },
  };
}
