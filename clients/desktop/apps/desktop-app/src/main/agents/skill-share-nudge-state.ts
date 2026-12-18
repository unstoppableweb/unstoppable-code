import { randomUUID } from 'node:crypto';
import { CanopyClientError } from '@canopy/core-client';
import {
  CORE_CATALOG_SKILL_SHARE_NUDGE_GRANTS,
  type CanopyCallerDescriptor,
  type CatalogSkillShareNudgeEvent,
} from '@canopy/protocol/canopy-core';
import type {
  SkillShareTarget as ShareTarget,
  SkillShareNudgeOrigin,
  PendingSkillShareNudge,
  ResolveSkillShareNudgeRequest,
} from '@canopy/desktop-shared/lib/skill-share-nudge';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import type { ElectronDaemonSession } from '../canopy-runtime/electron-daemon-connection';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { getDataDir, isSameDataRoot } from '../lib/paths';
import {
  isSuggestionAllowed,
  subscribeSuggestionsGate,
  suggestionsGateRevision,
} from '../lib/suggestions-gate';

// CAN-9911: main's client for the share nudges core-daemon owns, on every
// platform. No fallback: an outage shows nothing.
export const DAEMON_SKILL_SHARE_NUDGE_PLATFORMS = {
  darwin: true,
  linux: true,
  win32: true,
} as const;

export interface SkillShareNudgeState {
  recordUse(
    origin: SkillShareNudgeOrigin,
    target: ShareTarget,
    isLive: () => boolean,
  ): Promise<void>;
  hasPending(origin: SkillShareNudgeOrigin): boolean;
  getPending(
    origin: SkillShareNudgeOrigin,
    windowId: number,
  ): Promise<PendingSkillShareNudge | null>;
  resolve(
    request: ResolveSkillShareNudgeRequest,
    windowId: number,
  ): Promise<boolean>;
  clear(origin: SkillShareNudgeOrigin, owner: () => boolean): void;
  subscribe(listener: (origin: SkillShareNudgeOrigin) => void): () => void;
}

type Session = ElectronDaemonSession<ElectronDaemonClient>;

const originKey = (origin: SkillShareNudgeOrigin): string =>
  JSON.stringify([origin.projectId, origin.worktreeId, origin.chatId]);
const copyOrigin = (origin: SkillShareNudgeOrigin): SkillShareNudgeOrigin => ({
  projectId: origin.projectId,
  worktreeId: origin.worktreeId,
  chatId: origin.chatId,
});

/** Main's session on its daemon, refused for another data root's daemon. */
async function openDaemonSession(signal: AbortSignal): Promise<Session> {
  const { authorityId, canonicalDataRoot } =
    await getElectronDaemonFilesContext();
  if (!(await isSameDataRoot(canonicalDataRoot, getDataDir())))
    throw new Error('Core daemon uses another data folder');
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:skill-share-nudge',
    authorityId,
    interfaceKind: 'desktop',
    grants: [CORE_CATALOG_SKILL_SHARE_NUDGE_GRANTS.host],
  };
  return getElectronDaemonConnections().get(caller, signal);
}

export function createSkillShareNudgeClient(
  open: (signal: AbortSignal) => Promise<Session> = openDaemonSession,
  isLatched = (): boolean => getElectronDaemonHealth().isLatched(),
): SkillShareNudgeState {
  const owner = new AbortController();
  let mirror = new Map<string, SkillShareNudgeOrigin>();
  const listeners = new Set<(origin: SkillShareNudgeOrigin) => void>();
  const sessionIds = new WeakMap<() => boolean, string>();
  let stream: AbortController | null = null;
  let opened: Promise<Session> | null = null;
  // The gate revision the daemon last acknowledged; null before any.
  let acked: number | null = null;

  const notify = (origin: SkillShareNudgeOrigin): void => {
    for (const listener of Array.from(listeners)) listener(copyOrigin(origin));
  };
  function onEvent({
    pendingOrigins,
    changed,
  }: CatalogSkillShareNudgeEvent): void {
    const previous = mirror;
    // The mirror updates before listeners fire, so `hasPending` sees it.
    mirror = new Map(
      pendingOrigins.map((origin) => [originKey(origin), origin]),
    );
    // A (re)opened stream may differ anywhere: every affected chat refetches.
    const affected = changed
      ? [changed]
      : [...previous.values(), ...pendingOrigins];
    for (const origin of affected) notify(origin);
  }

  // Every configure resets: the daemon may have missed a gate change.
  let reconciling: Promise<void> | null = null;
  async function reconcile(client: ElectronDaemonClient): Promise<void> {
    while (acked !== suggestionsGateRevision('skill-share')) {
      const revision = suggestionsGateRevision('skill-share');
      reconciling ??= client
        .instruction('core.catalog.skillShareNudge.configure', {
          allowed: isSuggestionAllowed('skill-share'),
          reset: true,
        })
        .then(() => void (acked = revision))
        .finally(() => (reconciling = null));
      await reconciling;
    }
  }

  // Session ends the daemon has not acknowledged yet, drained in order by one
  // flush (the live iterator takes ends arriving meanwhile) before any call.
  const clears = new Map<string, SkillShareNudgeOrigin>();
  let flushing: Promise<void> | null = null;
  function flushClears(client: ElectronDaemonClient): Promise<void> {
    flushing ??= (async (): Promise<void> => {
      for (const [sessionId, origin] of clears) {
        await client.instruction('core.catalog.skillShareNudge.clear', {
          origin,
          sessionId,
        });
        clears.delete(sessionId);
      }
    })().finally(() => (flushing = null));
    return flushing;
  }

  // Runs at the acknowledged gate; a restarted daemon refuses as unconfigured.
  async function call<T>(
    send: (client: ElectronDaemonClient) => Promise<T>,
  ): Promise<T> {
    const { client } = await session();
    await reconcile(client);
    if (!stream) openEvents(client);
    await flushClears(client);
    try {
      return await send(client);
    } catch (error) {
      if (
        !(error instanceof CanopyClientError) ||
        error.payload.code !== 'core.catalog.skillShareNudge.unconfigured'
      )
        throw error;
      acked = null;
      await reconcile(client);
      return send(client);
    }
  }

  function openEvents(client: ElectronDaemonClient): void {
    stream?.abort();
    const controller = new AbortController();
    stream = controller;
    let handle: { close(): void } | undefined;
    void (async (): Promise<void> => {
      try {
        const events = await client.openStream(
          'core.catalog.skillShareNudge.events',
          {},
          { signal: controller.signal },
        );
        controller.signal.addEventListener('abort', () => events.close(), {
          once: true,
        });
        handle = events;
        for await (const frame of events.frames) {
          if (stream !== controller) return; // replaced: stale frames
          if (frame.kind === 'item') onEvent(frame.item);
        }
      } catch {
        // Unreachable or replaced: the next call reopens it.
      }
      // Ended, not replaced: the mirror is stale; the next call reopens it.
      handle?.close();
      if (stream !== controller) return;
      stream = null;
      onEvent({ pendingOrigins: [], changed: null });
    })();
  }

  function session(): Promise<Session> {
    if (isLatched())
      return Promise.reject(new Error('Core daemon unavailable'));
    opened ??= (async (): Promise<Session> => {
      const next = await open(owner.signal);
      next.lease.register('skill-share-nudge:events', (_lease, connected) =>
        openEvents(connected),
      );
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

  subscribeSuggestionsGate(() => {
    // A share gate change empties the mirror, its chats refetch; fail closed.
    if (acked !== suggestionsGateRevision('skill-share'))
      onEvent({ pendingOrigins: [], changed: null });
    if (!opened) return;
    void opened.then(({ client }) => reconcile(client)).catch(() => undefined);
  });

  return {
    async recordUse(origin, target, isLive): Promise<void> {
      if (!isSuggestionAllowed('skill-share') || !isLive()) return;
      let sessionId = sessionIds.get(isLive);
      if (!sessionId) {
        sessionId = randomUUID();
        sessionIds.set(isLive, sessionId);
      }
      // A use observed before a gate change is never counted after it.
      const revision = suggestionsGateRevision('skill-share');
      await call(async (client) => {
        if (revision !== suggestionsGateRevision('skill-share') || !isLive())
          return;
        await client.instruction('core.catalog.skillShareNudge.recordUse', {
          origin: copyOrigin(origin),
          target: { ...target },
          sessionId,
        });
      });
    },
    hasPending: (origin) =>
      isSuggestionAllowed('skill-share') &&
      acked === suggestionsGateRevision('skill-share') &&
      mirror.has(originKey(origin)),
    async getPending(origin, windowId) {
      const revision = suggestionsGateRevision('skill-share');
      if (!isSuggestionAllowed('skill-share')) return null;
      try {
        const { pending } = await call((client) =>
          client.query('core.catalog.skillShareNudge.getPending', {
            origin: copyOrigin(origin),
            windowId,
          }),
        );
        return revision === suggestionsGateRevision('skill-share')
          ? pending
          : null;
      } catch {
        // An unreachable daemon has no nudge to show.
        return null;
      }
    },
    async resolve({ pendingId, target, resolution, ...origin }, windowId) {
      const revision = suggestionsGateRevision('skill-share');
      if (!isSuggestionAllowed('skill-share')) return false;
      const { resolved } = await call((client) =>
        revision !== suggestionsGateRevision('skill-share')
          ? Promise.resolve({ resolved: false })
          : client.instruction('core.catalog.skillShareNudge.resolve', {
              origin: copyOrigin(origin),
              windowId,
              pendingId,
              target: { ...target },
              resolution,
            }),
      );
      return resolved;
    },
    clear(origin, isLive): void {
      // A session that reported no use has no nudge to end.
      const sessionId = sessionIds.get(isLive);
      if (!sessionId) return;
      clears.set(sessionId, copyOrigin(origin));
      void session()
        .then(({ client }) => flushClears(client))
        .catch(() => undefined);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export const skillShareNudgeState = createSkillShareNudgeClient();
