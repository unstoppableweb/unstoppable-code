// ---------------------------------------------------------------------------
// `core.featureFlag.*` on the web core (CAN-4181 F4).
//
// Evaluated per call for the session's own user, through the shared server
// LaunchDarkly client the server gates read. Only the flags the registry
// assigns to core or to both are served; a request never carries a value.
//
// Each open stream owns its epoch and is fed by exactly one pump: the first to
// claim its subscription row holds it for good, so every item comes from one
// pod's LaunchDarkly client, which only moves forward. That pump evaluates
// every item, the opening one included, when it sends it, and holds what it
// sent in memory only. Any other pump of the row (an overlapping or a
// reconnected push stream) ends the stream with snapshotRequired, as does a
// client cursor at open, and the client re-reads the snapshot.
// ---------------------------------------------------------------------------

import 'server-only';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  CORE_FEATURE_FLAG_QUERY_DEFINITIONS,
  CORE_FEATURE_FLAG_STREAM_DEFINITIONS,
  FEATURE_FLAG_ERROR_CODES,
  FeatureFlagEventsParamsSchema,
  FeatureFlagValueSchema,
  type CanopyStreamCursor,
  type FeatureFlagEvent,
  type FeatureFlagProvenance,
} from '@canopy/protocol/canopy-core';
import {
  CLIENT_FEATURE_FLAG_LAUNCHDARKLY_ENABLED_UNAVAILABLE_DEFAULTS,
  CORE_FEATURE_FLAG_KEYS,
  isCoreFeatureFlagKey,
} from '@canopy/protocol/feature-flags';
import { buildBrowserUserFeatureFlagContext } from '@/lib/feature-flags/context';
import {
  onLaunchDarklyServerFlagUpdate,
  variationWithSource,
  type FeatureFlagValueSource,
} from '@/lib/feature-flags/server';
import { prisma } from '@/lib/prisma';
import { isRealtimeStreamEnabled } from '@/lib/realtime/route-support';
import type { WebCoreSession } from '@/lib/web-core/connections';
import {
  defineWebCoreOperation,
  defineWebCoreStream,
  refuse,
  type WebCoreDomainOperation,
  type WebCoreError,
  type WebCoreStreamFrame,
  type WebCoreStreamSource,
} from '@/lib/web-core/operations';

const SNAPSHOT =
  CORE_FEATURE_FLAG_QUERY_DEFINITIONS['core.featureFlag.snapshot.get'];
const EVENTS = CORE_FEATURE_FLAG_STREAM_DEFINITIONS['core.featureFlag.events'];
// One unacknowledged item at a time, so each item is evaluated after the
// previous one is acknowledged, and is current when sent.
const MAX_IN_FLIGHT = 1;
// The keys a stream serves: an interface or unknown key is left out, as
// `narrow` leaves it out.
const servedKeys = (keys: readonly string[]): string[] =>
  [...new Set(keys.filter(isCoreFeatureFlagKey))].sort();
const StoredParamsSchema = FeatureFlagEventsParamsSchema.extend({
  // The pump that holds the row, taken by its first claim.
  pump: z.string().optional(),
});
/**
 * The session's user as they are now, refused as the gate refuses a caller
 * once they can't be loaded or aren't active. The push stream's session is as
 * old as its GET, while the snapshot reads the user per request.
 */
async function currentUser(
  session: WebCoreSession,
): Promise<WebCoreSession['user']> {
  // Imported here: the auth server it loads stays out of every manifest import.
  const { loadCurrentAccountUser } =
    await import('@/lib/account/auth-gate-service');
  const user = await loadCurrentAccountUser(session.user.id);
  if (user === null || user.status !== 'ACTIVE')
    throw refuse(
      'permission_denied',
      'Not allowed to call core.featureFlag.events.',
    );
  return user;
}
// Retries attaching to a shared client that failed to start.
const ATTACH_MS = 5_000;
const MAX_ATTACH_MS = 60_000;

// The evaluator's own error text stays on the server, as on desktop.
const EVALUATOR_ERROR = 'The feature flag evaluator reported an error.';

type Values = Record<string, boolean | number | string>;
type Item = Extract<WebCoreStreamFrame, { readonly kind: 'item' }>;

interface Evaluation {
  readonly values: Values;
  readonly provenance: FeatureFlagProvenance;
  readonly evaluatedAt: string;
}

function provenanceOf(
  sources: readonly FeatureFlagValueSource[],
): FeatureFlagProvenance {
  // `configured`: the operator's static values (CAN-7958). They are the
  // runtime's chosen values, so connected desktops may treat them as
  // confirmed; hosted without a flags file never reports it.
  const initialized = sources.some(
    (source) =>
      source === 'cached' || source === 'live' || source === 'configured',
  );
  if (sources.includes('unavailable'))
    return { status: 'error', initialized, error: EVALUATOR_ERROR };
  return {
    status: initialized ? 'ready' : 'not_configured',
    initialized,
    error: null,
  };
}

/** The core flags, as the server gates read them for the session's user. */
async function evaluate(session: WebCoreSession): Promise<Evaluation> {
  const context = await buildBrowserUserFeatureFlagContext(session.user);
  const keys = [...CORE_FEATURE_FLAG_KEYS];
  const read = await Promise.all(
    keys.map((key) =>
      variationWithSource(key, context, { allowCachedPresentation: true }),
    ),
  );
  const values: Values = {};
  const sources: FeatureFlagValueSource[] = [];
  keys.forEach((key, index) => {
    const entry = read[index];
    if (entry === undefined) return;
    // A value the protocol cannot carry is unavailable; it is never echoed.
    if (FeatureFlagValueSchema.safeParse(entry.value).success) {
      values[key] = entry.value;
      sources.push(entry.source);
    } else {
      values[key] =
        CLIENT_FEATURE_FLAG_LAUNCHDARKLY_ENABLED_UNAVAILABLE_DEFAULTS[key];
      sources.push('unavailable');
    }
  });
  return {
    values,
    provenance: provenanceOf(sources),
    evaluatedAt: new Date().toISOString(),
  };
}

/** Requested keys narrow the served set; any other key is left out. */
function narrow(values: Values, keys: readonly string[] | undefined): Values {
  if (keys === undefined) return { ...values };
  const out: Values = {};
  for (const key of keys)
    if (Object.hasOwn(values, key)) out[key] = values[key];
  return out;
}

const sameProvenance = (
  left: FeatureFlagProvenance,
  right: FeatureFlagProvenance,
): boolean =>
  left.status === right.status &&
  left.initialized === right.initialized &&
  left.error === right.error;

function snapshotRequired(): WebCoreError {
  return refuse(
    'failed_precondition',
    'The feature flag cursor belongs to another stream or is past retention. Read the snapshot, then reopen the stream without a cursor.',
    {
      code: FEATURE_FLAG_ERROR_CODES.SNAPSHOT_REQUIRED,
      details: { reason: 'SNAPSHOT_REQUIRED' },
      retry: { kind: 'after_refresh', resource: 'core.featureFlag.events' },
    },
  );
}

const item = (cursor: CanopyStreamCursor, event: FeatureFlagEvent): Item => ({
  kind: 'item',
  cursor,
  itemId: `featureFlag:${String(cursor.sequence)}`,
  occurredAt: event.evaluatedAt,
  item: event,
});

const frames: WebCoreStreamSource['frames'] = async function* ({
  session,
  params,
  from,
  signal,
}) {
  const stored = StoredParamsSchema.safeParse(params);
  if (!stored.success)
    throw refuse('internal', 'The subscription params are unreadable.');
  // Only the first pump of the row starts it: past the start, what was sent
  // lives in another pass alone.
  if (from.sequence !== 0) {
    yield { kind: 'end', outcome: 'error', error: snapshotRequired().payload };
    return;
  }
  const { keys } = stored.data;
  const pump = randomUUID();
  let held = false;
  let revision = 0;
  let values: Values = {};
  let provenance: FeatureFlagProvenance | null = null;
  // The opening item is the first claim.
  let pending = true;
  let wake: (() => void) | null = null;
  const onAbort = (): void => wake?.();
  signal.addEventListener('abort', onAbort, { once: true });
  let closed = false;
  let unsubscribe = (): void => {};
  let cancelRetry = (): void => {};
  /**
   * The next event, built once the pump has room to send it: the first claim
   * takes the row for this pump, or ends the stream when another pump holds
   * it. Each claim reloads the user (the push stream's session is as old as
   * its GET), evaluates, and answers the event; 'skip' when nothing changed,
   * which moves nothing; null once the row ended or is gone, as its end frame
   * stands.
   */
  const claim = async (rowId: number): Promise<Item | 'skip' | null> => {
    pending = false;
    const endedOrGone = async (): Promise<boolean> => {
      const row = await prisma.webCoreSubscription.findUnique({
        where: { id: rowId },
        select: { endedAt: true },
      });
      return row === null || row.endedAt !== null;
    };
    if (!held) {
      // One conditional UPDATE: the check and the take, across pods.
      const taken = await prisma.$executeRaw`
        UPDATE "web_core_subscriptions"
        SET "params" = jsonb_set("params", '{pump}', to_jsonb(${pump}::text))
        WHERE "id" = ${rowId}
          AND "ended_at" IS NULL
          AND "params" -> 'pump' IS NULL`;
      if (taken === 0) {
        if (await endedOrGone()) return null;
        throw snapshotRequired();
      }
      held = true;
    }
    const user = await currentUser(session);
    const now = await evaluate({ ...session, user });
    const next = narrow(now.values, keys);
    const changed: Values = {};
    for (const [key, value] of Object.entries(next))
      if (provenance === null || values[key] !== value) changed[key] = value;
    if (
      provenance !== null &&
      Object.keys(changed).length === 0 &&
      sameProvenance(provenance, now.provenance)
    )
      return 'skip';
    // Ended during the evaluation: another pump's end frame stands.
    if (await endedOrGone()) return null;
    revision += 1;
    values = next;
    provenance = now.provenance;
    return item(
      { daemonEpoch: from.daemonEpoch, sequence: revision },
      {
        revision,
        changed,
        provenance: now.provenance,
        evaluatedAt: now.evaluatedAt,
      },
    );
  };
  const onUpdate = (key: string): void => {
    if (!isCoreFeatureFlagKey(key)) return;
    pending = true;
    wake?.();
  };
  // A shared client that failed to start announces nothing, so attaching is
  // retried while the stream is open, and re-evaluates once it attaches.
  const attach = async (delayMs: number): Promise<void> => {
    const attached = await onLaunchDarklyServerFlagUpdate(onUpdate);
    if (closed) {
      attached?.();
      return;
    }
    if (attached) {
      unsubscribe = attached;
      pending = true;
      wake?.();
      return;
    }
    const timer = setTimeout(
      () => void attach(Math.min(delayMs * 2, MAX_ATTACH_MS)),
      delayMs,
    );
    timer.unref();
    cancelRetry = () => clearTimeout(timer);
  };
  try {
    // Registered before the opening item, so no change after it is missed.
    await attach(ATTACH_MS);
    while (!signal.aborted) {
      if (pending) {
        yield { kind: 'claim', claim };
        continue;
      }
      await new Promise<void>((resolve) => {
        wake = resolve;
        if (pending || signal.aborted) resolve();
      });
      wake = null;
    }
  } finally {
    closed = true;
    cancelRetry();
    unsubscribe();
    signal.removeEventListener('abort', onAbort);
  }
};

export const WEB_CORE_FEATURE_FLAG_OPERATIONS: Readonly<
  Record<string, WebCoreDomainOperation>
> = {
  // No `available`: the connection route already sits behind the cloud
  // surface gate, and reading the caller's own flags opens nothing more.
  'core.featureFlag.snapshot.get': defineWebCoreOperation(
    'core.featureFlag.snapshot.get',
    SNAPSHOT,
    async ({ session, params }) => {
      const now = await evaluate(session);
      // Each read is a fresh evaluation; revisions count within a stream.
      return {
        revision: 0,
        flags: narrow(now.values, params.keys),
        provenance: now.provenance,
        evaluatedAt: now.evaluatedAt,
      };
    },
  ),
  'core.featureFlag.events': defineWebCoreStream(
    'core.featureFlag.events',
    EVENTS,
    async ({ params }) => {
      // A new stream owns a new epoch, so any cursor is another stream's.
      if ((params.cursor ?? null) !== null) throw snapshotRequired();
      return {
        from: { daemonEpoch: randomUUID(), sequence: 0 },
        acceptedCursor: null,
        maxInFlight: MAX_IN_FLIGHT,
        // The served keys alone: unknown, interface and repeated keys (and the
        // refused cursor) never reach the row. No keys stays every flag.
        storedParams:
          params.keys === undefined ? {} : { keys: servedKeys(params.keys) },
      };
    },
    frames,
    // Items reach the client only over the connection's push stream.
    isRealtimeStreamEnabled,
  ),
};
