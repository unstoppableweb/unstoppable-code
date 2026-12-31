import {
  CORE_ORG_PROJECT_CATALOG_GRANTS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import type { OrgProjectPreference } from '@canopy/protocol/org-projects';
import {
  serializeWorkspaceContext,
  type DesktopOrgProjectCatalogSnapshot,
  type OrgProjectCatalogError,
  type WorkspaceContext,
} from '@canopy/desktop-shared/types';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import type { ElectronDaemonSession } from '../canopy-runtime/electron-daemon-connection';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { getInstallId } from '../lib/install-identity';
import { organizationProjectsAvailable } from '../local-only/hosted-features';
import { reconcileOrgProjectPrivateMemory } from './org-project-private-memory-reconcile';

export type { DesktopOrgProjectCatalogSnapshot } from '@canopy/desktop-shared/types';

/*
 * CAN-9912 L6 A1: Electron main's client for the org project catalog, which
 * the core daemon owns (`core.orgProject.catalog.*`). It keeps the interface
 * its callers used, a mirror for synchronous `peek`, and the W5 private-memory
 * reconcile. There is no in-process fetch: a daemon outage answers `offline`.
 */

export interface OrgProjectCatalogRefreshOptions {
  /** Fetch without `If-None-Match`. */
  force?: boolean;
  /** First ask the server to re-read the organization's GitHub repositories. */
  repositories?: boolean;
}

export interface OrgProjectCatalogService {
  initialize(): Promise<void>;
  /** The cached snapshot for a context; refreshes in the background when stale. */
  list(context: WorkspaceContext): Promise<DesktopOrgProjectCatalogSnapshot>;
  /**
   * The mirrored snapshot for a context, or `null` while it has no answer yet.
   * Never asks the daemon, so readers driven by the broadcast stay quiet.
   */
  peek(context: WorkspaceContext): DesktopOrgProjectCatalogSnapshot | null;
  refresh(
    context: WorkspaceContext,
    options?: OrgProjectCatalogRefreshOptions,
  ): Promise<DesktopOrgProjectCatalogSnapshot>;
  setPreference(
    context: WorkspaceContext,
    projectId: string,
    preference: OrgProjectPreference,
  ): Promise<DesktopOrgProjectCatalogSnapshot>;
  subscribe(
    listener: (snapshot: DesktopOrgProjectCatalogSnapshot) => void,
  ): () => void;
  dispose(): void;
}

/** Cloud reads and writes through the daemon's request port: every platform. */
export const DAEMON_ORG_PROJECT_CATALOG_PLATFORMS = {
  darwin: true,
  linux: true,
  win32: true,
} as const;

type Session = ElectronDaemonSession<ElectronDaemonClient>;

const STREAM_KEY = 'org-project-catalog:events';

function emptySnapshot(
  context: WorkspaceContext,
  error: OrgProjectCatalogError,
): DesktopOrgProjectCatalogSnapshot {
  return {
    context: serializeWorkspaceContext(context),
    revision: '',
    projects: [],
    fetchedAt: new Date(0).toISOString(),
    stale: true,
    error,
  };
}

export function createOrgProjectCatalogService(): OrgProjectCatalogService {
  const mirror = new Map<string, DesktopOrgProjectCatalogSnapshot>();
  const listeners = new Set<
    (snapshot: DesktopOrgProjectCatalogSnapshot) => void
  >();
  let owner = new AbortController();
  let stream: AbortController | null = null;
  let installId: string | null = null;
  let opened: Promise<Session> | null = null;
  let initialized: Promise<void> | null = null;

  function onEvent(snapshot: DesktopOrgProjectCatalogSnapshot | null): void {
    if (snapshot === null) {
      mirror.clear();
      return;
    }
    // The mirror updates before listeners fire, so `peek` sees the change.
    mirror.set(snapshot.context, snapshot);
    void reconcileOrgProjectPrivateMemory(snapshot);
    for (const listener of Array.from(listeners)) listener(snapshot);
  }

  function openEvents(client: ElectronDaemonClient): void {
    stream?.abort();
    const controller = new AbortController();
    stream = controller;
    void (async (): Promise<void> => {
      try {
        const handle = await client.openStream(
          'core.orgProject.catalog.events',
          { installId },
          { signal: controller.signal },
        );
        controller.signal.addEventListener('abort', () => handle.close(), {
          once: true,
        });
        for await (const frame of handle.frames) {
          if (frame.kind === 'item') onEvent(frame.item.snapshot);
        }
      } catch {
        // Unreachable or replaced: the lease reconnect opens a new stream.
      }
    })();
  }

  function session(): Promise<Session> {
    opened ??= (async (): Promise<Session> => {
      const { authorityId } = await getElectronDaemonFilesContext();
      const caller: CanopyCallerDescriptor = {
        principalId: 'local-desktop-user',
        clientInstanceId: 'electron-main:org-project-catalog',
        authorityId,
        interfaceKind: 'desktop',
        grants: [
          CORE_ORG_PROJECT_CATALOG_GRANTS.read,
          CORE_ORG_PROJECT_CATALOG_GRANTS.write,
        ],
      };
      const next = await getElectronDaemonConnections().get(
        caller,
        owner.signal,
      );
      next.lease.register(STREAM_KEY, (_lease, connected) => {
        openEvents(connected);
      });
      openEvents(next.client);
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

  /** The daemon's answer, or `offline` when the daemon cannot answer. */
  async function call(
    context: WorkspaceContext,
    send: (
      client: ElectronDaemonClient,
    ) => Promise<DesktopOrgProjectCatalogSnapshot>,
  ): Promise<DesktopOrgProjectCatalogSnapshot> {
    if (!organizationProjectsAvailable())
      return emptySnapshot(context, 'unavailable');
    if (getElectronDaemonHealth().isLatched())
      return emptySnapshot(context, 'offline');
    let snapshot: DesktopOrgProjectCatalogSnapshot;
    try {
      snapshot = await send((await session()).client);
    } catch {
      const known = mirror.get(serializeWorkspaceContext(context));
      return known
        ? { ...known, stale: true, error: 'offline' }
        : emptySnapshot(context, 'offline');
    }
    mirror.set(snapshot.context, snapshot);
    return snapshot;
  }

  return {
    initialize(): Promise<void> {
      initialized ??= (async (): Promise<void> => {
        installId = await getInstallId().catch(() => null);
        if (organizationProjectsAvailable())
          await session().catch(() => undefined);
      })();
      return initialized;
    },
    list: (context) =>
      call(context, (client) =>
        client.query('core.orgProject.catalog.list', { context }),
      ),
    peek(context): DesktopOrgProjectCatalogSnapshot | null {
      if (!organizationProjectsAvailable())
        return emptySnapshot(context, 'unavailable');
      return mirror.get(serializeWorkspaceContext(context)) ?? null;
    },
    refresh: (context, options = {}) =>
      call(context, (client) =>
        client.instruction('core.orgProject.catalog.refresh', {
          context,
          ...(options.force === true ? { force: true } : {}),
          ...(options.repositories === true ? { repositories: true } : {}),
        }),
      ),
    async setPreference(context, projectId, preference) {
      if (!organizationProjectsAvailable())
        return emptySnapshot(context, 'unavailable');
      // A preference write that cannot reach the daemon rejects, as before.
      const snapshot = await (
        await session()
      ).client.instruction('core.orgProject.catalog.setPreference', {
        context,
        projectId,
        preference,
      });
      mirror.set(snapshot.context, snapshot);
      return snapshot;
    },
    subscribe(listener): () => void {
      listeners.add(listener);
      return (): void => {
        listeners.delete(listener);
      };
    },
    dispose(): void {
      owner.abort();
      owner = new AbortController();
      stream?.abort();
      opened = null;
      listeners.clear();
      mirror.clear();
    },
  };
}

let singleton: OrgProjectCatalogService | null = null;

export function getOrgProjectCatalogService(): OrgProjectCatalogService {
  singleton ??= createOrgProjectCatalogService();
  return singleton;
}
