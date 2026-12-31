import { readdir } from 'node:fs/promises';
import { CanopyClientError } from '@canopy/core-client';
import type { SurfacingTurn } from '@canopy/core-runtime/node/catalog/skill-suggestions/surfacing-state';
import type { StoredSkillSuggestion } from '@canopy/core-runtime/node/catalog/skill-suggestions/registry';
import {
  CORE_CATALOG_SKILL_SUGGESTION_GRANTS,
  CORE_CATALOG_SKILL_SUGGESTION_MAX_ORGANIZATIONS,
  CORE_CATALOG_SKILL_SUGGESTION_MAX_PENDING,
  type CanopyCallerDescriptor,
  type CatalogSkillSuggestionEvent,
  type CatalogSkillSuggestionScanState,
} from '@canopy/protocol/canopy-core';
import type {
  PendingSkillSuggestion,
  ResolveSkillSuggestionRequest,
  SkillSuggestion,
  SkillSuggestionChangedEvent,
  SkillSuggestionOrigin,
} from '@canopy/desktop-shared/lib/skill-suggestions';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import type { ElectronDaemonSession } from '../canopy-runtime/electron-daemon-connection';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import {
  getAppWorkspacesRootDir,
  getDataDir,
  getWorkspacesRootDir,
  isSameDataRoot,
} from '../lib/paths';
import { getWorkspaceContextService } from '../lib/workspace-context-service';
import {
  isSkillSuggestionsEnabled,
  onSkillSuggestionsGateChanged,
} from './feature-gate';
import { memberOrganizationsNow, type MemberOrganizations } from './owners';

export const DAEMON_SKILL_SUGGESTION_PLATFORMS = {
  darwin: true,
  linux: true,
  win32: true,
} as const;

export interface SkillSuggestionResolveResult {
  resolved: boolean;
  action: {
    action: 'shown' | 'dismissed' | 'accepted';
    occurrenceCount: number;
  } | null;
}

export interface SkillSuggestionStatePort {
  epoch(): number;
  readScanState(): Promise<CatalogSkillSuggestionScanState>;
  expireStale(
    epoch: number,
    now: number,
    organizations: MemberOrganizations,
  ): Promise<{ applied: boolean; expiredIds: string[] }>;
  purgeMissingWorkspaces(): Promise<void>;
  markScanned(epoch: number, partition: string, at: number): Promise<boolean>;
  commitScan(
    epoch: number,
    partition: string,
    suggestions: readonly StoredSkillSuggestion[],
  ): Promise<{ applied: boolean; confirmed: number }>;
  backfillStart(
    epoch: number,
    chatIdsSnapshot: readonly string[],
  ): Promise<boolean>;
  backfillAdvance(
    epoch: number,
    nextChatIndex: number,
    chatIdsSnapshot: readonly string[],
  ): Promise<boolean>;
  backfillComplete(epoch: number): Promise<boolean>;
}

export interface SkillSuggestionClient extends SkillSuggestionStatePort {
  getPending(
    origin: SkillSuggestionOrigin,
    windowId: number,
  ): Promise<PendingSkillSuggestion | null>;
  list(): Promise<SkillSuggestion[]>;
  resolve(
    request: ResolveSkillSuggestionRequest,
    windowId: number,
  ): Promise<SkillSuggestionResolveResult>;
  matchTurn(epoch: number, turn: SurfacingTurn): Promise<void>;
  resetForPreferenceOff(): Promise<void>;
  purgeWorkspace(workspaceId: string): Promise<void>;
  clear(origin: SkillSuggestionOrigin): void;
  pendingOrigins(): SkillSuggestionOrigin[];
  subscribe(listener: (event: SkillSuggestionChangedEvent) => void): () => void;
}

export interface SkillSuggestionClientDeps {
  open: (signal: AbortSignal) => Promise<Session>;
  isLatched: () => boolean;
  isEnabled: () => boolean;
  subscribeGate: (listener: () => void) => () => void;
  organizations: () => MemberOrganizations;
  subscribeOrganizations: (listener: () => void) => () => void;
  existingWorkspaces?: () => Promise<ReadonlySet<string> | null>;
  purgeRetryMs?: number;
}

type Session = ElectronDaemonSession<ElectronDaemonClient>;

const PURGE_RETRY_MIN_MS = 5_000;
const PURGE_RETRY_MAX_MS = 5 * 60_000;

const RECENT_PURGES_MAX = 1024;

const originKey = (origin: SkillSuggestionOrigin): string =>
  JSON.stringify([origin.projectId, origin.worktreeId, origin.chatId]);
const copyOrigin = (origin: SkillSuggestionOrigin): SkillSuggestionOrigin => ({
  projectId: origin.projectId,
  worktreeId: origin.worktreeId,
  chatId: origin.chatId,
});
const organizationList = (
  organizations: MemberOrganizations,
): Array<{ id: string; name: string }> =>
  Array.from(organizations, ([id, name]) => ({ id, name }))
    .sort((a, b) => a.id.localeCompare(b.id))
    .slice(0, CORE_CATALOG_SKILL_SUGGESTION_MAX_ORGANIZATIONS);

const boundedShape = (shape: {
  tokens: readonly string[];
  tools: readonly string[];
}): { tokens: string[]; tools: string[] } => ({
  tokens: shape.tokens.slice(0, 200),
  tools: shape.tools.slice(0, 50),
});

async function existingWorkspaceIds(): Promise<ReadonlySet<string> | null> {
  try {
    const roots = await Promise.all(
      [getWorkspacesRootDir(), getAppWorkspacesRootDir()].map((root) =>
        readdir(root, { withFileTypes: true }).catch((error: unknown) => {
          if ((error as { code?: unknown }).code === 'ENOENT') return [];
          throw error;
        }),
      ),
    );
    return new Set(
      roots
        .flat()
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name),
    );
  } catch {
    return null;
  }
}

async function openDaemonSession(signal: AbortSignal): Promise<Session> {
  const { authorityId, canonicalDataRoot } =
    await getElectronDaemonFilesContext();
  if (!(await isSameDataRoot(canonicalDataRoot, getDataDir())))
    throw new Error('Core daemon uses another data folder');
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:skill-suggestions',
    authorityId,
    interfaceKind: 'desktop',
    grants: [CORE_CATALOG_SKILL_SUGGESTION_GRANTS.host],
  };
  return getElectronDaemonConnections().get(caller, signal);
}

const defaultDeps: SkillSuggestionClientDeps = {
  open: openDaemonSession,
  isLatched: () => getElectronDaemonHealth().isLatched(),
  isEnabled: isSkillSuggestionsEnabled,
  subscribeGate: (listener) => onSkillSuggestionsGateChanged(listener),
  organizations: memberOrganizationsNow,
  subscribeOrganizations: (listener) =>
    getWorkspaceContextService().subscribe(listener),
  existingWorkspaces: existingWorkspaceIds,
};

export function createSkillSuggestionClient(
  deps: SkillSuggestionClientDeps = defaultDeps,
): SkillSuggestionClient {
  const owner = new AbortController();
  let mirror = new Map<string, SkillSuggestionOrigin>();
  const listeners = new Set<(event: SkillSuggestionChangedEvent) => void>();
  let stream: AbortController | null = null;
  let opened: Promise<Session> | null = null;
  let epoch = 0;
  const deliveries = new Map<
    string,
    {
      daemonId: string;
      origin: string;
      suggestionId: string;
      windows: Set<number>;
      shownBy?: number;
    }
  >();
  let acked: string | null = null;
  let resetSent = false;
  let watchOrganizations: (() => void) | null = null;

  const notify = (event: SkillSuggestionChangedEvent): void => {
    for (const listener of Array.from(listeners)) {
      listener(event.origin ? { origin: copyOrigin(event.origin) } : {});
    }
  };
  function onEvent(
    { pendingOrigins, changed }: CatalogSkillSuggestionEvent,
    reopened: boolean,
  ): void {
    const previous = mirror;
    mirror = new Map(
      pendingOrigins.map((origin) => [originKey(origin), origin]),
    );
    if (changed) {
      notify({ origin: changed });
      return;
    }
    if (reopened) {
      for (const origin of [...previous.values(), ...pendingOrigins])
        notify({ origin });
    }
    notify({});
  }

  const desired = (): {
    enabled: boolean;
    epoch: number;
    organizations: Array<{ id: string; name: string }>;
  } => ({
    enabled: deps.isEnabled(),
    epoch,
    organizations: organizationList(deps.organizations()),
  });

  let reconciling: Promise<void> | null = null;
  async function reconcile(client: ElectronDaemonClient): Promise<void> {
    for (;;) {
      const next = desired();
      const key = JSON.stringify(next);
      if (acked === key) return;
      reconciling ??= client
        .instruction('core.catalog.skillSuggestion.configure', {
          ...next,
          reset: !resetSent,
          purgedWorkspaceIds: Array.from(recentPurges),
        })
        .then(() => {
          acked = key;
          resetSent = true;
        })
        .finally(() => (reconciling = null));
      await reconciling;
    }
  }

  let resetsWanted = 0;
  let resetsDone = 0;
  const purges = new Set<string>();
  let flushing: Promise<void> | null = null;
  let catchUpWanted = deps.existingWorkspaces !== undefined;
  const recentPurges = new Set<string>();
  const rememberPurge = (workspaceId: string): void => {
    recentPurges.delete(workspaceId);
    recentPurges.add(workspaceId);
    if (recentPurges.size > RECENT_PURGES_MAX) {
      const oldest = recentPurges.values().next().value;
      if (oldest !== undefined) recentPurges.delete(oldest);
    }
  };
  const purgesPending = (): boolean =>
    resetsDone !== resetsWanted || purges.size > 0 || catchUpWanted;
  async function flushPurges(client: ElectronDaemonClient): Promise<void> {
    while (purgesPending() || flushing) {
      flushing ??= (async (): Promise<void> => {
        while (resetsDone !== resetsWanted) {
          const wanted = resetsWanted;
          await client.instruction(
            'core.catalog.skillSuggestion.resetForPreferenceOff',
            {},
          );
          resetsDone = wanted;
        }
        for (const workspaceId of purges) {
          await client.instruction(
            'core.catalog.skillSuggestion.purgeWorkspace',
            { workspaceId },
          );
          rememberPurge(workspaceId);
          purges.delete(workspaceId);
        }
        if (catchUpWanted) {
          catchUpWanted = false;
          try {
            const live = await deps.existingWorkspaces?.();
            if (live) {
              const { purgedWorkspaceIds } = await client.instruction(
                'core.catalog.skillSuggestion.purgeMissingWorkspaces',
                { liveWorkspaceIds: Array.from(live) },
              );
              for (const id of purgedWorkspaceIds) rememberPurge(id);
            }
          } catch (error) {
            catchUpWanted = true;
            throw error;
          }
        }
      })().finally(() => (flushing = null));
      await flushing;
    }
  }
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  const retryMinMs = deps.purgeRetryMs ?? PURGE_RETRY_MIN_MS;
  let retryDelayMs = retryMinMs;
  function retryPurges(): void {
    if (!purgesPending()) return;
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    void flushed().then(
      () => {
        retryDelayMs = retryMinMs;
      },
      () => scheduleRetry(),
    );
  }
  function scheduleRetry(): void {
    if (retryTimer || !purgesPending()) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      retryPurges();
    }, retryDelayMs);
    retryTimer.unref?.();
    retryDelayMs = Math.min(retryDelayMs * 2, PURGE_RETRY_MAX_MS);
  }

  async function call<T>(
    send: (client: ElectronDaemonClient) => Promise<T>,
  ): Promise<T> {
    const { client } = await session();
    await reconcile(client);
    if (!stream && !reopenTimer) openEvents(client);
    try {
      await flushPurges(client);
      return await send(client);
    } catch (error) {
      if (
        !(error instanceof CanopyClientError) ||
        error.payload.code !== 'core.catalog.skillSuggestion.unconfigured'
      )
        throw error;
      acked = null;
      await reconcile(client);
      await flushPurges(client);
      return send(client);
    }
  }
  const flushed = (): Promise<void> => call(() => Promise.resolve());
  const retryLater = (error: unknown): never => {
    scheduleRetry();
    throw error;
  };

  function openEvents(client: ElectronDaemonClient): void {
    stream?.abort();
    const controller = new AbortController();
    stream = controller;
    let handle: { close(): void } | undefined;
    void (async (): Promise<void> => {
      try {
        const events = await client.openStream(
          'core.catalog.skillSuggestion.events',
          {},
          { signal: controller.signal },
        );
        controller.signal.addEventListener('abort', () => events.close(), {
          once: true,
        });
        handle = events;
        let first = true;
        for await (const frame of events.frames) {
          if (stream !== controller) return;
          if (frame.kind !== 'item') continue;
          reopenDelayMs = retryMinMs;
          onEvent(frame.item, first);
          first = false;
        }
      } catch {}
      handle?.close();
      if (stream !== controller) return;
      stream = null;
      onEvent({ pendingOrigins: [], changed: null }, true);
      scheduleReopen();
    })();
  }

  let reopenTimer: ReturnType<typeof setTimeout> | null = null;
  let reopenDelayMs = retryMinMs;
  function scheduleReopen(): void {
    if (reopenTimer) return;
    reopenTimer = setTimeout(() => {
      reopenTimer = null;
      if (stream) return;
      void session()
        .then(({ client }) => {
          if (!stream && !reopenTimer) openEvents(client);
        })
        .catch(() => scheduleReopen());
    }, reopenDelayMs);
    reopenTimer.unref?.();
    reopenDelayMs = Math.min(reopenDelayMs * 2, PURGE_RETRY_MAX_MS);
  }

  function session(): Promise<Session> {
    if (deps.isLatched())
      return Promise.reject(new Error('Core daemon unavailable'));
    opened ??= (async (): Promise<Session> => {
      const next = await deps.open(owner.signal);
      if (!watchOrganizations) {
        let membership = JSON.stringify(desired().organizations);
        watchOrganizations = deps.subscribeOrganizations(() => {
          const current = JSON.stringify(desired().organizations);
          if (membership === current) return;
          membership = current;
          push();
          for (const origin of mirror.values()) notify({ origin });
          notify({});
        });
      }
      next.lease.register('skill-suggestions:events', (_lease, connected) => {
        openEvents(connected);
        retryPurges();
      });
      next.signal.addEventListener('abort', () => {
        if (opened === pending) opened = null;
      });
      return next;
    })();
    const pending = opened;
    pending.catch(() => {
      if (opened === pending) opened = null;
    });
    return pending;
  }

  function push(): void {
    if (!opened) return;
    void opened
      .then(async ({ client }) => {
        await reconcile(client);
        retryPurges();
      })
      .catch(() => undefined);
  }
  deps.subscribeGate(() => {
    epoch += 1;
    deliveries.clear();
    onEvent({ pendingOrigins: [], changed: null }, true);
    push();
  });

  const applied = (result: { applied: boolean }): boolean => result.applied;
  const isMemberOwned = (suggestion: SkillSuggestion): boolean =>
    suggestion.owner.kind === 'personal' ||
    deps.organizations().has(suggestion.owner.organizationId);

  return {
    epoch: () => epoch,
    async getPending(origin, windowId) {
      const observed = epoch;
      if (!deps.isEnabled()) return null;
      try {
        const { pending, daemonId } = await call((client) =>
          client.query('core.catalog.skillSuggestion.getPending', {
            origin: copyOrigin(origin),
            windowId,
          }),
        );
        if (
          observed !== epoch ||
          !pending ||
          !isMemberOwned(pending.suggestion)
        )
          return null;
        const delivery = deliveries.get(pending.id) ?? {
          daemonId,
          origin: originKey(origin),
          suggestionId: pending.suggestion.id,
          windows: new Set<number>(),
        };
        delivery.windows.add(windowId);
        deliveries.set(pending.id, delivery);
        if (deliveries.size > CORE_CATALOG_SKILL_SUGGESTION_MAX_PENDING) {
          const oldest = deliveries.keys().next().value;
          if (oldest !== undefined) deliveries.delete(oldest);
        }
        return pending;
      } catch {
        return null;
      }
    },
    async list() {
      const observed = epoch;
      if (!deps.isEnabled()) return [];
      const { suggestions } = await call((client) =>
        client.query('core.catalog.skillSuggestion.list', {}),
      );
      return observed === epoch ? suggestions.filter(isMemberOwned) : [];
    },
    async resolve(request, windowId) {
      const delivery =
        request.source === 'banner'
          ? deliveries.get(request.pendingId)
          : undefined;
      const matches =
        request.source === 'banner' &&
        delivery &&
        delivery.origin === originKey(request) &&
        delivery.suggestionId === request.suggestionId &&
        delivery.windows.has(windowId) &&
        (delivery.shownBy === undefined || delivery.shownBy === windowId);
      const recovery =
        matches && request.resolution !== 'shown'
          ? { daemonId: delivery.daemonId, epoch }
          : undefined;
      const result = await call((client) =>
        client.instruction('core.catalog.skillSuggestion.resolve', {
          request: { ...request },
          windowId,
          ...(recovery ? { recovery } : {}),
        }),
      );
      if (request.source === 'banner' && matches && result.resolved) {
        if (request.resolution === 'shown') delivery.shownBy = windowId;
        else deliveries.delete(request.pendingId);
      }
      return result;
    },
    async matchTurn(observed, turn) {
      if (observed !== epoch || !deps.isEnabled()) return;
      await call((client) =>
        client.instruction('core.catalog.skillSuggestion.matchTurn', {
          epoch: observed,
          turn: {
            origin: copyOrigin(turn.origin),
            partition: turn.partition,
            turnId: turn.turnId,
            chainId: turn.chainId,
            shape: boundedShape(turn.shape),
            chain: turn.chain ? [...turn.chain] : null,
          },
        }),
      );
    },
    async readScanState() {
      const { state } = await call((client) =>
        client.query('core.catalog.skillSuggestion.readScanState', {}),
      );
      return state;
    },
    expireStale(observed, now, organizations) {
      return call((client) =>
        client.instruction('core.catalog.skillSuggestion.expireStale', {
          epoch: observed,
          now,
          organizations: organizationList(organizations),
        }),
      );
    },
    async purgeMissingWorkspaces() {
      if (deps.existingWorkspaces) catchUpWanted = true;
      await flushed().catch(retryLater);
    },
    async markScanned(observed, partition, at) {
      return applied(
        await call((client) =>
          client.instruction('core.catalog.skillSuggestion.markScanned', {
            epoch: observed,
            partition,
            at,
          }),
        ),
      );
    },
    commitScan(observed, partition, suggestions) {
      return call((client) =>
        client.instruction('core.catalog.skillSuggestion.commitScan', {
          epoch: observed,
          partition,
          suggestions: suggestions.map((entry) => ({
            ...structuredClone(entry),
            members: entry.members.map(boundedShape),
          })),
        }),
      );
    },
    async backfillStart(observed, chatIdsSnapshot) {
      return applied(
        await call((client) =>
          client.instruction('core.catalog.skillSuggestion.backfillStart', {
            epoch: observed,
            chatIdsSnapshot: [...chatIdsSnapshot],
          }),
        ),
      );
    },
    async backfillAdvance(observed, nextChatIndex, chatIdsSnapshot) {
      return applied(
        await call((client) =>
          client.instruction('core.catalog.skillSuggestion.backfillAdvance', {
            epoch: observed,
            nextChatIndex,
            chatIdsSnapshot: [...chatIdsSnapshot],
          }),
        ),
      );
    },
    async backfillComplete(observed) {
      return applied(
        await call((client) =>
          client.instruction('core.catalog.skillSuggestion.backfillComplete', {
            epoch: observed,
          }),
        ),
      );
    },
    async resetForPreferenceOff() {
      resetsWanted += 1;
      await flushed().catch(retryLater);
    },
    async purgeWorkspace(workspaceId) {
      purges.add(workspaceId);
      await flushed().catch(retryLater);
    },
    clear(origin) {
      for (const [id, delivery] of deliveries) {
        if (delivery.origin === originKey(origin)) deliveries.delete(id);
      }
      if (!mirror.has(originKey(origin))) return;
      void call((client) =>
        client.instruction('core.catalog.skillSuggestion.clear', {
          origin: copyOrigin(origin),
        }),
      ).catch(() => undefined);
    },
    pendingOrigins: () => Array.from(mirror.values(), copyOrigin),
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export const skillSuggestionClient = createSkillSuggestionClient();
