import { useEffect, useMemo, useRef, useState } from 'react';

export interface PublicCollectionShareFreshness {
  contentHash: string;
  itemCounts?: { skills: number; plugins: number };
  updatedAt?: string;
  authorUsername?: string;
}

export type PublicCollectionShareLoad = (remoteId: string) => Promise<unknown>;

interface FreshnessSource {
  sharedSource?: {
    remoteId: string;
    contentHash?: string;
    fromPublicShare?: boolean;
  };
}

interface FreshnessRequest {
  key: string;
  remoteId: string;
}

export const PUBLIC_COLLECTION_FRESHNESS_MAX_READS = 50;
const CONCURRENCY = 4;
const TIMEOUT_MS = 10_000;

export function publicCollectionFreshnessKey(
  remoteId: string,
  installedContentHash: string,
): string {
  return JSON.stringify([remoteId, installedContentHash]);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

export function parsePublicCollectionFreshness(
  remoteId: string,
  value: unknown,
): PublicCollectionShareFreshness | null {
  if (
    !isRecord(value) ||
    value.entity !== 'collection' ||
    value.externalId !== remoteId ||
    typeof value.contentHash !== 'string' ||
    value.contentHash.length === 0
  )
    return null;
  const counts = value.itemCounts;
  const skills = isRecord(counts) ? counts.skills : undefined;
  const plugins = isRecord(counts) ? counts.plugins : undefined;
  const customSkills = isRecord(counts) ? counts.customSkills : undefined;
  return {
    contentHash: value.contentHash,
    ...(isCount(skills) && isCount(plugins) && isCount(customSkills)
      ? { itemCounts: { skills: skills + customSkills, plugins } }
      : {}),
    ...(typeof value.updatedAt === 'string'
      ? { updatedAt: value.updatedAt }
      : {}),
    ...(typeof value.authorUsername === 'string' &&
    value.authorUsername.trim().length > 0
      ? { authorUsername: value.authorUsername.trim() }
      : {}),
  };
}

export function publicCollectionFreshnessRequests(
  collections: readonly FreshnessSource[],
): FreshnessRequest[] {
  const requests = new Map<string, FreshnessRequest>();
  for (const { sharedSource: source } of collections) {
    if (source?.fromPublicShare !== true || !source.contentHash) continue;
    const key = publicCollectionFreshnessKey(
      source.remoteId,
      source.contentHash,
    );
    if (!requests.has(key))
      requests.set(key, { key, remoteId: source.remoteId });
  }
  return [...requests.values()];
}

function withTimeout(
  read: Promise<unknown>,
  timeoutMs: number,
): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs);
  });
  return Promise.race([read, timeout]).finally(() => clearTimeout(timer));
}

export async function loadPublicCollectionFreshness(
  requests: readonly FreshnessRequest[],
  load: PublicCollectionShareLoad,
  onSettled: (
    key: string,
    value: PublicCollectionShareFreshness | null,
  ) => void,
  options: {
    concurrency?: number;
    timeoutMs?: number;
    isActive?: () => boolean;
  } = {},
): Promise<void> {
  let cursor = 0;
  const timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
  async function worker(): Promise<void> {
    for (;;) {
      if (options.isActive?.() === false) return;
      const request = requests[cursor++];
      if (!request) return;
      let value: PublicCollectionShareFreshness | null = null;
      try {
        value = parsePublicCollectionFreshness(
          request.remoteId,
          await withTimeout(load(request.remoteId), timeoutMs),
        );
      } catch {}
      onSettled(request.key, value);
    }
  }
  const workers = Math.min(options.concurrency ?? CONCURRENCY, requests.length);
  await Promise.all(Array.from({ length: workers }, worker));
}

export function usePublicCollectionShareFreshness(
  collections: readonly FreshnessSource[] | undefined,
  load: PublicCollectionShareLoad | null,
): ReadonlyMap<string, PublicCollectionShareFreshness> {
  const requests = useMemo(
    () => publicCollectionFreshnessRequests(collections ?? []),
    [collections],
  );
  const signature = requests.map((request) => request.key).join('\n');
  const started = useRef(new Set<string>());
  const mounted = useRef(true);
  const [results, setResults] = useState<
    ReadonlyMap<string, PublicCollectionShareFreshness>
  >(() => new Map());

  useEffect(() => {
    mounted.current = true;
    return (): void => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (!load) return;
    const budget = PUBLIC_COLLECTION_FRESHNESS_MAX_READS - started.current.size;
    const pending = requests
      .filter((request) => !started.current.has(request.key))
      .slice(0, Math.max(0, budget));
    if (pending.length === 0) return;
    for (const request of pending) started.current.add(request.key);
    void loadPublicCollectionFreshness(
      pending,
      load,
      (key, value) => {
        if (!value || !mounted.current) return;
        setResults((previous) => new Map(previous).set(key, value));
      },
      { isActive: () => mounted.current },
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signature, load]);

  return results;
}
