import type { DaemonCloudEndpoint } from '@canopy/core-runtime/node/cloud-account/daemon';
import {
  callWebCoreJsonRpc,
  releaseFence,
  WEB_CORE_TEARDOWN_TIMEOUT_MS,
  type DaemonCatalogCloudCredentials,
} from './catalog-mcp-curated';

const SYNTHESIZE = 'core.voice.speech.synthesize';
const AVAILABILITY_TTL_MS = 60_000;
const CHECK_TIMEOUT_MS = 10_000;
const FAILURE_BACKOFF_MS = 5_000;

export interface DaemonCloudSpeechAvailabilityOptions {
  readonly cloud: DaemonCloudEndpoint | null;
  readonly readCloudCredentials?: () => Promise<DaemonCatalogCloudCredentials | null>;
  readonly fetch?: typeof fetch;
  readonly buildVersion?: string;
  readonly now?: () => number;
}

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
