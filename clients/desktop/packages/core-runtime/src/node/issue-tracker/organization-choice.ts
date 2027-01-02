import type { CatalogProjectIssueTrackerSetup } from '@canopy/protocol/canopy-core';

const FRESH_FOR_MS = 60_000;
const RETRY_AFTER_MS = 10_000;

export const NO_ORGANIZATION_ISSUE_TRACKER: CatalogProjectIssueTrackerSetup = {
  chosen: null,
  organizationDefault: null,
};

export interface OrganizationIssueTrackerSource {
  readonly accountId: string;
  read(projectId: string): Promise<CatalogProjectIssueTrackerSetup | null>;
  release(): void;
}

export type OrganizationIssueTrackerLookup = (
  projectId: string,
) => Promise<CatalogProjectIssueTrackerSetup>;

export interface OrganizationIssueTrackers {
  readonly read: OrganizationIssueTrackerLookup;
  readonly expire: () => void;
}

interface KnownChoice {
  readonly value: CatalogProjectIssueTrackerSetup;
  readonly freshUntil: number;
}

export function createOrganizationIssueTrackers(options: {
  readonly open: () => Promise<OrganizationIssueTrackerSource | null>;
  readonly reportStale: (error: unknown) => void;
  readonly now?: () => number;
}): OrganizationIssueTrackers {
  const now = options.now ?? Date.now;
  const known = new Map<string, KnownChoice>();
  const pending = new Map<string, Promise<CatalogProjectIssueTrackerSetup>>();
  let generation = 0;
  let lastAccountId: string | null = null;

  const keyOf = (accountId: string, projectId: string): string =>
    JSON.stringify([accountId, projectId]);

  const lastKnown = (
    projectId: string,
    error: unknown,
  ): CatalogProjectIssueTrackerSetup => {
    const last =
      lastAccountId === null
        ? undefined
        : known.get(keyOf(lastAccountId, projectId));
    if (last === undefined) throw error;
    options.reportStale(error);
    return last.value;
  };

  const refresh = async (
    key: string,
    projectId: string,
    source: OrganizationIssueTrackerSource,
  ): Promise<CatalogProjectIssueTrackerSetup> => {
    const started = generation;
    const remember = (
      value: CatalogProjectIssueTrackerSetup,
      freshForMs: number,
    ): CatalogProjectIssueTrackerSetup => {
      if (started === generation)
        known.set(key, { value, freshUntil: now() + freshForMs });
      return value;
    };
    try {
      return remember(
        (await source.read(projectId)) ??
          known.get(key)?.value ??
          NO_ORGANIZATION_ISSUE_TRACKER,
        FRESH_FOR_MS,
      );
    } catch (error) {
      const last = known.get(key);
      if (last === undefined) throw error;
      options.reportStale(error);
      return remember(last.value, RETRY_AFTER_MS);
    } finally {
      source.release();
    }
  };

  return {
    read: async (projectId) => {
      let source: OrganizationIssueTrackerSource | null;
      try {
        source = await options.open();
      } catch (error) {
        return lastKnown(projectId, error);
      }
      lastAccountId = source?.accountId ?? null;
      if (source === null) return NO_ORGANIZATION_ISSUE_TRACKER;
      const key = keyOf(source.accountId, projectId);
      const last = known.get(key);
      if (last !== undefined && now() < last.freshUntil) {
        source.release();
        return last.value;
      }
      const joined = pending.get(key);
      if (joined !== undefined) {
        source.release();
        return joined;
      }
      const reading = refresh(key, projectId, source);
      pending.set(key, reading);
      try {
        return await reading;
      } finally {
        if (pending.get(key) === reading) pending.delete(key);
      }
    },
    expire: () => {
      generation += 1;
      pending.clear();
      for (const [key, { value }] of known)
        known.set(key, { value, freshUntil: 0 });
    },
  };
}
