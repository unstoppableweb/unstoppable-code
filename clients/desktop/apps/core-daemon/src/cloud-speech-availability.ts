import type { DaemonCloudEndpoint } from '@canopy/core-runtime/node/cloud-account/daemon';
import {
  callWebCoreJsonRpc,
  releaseFence,
  WEB_CORE_TEARDOWN_TIMEOUT_MS,
  type DaemonCatalogCloudCredentials,
} from './catalog-mcp-curated';

/*
 * CAN-9909: `core.voice.speech.availability.get` on core-daemon. The paid
 * cloud voice can speak when the daemon's Cloud account (CAN-6997 custody)
 * is signed in and the hosted web core serves `core.voice.speech.synthesize`
 * to it. Nothing is synthesized here: the exchange stops after the hello.
 * Electron main still opens the synthesis connection itself and keeps its own
 * session-start check (voice-call/cloud-speech-host.ts effectiveCloudTts).
 */

const SYNTHESIZE = 'core.voice.speech.synthesize';
const AVAILABILITY_TTL_MS = 60_000;
/** As main's own check: a stalled web core reads unavailable in 10 s. */
const CHECK_TIMEOUT_MS = 10_000;
/** A failed check is asked again no sooner than this. */
const FAILURE_BACKOFF_MS = 5_000;

export interface DaemonCloudSpeechAvailabilityOptions {
  readonly cloud: DaemonCloudEndpoint | null;
  readonly readCloudCredentials?: () => Promise<DaemonCatalogCloudCredentials | null>;
  readonly fetch?: typeof fetch;
  readonly buildVersion?: string;
  readonly now?: () => number;
}

/**
 * Whether the cloud voice can speak now. One answer per account credential
 * generation for about a minute (a sign-out, switch or re-sign-in reads a
 * new generation); a check that fails reads false for a few seconds.
 */
export function createDaemonCloudSpeechAvailability(
  options: DaemonCloudSpeechAvailabilityOptions,
): () => Promise<boolean> {
  const now = options.now ?? Date.now;
  let cached: {
    readonly key: string;
    readonly available: boolean;
    readonly at: number;
  } | null = null;
  let checking: {
    readonly key: string;
    readonly result: Promise<boolean>;
  } | null = null;

  return async (): Promise<boolean> => {
    const { cloud, readCloudCredentials } = options;
    if (!cloud || !readCloudCredentials) return false;
    const credentials = await readCloudCredentials().catch(() => null);
    if (!credentials) return false;
    const key = JSON.stringify([
      credentials.accountId,
      credentials.fence?.credentialGeneration ?? null,
    ]);
    if (cached?.key === key && now() - cached.at < AVAILABILITY_TTL_MS) {
      releaseFence(credentials.fence);
      return cached.available;
    }
    if (checking?.key === key) {
      releaseFence(credentials.fence);
      return checking.result;
    }
    const entry = {
      key,
      result: callWebCoreJsonRpc({
        cloud,
        credentials,
        method: SYNTHESIZE,
        params: {},
        fetcher: options.fetch ?? globalThis.fetch,
        teardownTimeoutMs: WEB_CORE_TEARDOWN_TIMEOUT_MS,
        clientVersion: options.buildVersion ?? '0.0.0',
        clientName: 'canopy-core-daemon-cloud-speech',
        timeoutMs: CHECK_TIMEOUT_MS,
        idempotency: 'none',
        probe: true,
      })
        .then(
          (served) => {
            // Custody moved on while the answer was in flight: not this
            // account's answer, so neither cached nor reported available.
            if (credentials.fence?.signal.aborted) {
              if (checking === entry) checking = null;
              return false;
            }
            const available = served === true;
            if (checking === entry) {
              cached = { key, available, at: now() };
              checking = null;
            }
            return available;
          },
          () => {
            if (checking !== entry) return false;
            checking = null;
            // A web core failure reads false for a few seconds; a custody
            // change is not one, so the next sign-in asks at once.
            if (!credentials.fence?.signal.aborted)
              cached = {
                key,
                available: false,
                at: now() - AVAILABILITY_TTL_MS + FAILURE_BACKOFF_MS,
              };
            return false;
          },
        )
        .finally(() => releaseFence(credentials.fence)),
    };
    checking = entry;
    return entry.result;
  };
}
