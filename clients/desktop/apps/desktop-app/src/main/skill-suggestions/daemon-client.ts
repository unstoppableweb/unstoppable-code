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

// CAN-9911: main's client for the skill suggestions core-daemon owns, on
// every platform. The daemon is the single writer of the state file; this
// client sends each of main's writes as its own typed instruction. No
// fallback: an outage shows no banner and fails a resolution or a scan.
export const DAEMON_SKILL_SUGGESTION_PLATFORMS = {
  darwin: true,
  linux: true,
  win32: true,
} as const;

export interface WorkspacePurgeResult {
  suggestionsRemoved: number;
  matchesRemoved: number;
}

/** What a decided resolution reports for telemetry. */
export interface SkillSuggestionResolveResult {
  resolved: boolean;
  action: {
    action: 'shown' | 'dismissed' | 'accepted';
    occurrenceCount: number;
  } | null;
}

/**
 * The state writes main's scan pass and backfill make, each one typed.
 * `epoch` is the gate epoch the work started under; the daemon refuses a
 * write (`applied: false`) once the gate closed or moved since.
 */
export interface SkillSuggestionStatePort {
  /** The gate epoch now; work captures it when it starts. */
  epoch(): number;
  readScanState(): Promise<CatalogSkillSuggestionScanState>;
  expireStale(
    epoch: number,
    now: number,
    organizations: MemberOrganizations,
  ): Promise<{ applied: boolean; expiredIds: string[] }>;
  /**
   * Purges every workspace the state names that no longer exists: a
   * deletion whose purge never reached the daemon. Kept and retried like a
   * purge; the first call of a run always sends it first.
   */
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
  /** Kept and retried before any later call until the daemon has it. */
  resetForPreferenceOff(): Promise<void>;
  /** Kept and retried before any later call until the daemon has it. */
  purgeWorkspace(workspaceId: string): Promise<WorkspacePurgeResult>;
  /** A disposed chat session's pending banner goes. */
  clear(origin: SkillSuggestionOrigin): void;
  /** Chats with a pending banner, from the daemon's events. */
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
  /** Workspaces that exist; null when they could not be read. */
  existingWorkspaces?: () => Promise<ReadonlySet<string> | null>;
  /** First backoff of a queued purge's retry (tests shorten it). */
  purgeRetryMs?: number;
}

type Session = ElectronDaemonSession<ElectronDaemonClient>;

/** Backoff for a queued purge the daemon has not acknowledged yet. */
const PURGE_RETRY_MIN_MS = 5_000;
const PURGE_RETRY_MAX_MS = 5 * 60_000;

/** Workspaces purged this run that a restarted daemon is told about. */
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

/**
 * A prompt shape as the state keeps it: the registry reads back at most 200
 * tokens and 50 tools per member, so no longer shape ever reaches the daemon.
 */
const boundedShape = (shape: {
  tokens: readonly string[];
  tools: readonly string[];
}): { tokens: string[]; tools: string[] } => ({
  tokens: shape.tokens.slice(0, 200),
  tools: shape.tools.slice(0, 50),
});

/**
 * Every workspace that still exists, app-managed ones (Bots, review and
 * editor chats) included; `null` when either root cannot be read, so the
 * deletion catch-up never purges on a failed read.
 */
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

/** Main's session on its daemon, refused for another data root's daemon. */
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
  // Every gate change moves the epoch; work started before it is refused.
  let epoch = 0;
  // Keep only delivery metadata across daemon reconnects, never banner text.
  // A renderer cannot supply the issuing daemon or attest another window.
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
  // The configuration the daemon last acknowledged; null before any.
  let acked: string | null = null;
  // The first configure of this main drops banners its old windows held.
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
    // A (re)opened stream may differ anywhere: every chat and list refetch.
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

  // Purges the daemon has not acknowledged yet (an opt-out, a deleted
  // workspace), drained in order by one flush before any other call, so an
  // outage at the moment of the purge never keeps the data.
  let resetsWanted = 0;
  let resetsDone = 0;
  const purges = new Set<string>();
  const purged = new Map<string, WorkspacePurgeResult>();
  let flushing: Promise<void> | null = null;
  // A deletion catch-up still to send; the first call of a run always has
  // one, so nothing is read before it.
  let catchUpWanted = deps.existingWorkspaces !== undefined;
  // Workspaces purged this run, passed to a restarted daemon.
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
    // A purge asked for while a flush runs is sent by the next round, and a
    // caller never overtakes a flush still in flight.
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
          purged.set(
            workspaceId,
            await client.instruction(
              'core.catalog.skillSuggestion.purgeWorkspace',
              { workspaceId },
            ),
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
  /**
   * Sends pending purges as soon as the daemon answers again, configuring
   * a restarted daemon that refuses as unconfigured first. A failed attempt
   * retries on a backoff (a resumed lease replays no registration), so an
   * opt-out never waits for a call a closed gate never makes.
   */
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  const retryMinMs = deps.purgeRetryMs ?? PURGE_RETRY_MIN_MS;
  let retryDelayMs = retryMinMs;
  function retryPurges(): void {
    if (!purgesPending()) return;
    // A reconnect or gate change retries now, ahead of the backoff.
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

  // Runs at the acknowledged gate after any pending purge; a restarted
  // daemon refuses as unconfigured and gets the gate again.
  async function call<T>(
    send: (client: ElectronDaemonClient) => Promise<T>,
  ): Promise<T> {
    const { client } = await session();
    await reconcile(client);
    // A stream that just failed reopens on its backoff, never per call: a
    // refused open would otherwise loop through the windows' refetches.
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
  /** Rethrows after arming the backoff retry of what stays queued. */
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
          if (stream !== controller) return; // replaced: stale frames
          if (frame.kind !== 'item') continue;
          // A stream that delivers is healthy: the reopen backoff restarts.
          reopenDelayMs = retryMinMs;
          onEvent(frame.item, first);
          first = false;
        }
      } catch {
        // Unreachable or replaced: the next call reopens it.
      }
      // Ended, not replaced: the mirror is stale. The next call reopens
      // it, and so does a backoff retry (a resumed lease replays nothing).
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
          // A stream that just failed reopens on its backoff, never per call: a
          // refused open would otherwise loop through the windows' refetches.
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
      // Membership changes reach the daemon without waiting for a call.
      if (!watchOrganizations) {
        // Track the local membership independently of configure replies.
        // A departure must reach windows even while a reconnect is pending.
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

  /** Pushes the gate or membership now, so banners drop without a call. */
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
    // Fail closed until the daemon has the new gate: no stale banner shows.
    onEvent({ pendingOrigins: [], changed: null }, true);
    push();
  });

  const applied = (result: { applied: boolean }): boolean => result.applied;
  /** Checked again in main against its membership now, as reads return. */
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
        // An unreachable daemon has no banner to show.
        return null;
      }
    },
    async list() {
      const observed = epoch;
      if (!deps.isEnabled()) return [];
      const { suggestions } = await call((client) =>
        client.query('core.catalog.skillSuggestion.list', {}),
      );
      // A gate change while the read was queued shows nothing, and an
      // organization the person left meanwhile shows none of its own.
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
      // Kept until the daemon acknowledges it, even across an outage.
      resetsWanted += 1;
      await flushed().catch(retryLater);
    },
    async purgeWorkspace(workspaceId) {
      purges.add(workspaceId);
      purged.delete(workspaceId);
      await flushed().catch(retryLater);
      const result = purged.get(workspaceId);
      purged.delete(workspaceId);
      return result ?? { suggestionsRemoved: 0, matchesRemoved: 0 };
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
