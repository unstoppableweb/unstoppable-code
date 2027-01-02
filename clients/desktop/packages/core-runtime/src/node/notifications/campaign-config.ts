import { randomUUID } from 'node:crypto';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import {
  parseServedCampaignConfig,
  type ServedCampaignConfig,
} from '@canopy/protocol/notification-campaigns';
import { STORAGE_OWNERSHIP, assertAdmittedWriter } from '../../storage';
import { renameReplacing } from '../rename-replacing';

export const SERVED_CAMPAIGN_CONFIG_WRITER_MODULE =
  'packages/core-runtime/src/node/notifications/campaign-config.ts';

export const SERVED_CAMPAIGN_CONFIG_FILE = 'notification-campaigns.json';

const FETCH_TIMEOUT_MS = 10_000;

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
  readonly url: string | null;
  readonly platform: string | null;
  readonly fetch?: typeof fetch;
}

async function fetchServedCampaignConfig(
  url: string,
  fetcher: typeof fetch,
): Promise<unknown> {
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

  async get(): Promise<CampaignConfigSnapshot> {
    this.loading ??= this.loadCached();
    await this.loading;
    return this.snapshot;
  }

  onChanged(listener: (s: CampaignConfigSnapshot) => void): () => void {
    this.listeners.add(listener);
    return (): void => void this.listeners.delete(listener);
  }

  private async loadCached(): Promise<void> {
    try {
      const raw = await readFile(this.options.filePath, 'utf8');
      const parsed = parseServedCampaignConfig(JSON.parse(raw));
      if (parsed !== null && this.snapshot.revision === 0) this.apply(parsed);
    } catch {}
  }

  private apply(document: ServedCampaignConfig): void {
    this.snapshot = { revision: this.snapshot.revision + 1, document };
    for (const listener of [...this.listeners]) listener(this.snapshot);
  }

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

    const filePath = this.options.filePath;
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
    }
    return true;
  }
}
