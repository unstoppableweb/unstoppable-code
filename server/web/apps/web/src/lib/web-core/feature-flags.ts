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
const MAX_IN_FLIGHT = 1;
const servedKeys = (keys: readonly string[]): string[] =>
  [...new Set(keys.filter(isCoreFeatureFlagKey))].sort();
const StoredParamsSchema = FeatureFlagEventsParamsSchema.extend({
  pump: z.string().optional(),
});
async function currentUser(
  session: WebCoreSession,
): Promise<WebCoreSession['user']> {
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
const ATTACH_MS = 5_000;
const MAX_ATTACH_MS = 60_000;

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
  let pending = true;
  let wake: (() => void) | null = null;
  const onAbort = (): void => wake?.();
  signal.addEventListener('abort', onAbort, { once: true });
  let closed = false;
  let unsubscribe = (): void => {};
  let cancelRetry = (): void => {};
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
  'core.featureFlag.snapshot.get': defineWebCoreOperation(
    'core.featureFlag.snapshot.get',
    SNAPSHOT,
    async ({ session, params }) => {
      const now = await evaluate(session);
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
      if ((params.cursor ?? null) !== null) throw snapshotRequired();
      return {
        from: { daemonEpoch: randomUUID(), sequence: 0 },
        acceptedCursor: null,
        maxInFlight: MAX_IN_FLIGHT,
        storedParams:
          params.keys === undefined ? {} : { keys: servedKeys(params.keys) },
      };
    },
    frames,
    isRealtimeStreamEnabled,
  ),
};
