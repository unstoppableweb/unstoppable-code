import type {
  CloudAccountAuthority,
  CloudAccountAuthorityFailure,
} from './authority';
import type { CloudAccountProbe } from './probe';
import {
  hasCloudAccountCredential,
  hasCloudAccountIdentityChanged,
  type CloudAccountEntryJson,
  type CloudAccountRecord,
} from './record';

export type CloudAccountRefreshOutcome =
  | 'applied'
  | 'superseded'
  | 'offline'
  | 'forbidden'
  | 'unauthenticated'
  | 'stale-probe'
  | 'no-key'
  | 'invalid-snapshot'
  | 'inactive'
  | 'unavailable';

export interface CloudAccountRefreshResult {
  readonly outcome: CloudAccountRefreshOutcome;
  readonly billingStatesRefreshed: boolean;
  readonly capabilitiesConfirmed?: boolean;
  readonly failure?: Extract<
    CloudAccountAuthorityFailure,
    { kind: 'unavailable' }
  >;
}

export interface CloudAccountRefreshOptions {
  readonly signal?: AbortSignal;
  readonly expectedAccountId?: string;
  readonly expectedCredentialGeneration?: number;
}

export type CloudAccountSnapshotBuilder = (input: {
  readonly current: CloudAccountRecord;
  readonly capabilities: readonly string[];
  readonly capabilitiesConfirmed?: boolean;
  readonly payload: unknown;
  readonly updatedAt: string;
}) => {
  readonly entry: CloudAccountEntryJson;
  readonly organizationsRefreshed: boolean;
  readonly billingStatesRefreshed: boolean;
} | null;

export interface CloudAccountRefresher {
  refresh(
    signalOrOptions?: AbortSignal | CloudAccountRefreshOptions,
  ): Promise<CloudAccountRefreshResult>;
  start(intervalMs: number): () => void;
  dispose(): Promise<void>;
}

const result = (
  outcome: CloudAccountRefreshOutcome,
  billingStatesRefreshed = false,
): CloudAccountRefreshResult => ({ outcome, billingStatesRefreshed });

export function createCloudAccountRefresher(options: {
  readonly authority: CloudAccountAuthority;
  readonly probe: (
    apiKey: string,
    signal?: AbortSignal,
  ) => Promise<CloudAccountProbe>;
  readonly buildSnapshot: CloudAccountSnapshotBuilder;
  readonly now?: () => Date;
  readonly onResult?: (result: CloudAccountRefreshResult) => void;
}): CloudAccountRefresher {
  const now = options.now ?? ((): Date => new Date());
  const lifetime = new AbortController();
  const active = new Set<Promise<CloudAccountRefreshResult>>();
  const timers = new Set<ReturnType<typeof setInterval>>();
  const pending = new Map<
    string,
    {
      promise: Promise<CloudAccountRefreshResult>;
      waiting: boolean;
      accountId: string | null;
      credentialGeneration: number;
      probeGeneration: number;
    }
  >();

  async function run(
    expected: CloudAccountRecord,
    expectedCredentialGeneration: number,
    sessionProbe: ReturnType<CloudAccountAuthority['beginProbe']>,
    signal: AbortSignal | undefined,
  ): Promise<CloudAccountRefreshResult> {
    const { authority } = options;
    const read = await authority.read();
    if (signal?.aborted) return result('unavailable');
    if (read.kind === 'inactive') return result('inactive');
    if (read.kind !== 'ok') return { ...result('unavailable'), failure: read };
    const entry = read.record;
    if (
      !entry ||
      read.credentialGeneration !== expectedCredentialGeneration ||
      authority.isProbeSuperseded(sessionProbe) ||
      entry.apiKey !== expected.apiKey ||
      hasCloudAccountIdentityChanged(expected, entry)
    )
      return result('stale-probe');
    const probe = await options.probe(entry.apiKey, signal);
    if (signal?.aborted) return result('unavailable');
    if (probe.kind === 'offline') return result('offline');
    if (probe.kind === 'rejected' || probe.kind === 'forbidden') {
      const recorded = await authority.applyProbeResult(
        entry,
        sessionProbe,
        probe.kind,
        signal,
      );
      if (recorded.kind === 'unavailable')
        return { ...result('unavailable'), failure: recorded };
      if (recorded.kind === 'stale') return result('stale-probe');
    }
    if (probe.kind === 'rejected') return result('unauthenticated');
    if (probe.kind === 'forbidden') return result('forbidden');
    const capabilitiesConfirmed = probe.capabilitiesConfirmed !== false;
    const built = options.buildSnapshot({
      current: entry,
      capabilities: probe.capabilities,
      capabilitiesConfirmed,
      payload: probe.payload,
      updatedAt: now().toISOString(),
    });
    if (!built) {
      const recorded = await authority.applyProbeResult(
        entry,
        sessionProbe,
        'unknown',
        signal,
      );
      if (recorded.kind === 'unavailable')
        return { ...result('unavailable'), failure: recorded };
      if (recorded.kind === 'stale') return result('stale-probe');
      return result('invalid-snapshot');
    }
    if (signal?.aborted) return result('unavailable');
    const saved = await authority.saveIfUnchanged(built.entry, entry, {
      probe: sessionProbe,
      ...(signal ? { signal } : {}),
      organizationsRefreshed: built.organizationsRefreshed,
    });
    switch (saved.kind) {
      case 'saved':
        return {
          ...result('applied', built.billingStatesRefreshed),
          capabilitiesConfirmed,
        };
      case 'superseded':
        return result('superseded');
      case 'invalid':
        return result('invalid-snapshot');
      case 'inactive':
        return result('inactive');
      case 'unavailable':
        return { ...result('unavailable'), failure: saved };
    }
  }

  async function refreshOnce(
    signal?: AbortSignal,
    fence: {
      readonly expectedAccountId?: string;
      readonly expectedCredentialGeneration?: number;
    } = {},
  ): Promise<CloudAccountRefreshResult> {
    const sessionProbe = options.authority.beginProbe();
    const read = await options.authority.read();
    if (signal?.aborted) return result('unavailable');
    if (read.kind === 'inactive') return result('inactive');
    if (read.kind !== 'ok') return { ...result('unavailable'), failure: read };
    if (
      (fence.expectedCredentialGeneration !== undefined &&
        read.credentialGeneration !== fence.expectedCredentialGeneration) ||
      (fence.expectedAccountId !== undefined &&
        read.record?.accountId !== fence.expectedAccountId) ||
      options.authority.isProbeSuperseded(sessionProbe)
    )
      return result('stale-probe');
    const expected = read.record;
    if (!hasCloudAccountCredential(expected)) return result('no-key');
    const held = pending.get(expected.apiKey);
    const previous =
      held?.accountId === expected.accountId &&
      held.credentialGeneration === read.credentialGeneration &&
      held.probeGeneration === sessionProbe.generation
        ? held
        : undefined;
    if (previous?.waiting) return previous.promise;
    const entry = {
      promise: Promise.resolve(result('stale-probe')),
      waiting: previous !== undefined,
      accountId: expected.accountId,
      credentialGeneration: read.credentialGeneration,
      probeGeneration: sessionProbe.generation,
    };
    const start = (): Promise<CloudAccountRefreshResult> => {
      entry.waiting = false;
      return run(expected, read.credentialGeneration, sessionProbe, signal);
    };
    entry.promise = (
      previous ? previous.promise.catch(() => undefined).then(start) : start()
    )
      .catch(() => result('unavailable'))
      .then((outcome) => {
        try {
          options.onResult?.(outcome);
        } catch {}
        return outcome;
      })
      .finally(() => {
        if (pending.get(expected.apiKey) === entry)
          pending.delete(expected.apiKey);
      });
    pending.set(expected.apiKey, entry);
    return entry.promise;
  }

  function refresh(
    signalOrOptions?: AbortSignal | CloudAccountRefreshOptions,
  ): Promise<CloudAccountRefreshResult> {
    const opts: CloudAccountRefreshOptions =
      signalOrOptions === undefined
        ? {}
        : signalOrOptions instanceof AbortSignal
          ? { signal: signalOrOptions }
          : signalOrOptions;
    const { signal, expectedAccountId, expectedCredentialGeneration } = opts;
    if (lifetime.signal.aborted || signal?.aborted)
      return Promise.resolve(result('unavailable'));
    const request = refreshOnce(lifetime.signal, {
      ...(expectedAccountId !== undefined ? { expectedAccountId } : {}),
      ...(expectedCredentialGeneration !== undefined
        ? { expectedCredentialGeneration }
        : {}),
    });
    active.add(request);
    void request.finally(() => active.delete(request)).catch(() => undefined);
    if (!signal) return request;
    return new Promise((resolve, reject) => {
      const abort = (): void => resolve(result('unavailable'));
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
      void request.then(
        (outcome) => {
          signal.removeEventListener('abort', abort);
          resolve(outcome);
        },
        (error: unknown) => {
          signal.removeEventListener('abort', abort);
          reject(
            error instanceof Error
              ? error
              : new Error('Account refresh failed.'),
          );
        },
      );
    });
  }

  function start(intervalMs: number): () => void {
    if (!Number.isFinite(intervalMs) || intervalMs < 1_000)
      throw new RangeError('Refresh interval must be at least one second.');
    const controller = new AbortController();
    if (lifetime.signal.aborted) return (): void => undefined;
    const timer = setInterval(() => {
      void refresh(controller.signal);
    }, intervalMs);
    timer.unref?.();
    timers.add(timer);
    void refresh(controller.signal);
    return (): void => {
      clearInterval(timer);
      timers.delete(timer);
      controller.abort();
    };
  }

  return {
    refresh,
    start,
    dispose: async (): Promise<void> => {
      lifetime.abort();
      for (const timer of timers) clearInterval(timer);
      timers.clear();
      await Promise.allSettled([...active]);
    },
  };
}
