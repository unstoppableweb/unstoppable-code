import { randomUUID } from 'node:crypto';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import {
  parseServedCampaignConfig,
  type ServedCampaignConfig,
} from '@canopy/protocol/notification-campaigns';
import { STORAGE_OWNERSHIP, assertAdmittedWriter } from '../../storage';
import { renameReplacing } from '../rename-replacing';

/**
 * Hub-served campaign config (CAN-2765), on core-daemon (CAN-9905).
 *
 * Core-daemon fetches, parses, caches and serves the document; Electron main
 * maps it onto its compiled campaign table, which stays the floor when
 * nothing valid has ever been served. Once a document has been fetched and
 * cached, that cached document is served on later launches even offline: a
 * copy change that shipped weeks ago should not undo itself the first time a
 * laptop opens on a plane.
 */

/** The module the `served_campaign_config` row admits as its one writer. */
export const SERVED_CAMPAIGN_CONFIG_WRITER_MODULE =
  'packages/core-runtime/src/node/notifications/campaign-config.ts';

/** `<data>/notification-campaigns.json`, as main's `paths.ts` names it. */
export const SERVED_CAMPAIGN_CONFIG_FILE = 'notification-campaigns.json';

const FETCH_TIMEOUT_MS = 10_000;

// 1 MiB leaves room for all four campaigns with 16 localized variants each.
// Count decoded body bytes, even for compressed or chunked transfers.
const MAX_CAMPAIGN_RESPONSE_BYTES = 1024 * 1024;

class CampaignResponseTooLargeError extends Error {
  readonly code = 'response_too_large';
}

async function readCampaignResponse(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new SyntaxError('Empty campaign config response.');
  const bytes = new Uint8Array(MAX_CAMPAIGN_RESPONSE_BYTES);
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength > bytes.length - length) {
        const error = new CampaignResponseTooLargeError(
          'Campaign config response exceeds 1 MiB.',
        );
        void reader.cancel(error).catch(() => undefined);
        throw error;
      }
      bytes.set(value, length);
      length += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(new TextDecoder().decode(bytes.subarray(0, length)));
}

export interface CampaignConfigSnapshot {
  readonly revision: number;
  readonly document: ServedCampaignConfig | null;
}

export interface CampaignConfigStoreOptions {
  readonly filePath: string;
  /** Unauthenticated GET of the published document; null: no Cloud. */
  readonly url: string | null;
  /** Host platform (core-platform's); only `win32` retries a transient rename. */
  readonly platform: string | null;
  readonly fetch?: typeof fetch;
}

/**
 * Fetch the published campaign config.
 *
 * Unauthenticated on purpose: the endpoint is public because this journey
 * targets users who have often never signed in, and sending a bearer token
 * they do not have would 401 exactly that cohort. See the route handler.
 *
 * Every failure (offline, non-2xx, unparseable body) throws, and the caller
 * keeps whatever document is already served. There is no partial success.
 */
async function fetchServedCampaignConfig(
  url: string,
  fetcher: typeof fetch,
): Promise<unknown> {
  // Bounded: this runs during journey start, and an endpoint that accepts the
  // connection then stalls must not hold the startup path open.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const response = await fetcher(url, {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: controller.signal,
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      throw new Error(`Campaign config request failed: ${response.status}`);
    }
    return await readCampaignResponse(response);
  } finally {
    clearTimeout(timer);
  }
}

export class CampaignConfigStore {
  private snapshot: CampaignConfigSnapshot = { revision: 0, document: null };
  private loading: Promise<void> | null = null;
  private refreshing: Promise<boolean> | null = null;
  private readonly listeners = new Set<(s: CampaignConfigSnapshot) => void>();

  constructor(private readonly options: CampaignConfigStoreOptions) {}

  /** The cached document, read once; then the newest applied one. */
  async get(): Promise<CampaignConfigSnapshot> {
    this.loading ??= this.loadCached();
    await this.loading;
    return this.snapshot;
  }

  onChanged(listener: (s: CampaignConfigSnapshot) => void): () => void {
    this.listeners.add(listener);
    return (): void => void this.listeners.delete(listener);
  }

  /**
   * Apply the cached document, if one is readable and still valid for this
   * build. Invalid cache is ignored rather than deleted: a client rolled back
   * to an older build may not understand a document a newer build cached,
   * and deleting it would lose config the newer build can still use.
   */
  private async loadCached(): Promise<void> {
    try {
      const raw = await readFile(this.options.filePath, 'utf8');
      const parsed = parseServedCampaignConfig(JSON.parse(raw));
      if (parsed !== null && this.snapshot.revision === 0) this.apply(parsed);
    } catch {
      // No cache yet, or unreadable: nothing served.
    }
  }

  private apply(document: ServedCampaignConfig): void {
    this.snapshot = { revision: this.snapshot.revision + 1, document };
    for (const listener of [...this.listeners]) listener(this.snapshot);
  }

  /**
   * Fetch, validate, apply, and cache; concurrent calls share one fetch.
   * Returns whether the served document was applied; on any failure the
   * previous document stays, so a bad deploy or an offline launch degrades
   * to the last good state rather than to nothing.
   */
  refresh(): Promise<boolean> {
    this.refreshing ??= this.fetchAndCache().finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  private async fetchAndCache(): Promise<boolean> {
    const { url } = this.options;
    if (url === null) return false;
    await this.get();
    let parsed: ServedCampaignConfig | null;
    try {
      parsed = parseServedCampaignConfig(
        await fetchServedCampaignConfig(url, this.options.fetch ?? fetch),
      );
    } catch {
      return false;
    }
    if (parsed === null) return false;
    this.apply(parsed);

    // Cache the PARSED document, not the raw response: the raw body can carry
    // unbounded extra keys that still parse, and writing them would put
    // unvalidated bytes on disk under the guise of validated config.
    const filePath = this.options.filePath;
    // randomUUID as well as pid: pid alone collides after wraparound, and a
    // quit mid-write orphans the file.
    const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      assertAdmittedWriter(
        'served_campaign_config',
        'daemon',
        SERVED_CAMPAIGN_CONFIG_WRITER_MODULE,
        STORAGE_OWNERSHIP,
      );
      await mkdir(dirname(filePath), { recursive: true });
      await writeFile(tempPath, `${JSON.stringify(parsed, null, 2)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      });
      await renameReplacing(tempPath, filePath, {
        platform: this.options.platform,
      });
    } catch {
      await unlink(tempPath).catch(() => undefined);
      // The document is served for this session even if caching failed; the
      // next launch simply re-fetches.
    }
    return true;
  }
}
