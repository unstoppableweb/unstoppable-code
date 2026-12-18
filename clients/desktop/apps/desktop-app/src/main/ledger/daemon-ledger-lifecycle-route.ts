import { randomUUID } from 'node:crypto';
import { CanopyClientError } from '@canopy/core-client';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type {
  LedgerAuthorDetails,
  LedgerBoundScopeValue,
  LedgerGlobalOwner,
  LedgerContainer,
  LedgerIncarnation,
  LedgerLifecycleNotice,
  LedgerPublishSummaryParams,
  LedgerSessionEndSchema,
  LedgerSyncControl,
  LedgerSyncControlOrder,
  LEDGER_BOOKKEEPING_INSTRUCTION_DEFINITIONS,
  LEDGER_BOOKKEEPING_QUERY_DEFINITIONS,
  LEDGER_FEED_QUERY_DEFINITIONS,
  LEDGER_LIFECYCLE_QUERY_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import { LEDGER_SYNC_CONTROL_ORDER_SCHEMA_REVISION } from '@canopy/protocol/canopy-core';
import type { z } from 'zod';
import { onLedgerStore } from './daemon-ledger-route';

/*
 * Electron main's participants of the Agent Ledger lifecycle and session-end
 * sweep, sent to core-daemon, which runs them (CAN-9905 LG-3b1, Rulings
 * 16:18 and 16:56 UK Dec 14). Every one is a daemon call over main's own
 * proven-peer session, with nothing done in process: a daemon that cannot
 * take it refuses it as STORAGE_UNAVAILABLE, and the façades keep their
 * never-throwing contracts on top.
 *
 * LG-3b2 adds sync's controls, main's bookkeeping lookups and the title
 * orchestrator's four steps; LG-4 the Feed's three reads.
 */

type CaptureParams = z.input<
  (typeof LEDGER_LIFECYCLE_QUERY_DEFINITIONS)['core.ledger.workspace.capture']['params']
>;

/** On main's Ledger connection, which holds `core.ledger.host`. */
const onLedgerHost = <T>(
  operation: string,
  call: Parameters<typeof onLedgerStore<T>>[1],
): Promise<T> => onLedgerStore(operation, call, 'ledger');

const keyed = (): { readonly idempotencyKey: string } => ({
  idempotencyKey: randomUUID(),
});

export async function captureLedgerWorkspaceOnDaemon(
  params: Omit<CaptureParams, '_meta'>,
): Promise<{ readonly incarnations: readonly LedgerIncarnation[] } | null> {
  const { capture } = await onLedgerHost(
    'core.ledger.workspace.capture',
    (session) =>
      session.query('core.ledger.workspace.capture', params, {
        signal: session.signal,
      }),
  );
  return capture;
}

export async function sendLedgerNoticeToDaemon(
  notice: LedgerLifecycleNotice,
): Promise<void> {
  const _meta = keyed();
  await onLedgerHost('core.ledger.lifecycle.notify', (session) =>
    session.instruction(
      'core.ledger.lifecycle.notify',
      { notice, _meta },
      { metadata: _meta, signal: session.signal },
    ),
  );
}

export async function recordLedgerIntentOnDaemon(
  kind: 'rebind' | 'move',
  from: LedgerIncarnation,
  to: LedgerIncarnation,
  waitMs: number | undefined,
): Promise<'recorded' | 'not_needed' | 'not_durable'> {
  const _meta = keyed();
  const { recording } = await onLedgerHost(
    'core.ledger.intent.record',
    (session) =>
      session.instruction(
        'core.ledger.intent.record',
        { kind, from, to, ...(waitMs === undefined ? {} : { waitMs }), _meta },
        { metadata: _meta, signal: session.signal },
      ),
  );
  return recording;
}

export async function reconcileLedgerOnDaemon(): Promise<
  'settled' | 'incomplete'
> {
  const _meta = keyed();
  const { outcome } = await onLedgerHost(
    'core.ledger.lifecycle.reconcile',
    (session) =>
      session.instruction(
        'core.ledger.lifecycle.reconcile',
        { _meta },
        { metadata: _meta, signal: session.signal },
      ),
  );
  return outcome;
}

export async function endLedgerSessionOnDaemon(
  transition: z.input<typeof LedgerSessionEndSchema>,
): Promise<'recorded' | 'not_needed' | 'failed'> {
  const _meta = keyed();
  const { outcome } = await onLedgerHost(
    'core.ledger.session.ended',
    (session) =>
      session.instruction(
        'core.ledger.session.ended',
        { transition, _meta },
        { metadata: _meta, signal: session.signal },
      ),
  );
  return outcome;
}

/**
 * Sends one sync control. `order` (CAN-9905 A2b) goes out only with an On,
 * Off or stop, and only when the daemon advertises revision 2 or later of the
 * operation: an older daemon rejects unknown params, so it gets exactly the
 * control. Facts, request and guest rebind always go out unordered, as before.
 */
export async function controlLedgerSyncOnDaemon(
  control: LedgerSyncControl,
  order?: LedgerSyncControlOrder,
): Promise<void> {
  const _meta = keyed();
  await onLedgerHost('core.ledger.sync.control', (session) => {
    const ordered =
      order !== undefined &&
      (control.action === 'enable' || control.action === 'stop') &&
      (session.manifest.schemaRevisions?.get('core.ledger.sync.control') ??
        1) >= LEDGER_SYNC_CONTROL_ORDER_SCHEMA_REVISION;
    return session.instruction(
      'core.ledger.sync.control',
      ordered ? { control, order, _meta } : { control, _meta },
      { metadata: _meta, signal: session.signal },
    );
  });
}

/** A container's or a workflow owner's scope, minting it on first use. */
export async function resolveLedgerScopeOnDaemon(
  target:
    | {
        kind: 'incarnation';
        container: LedgerContainer;
        containerCreatedAt: string;
      }
    | { kind: 'global'; owner: LedgerGlobalOwner },
): Promise<LedgerBoundScopeValue> {
  const { scope } = await onLedgerHost('core.ledger.scope.resolve', (session) =>
    session.instruction(
      'core.ledger.scope.resolve',
      { target },
      { signal: session.signal },
    ),
  );
  return scope;
}

type FeedParams<Name extends keyof typeof LEDGER_FEED_QUERY_DEFINITIONS> = Omit<
  z.input<(typeof LEDGER_FEED_QUERY_DEFINITIONS)[Name]['params']>,
  '_meta'
>;
type Result<
  Definitions extends Record<string, { readonly result: z.ZodType }>,
  Name extends keyof Definitions,
> = z.output<Definitions[Name]['result']>;
type TitleQuery<
  Name extends keyof typeof LEDGER_BOOKKEEPING_QUERY_DEFINITIONS,
> = Result<typeof LEDGER_BOOKKEEPING_QUERY_DEFINITIONS, Name>;
type TitleWrite<
  Name extends keyof typeof LEDGER_BOOKKEEPING_INSTRUCTION_DEFINITIONS,
> = Result<typeof LEDGER_BOOKKEEPING_INSTRUCTION_DEFINITIONS, Name>;
type FeedResult<Name extends keyof typeof LEDGER_FEED_QUERY_DEFINITIONS> =
  Result<typeof LEDGER_FEED_QUERY_DEFINITIONS, Name>;
type ScopeLookup = z.input<
  (typeof LEDGER_BOOKKEEPING_QUERY_DEFINITIONS)['core.ledger.scope.get']['params']
>['lookup'];

/** A stored scope, never minted; null when there is none. */
export async function getLedgerScopeOnDaemon(
  lookup: ScopeLookup,
): Promise<LedgerBoundScopeValue | null> {
  const { scope } = await onLedgerHost('core.ledger.scope.get', (session) =>
    session.query(
      'core.ledger.scope.get',
      { lookup },
      { signal: session.signal },
    ),
  );
  return scope;
}

/** Which of these Summary publication keys already hold a receipt. */
export async function listLedgerPublishedKeysOnDaemon(
  ledgerId: string,
  idempotencyKeys: readonly string[],
): Promise<string[]> {
  const { keys } = await onLedgerHost(
    'core.ledger.summary.publishedKeys',
    (session) =>
      session.query(
        'core.ledger.summary.publishedKeys',
        { ledgerId, idempotencyKeys: [...idempotencyKeys] },
        { signal: session.signal },
      ),
  );
  return keys;
}

/**
 * Publishes one Summary snapshot on the daemon, which binds the Summary
 * helper for it (CAN-9905 sumpub). A projection the daemon rejects as
 * invalid stays a typed operation error, so the publisher stops retrying it.
 */
export async function publishLedgerSummaryOnDaemon(
  scope: {
    readonly container: LedgerContainer;
    readonly containerCreatedAt: string;
  },
  author: LedgerAuthorDetails,
  summary: LedgerPublishSummaryParams,
  idempotencyKey: string,
): Promise<void> {
  const operation = 'core.ledger.summary.publishSnapshot';
  await onLedgerHost(operation, (session) =>
    session
      .instruction(
        operation,
        { ...scope, author, summary, _meta: { idempotencyKey } },
        { metadata: { idempotencyKey }, signal: session.signal },
      )
      .catch((error: unknown) => {
        if (
          error instanceof CanopyClientError &&
          error.payload.kind === 'invalid_argument'
        )
          throw new CanopyOperationError(error.payload, error);
        throw error;
      }),
  );
}

/** The title orchestrator's four steps on the daemon (gap fix 3). */
export const LEDGER_PENDING_TITLES_ON_DAEMON = {
  list: async (): Promise<
    TitleQuery<'core.ledger.pendingTitle.list'>['records']
  > =>
    (
      await onLedgerHost('core.ledger.pendingTitle.list', (session) =>
        session.query(
          'core.ledger.pendingTitle.list',
          {},
          { signal: session.signal },
        ),
      )
    ).records,
  read: async (
    ledgerId: string,
    entryId: string,
  ): Promise<TitleQuery<'core.ledger.pendingTitle.read'>['entry']> =>
    (
      await onLedgerHost('core.ledger.pendingTitle.read', (session) =>
        session.query(
          'core.ledger.pendingTitle.read',
          { ledgerId, entryId },
          { signal: session.signal },
        ),
      )
    ).entry,
  attempt: async (
    entryId: string,
  ): Promise<TitleWrite<'core.ledger.pendingTitle.attempt'>['record']> => {
    const _meta = keyed();
    return (
      await onLedgerHost('core.ledger.pendingTitle.attempt', (session) =>
        session.instruction(
          'core.ledger.pendingTitle.attempt',
          { entryId, _meta },
          { metadata: _meta, signal: session.signal },
        ),
      )
    ).record;
  },
  resolve: (
    entryId: string,
    title: string | null,
  ): Promise<TitleWrite<'core.ledger.pendingTitle.resolve'>> => {
    const _meta = keyed();
    return onLedgerHost('core.ledger.pendingTitle.resolve', (session) =>
      session.instruction(
        'core.ledger.pendingTitle.resolve',
        { entryId, title, _meta },
        { metadata: _meta, signal: session.signal },
      ),
    );
  },
};

/** The Feed's three reads (LG-4); a view error is the result's value. */
export const LEDGER_FEED_ON_DAEMON = {
  search: (
    params: FeedParams<'core.ledger.feed.search'>,
  ): Promise<FeedResult<'core.ledger.feed.search'>> =>
    onLedgerHost('core.ledger.feed.search', (session) =>
      session.query('core.ledger.feed.search', params, {
        signal: session.signal,
      }),
    ),
  work: (
    params: FeedParams<'core.ledger.feed.work'>,
  ): Promise<FeedResult<'core.ledger.feed.work'>> =>
    onLedgerHost('core.ledger.feed.work', (session) =>
      session.query('core.ledger.feed.work', params, {
        signal: session.signal,
      }),
    ),
  getEntry: (
    params: FeedParams<'core.ledger.feed.entry.get'>,
  ): Promise<FeedResult<'core.ledger.feed.entry.get'>> =>
    onLedgerHost('core.ledger.feed.entry.get', (session) =>
      session.query('core.ledger.feed.entry.get', params, {
        signal: session.signal,
      }),
    ),
};
