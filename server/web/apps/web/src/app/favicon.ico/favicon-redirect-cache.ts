export const FAVICON_REDIRECT_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
export const FAVICON_REDIRECT_CACHE_MAX_ENTRIES = 100;

type FaviconRedirectCacheEntry = {
  expiresAt: number;
  webIconPngUrl: string;
};

export class FaviconRedirectCache {
  private readonly entries = new Map<string, FaviconRedirectCacheEntry>();

  get(cacheKey: string, now: number): string | undefined {
    const entry = this.entries.get(cacheKey);
    if (!entry) return undefined;
    if (entry.expiresAt > now) return entry.webIconPngUrl;

    this.entries.delete(cacheKey);
    return undefined;
  }

  set(cacheKey: string, webIconPngUrl: string, now: number): void {
    this.deleteExpiredEntries(now);

    if (this.entries.has(cacheKey)) {
      this.entries.delete(cacheKey);
    }

    while (this.entries.size >= FAVICON_REDIRECT_CACHE_MAX_ENTRIES) {
      const oldestCacheKey = this.entries.keys().next().value;
      if (oldestCacheKey === undefined) break;
      this.entries.delete(oldestCacheKey);
    }

    this.entries.set(cacheKey, {
      expiresAt: now + FAVICON_REDIRECT_CACHE_TTL_MS,
      webIconPngUrl,
    });
  }

  get size(): number {
    return this.entries.size;
  }

  private deleteExpiredEntries(now: number): void {
    for (const [cacheKey, entry] of this.entries) {
      if (entry.expiresAt <= now) {
        this.entries.delete(cacheKey);
      }
    }
  }
}

export const faviconRedirectCache = new FaviconRedirectCache();
