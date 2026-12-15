import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  NOTIFICATION_GRANTS,
  type CanopyCallerDescriptor,
  type SpaceNotificationHostSpace,
} from '@canopy/protocol/canopy-core';
import { EMPTY_SPACE_NOTIFICATION_POLICY_SNAPSHOT } from '@canopy/desktop-shared/lib/space-notification-policy';
import type {
  SpaceNotificationPolicySnapshot,
  SpaceNotificationScope,
  SpaceNotificationSetRequest,
  SpaceNotificationSetResult,
} from '@canopy/desktop-shared/types';
import { getDesktopOAuthClientDeviceId } from '../canopy-cloud/oauth-login';
import { listWorkEntryIds } from '../lib/cowork-work-entries';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { readAllSidebarItems } from '../lib/sidebar-items';
import { publishSpaceNotificationPolicy } from '../lib/space-notification-gate';
import { spaceNotificationProducerId } from '../lib/space-notification-ref';
import { scheduleDesktopStructureChanged } from '../services/desktop-structure-signal';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from './electron-daemon-access';
import { getElectronDaemonHealth } from './electron-daemon-health';
import type { ElectronDaemonClient } from './electron-daemon-host';

/**
 * Electron main's space notification policy on core-daemon (CAN-9905). The
 * daemon owns the replica and its Cloud sync; main publishes the spaces it
 * can produce activity for (host facts, so the daemon reads no W5 state) and
 * mirrors every snapshot read-only, so native delivery still evaluates
 * synchronously. While the daemon is unreachable the mirror fails closed to
 * the empty policy, and saves report `failed` with nothing written in main.
 */
export const DAEMON_SPACE_NOTIFICATION_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

const EVENTS = 'core.notification.spacePolicy.events';
const REFRESH = 'core.notification.spacePolicy.refresh';
const SET = 'core.notification.spacePolicy.set';
const PUBLISH = 'core.notification.spacePolicy.spaces.publish';
const CONSUMER = 'space_notifications';
/** Main re-lists its spaces this often; the daemon syncs on its own interval. */
export const SPACE_NOTIFICATION_FACTS_INTERVAL_MS = 60_000;
const RECONNECT_GAPS_MS = [1_000, 2_000, 5_000, 15_000, 45_000] as const;
const DEADLINE_MS = 20_000;
const bounded = (): { metadata: { deadlineAt: string } } => ({
  metadata: { deadlineAt: new Date(Date.now() + DEADLINE_MS).toISOString() },
});

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

export function selectDaemonSpaceNotifications(
  platform: PlatformOperatingSystem | null = hostPlatform(),
): boolean {
  return (
    platform !== null && DAEMON_SPACE_NOTIFICATION_PLATFORMS[platform] === true
  );
}

export type SpaceNotificationDaemonClient = Pick<
  ElectronDaemonClient,
  'query' | 'instruction' | 'openStream' | 'signal' | 'manifest'
>;

const owner = new AbortController();

/**
 * Main's peer session; the daemon grants the desktop scope to it alone. The
 * campaign config mirror shares it.
 */
export async function notificationDaemonSession(): Promise<SpaceNotificationDaemonClient> {
  if (!selectDaemonSpaceNotifications())
    throw new Error('Space notifications are not served on this platform.');
  getElectronDaemonHealth().setConsumerEnabled(CONSUMER, true);
  const { authorityId } = await getElectronDaemonFilesContext();
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:space-notifications',
    authorityId,
    interfaceKind: 'desktop',
    grants: [NOTIFICATION_GRANTS.desktop],
  };
  const { client } = await getElectronDaemonConnections().get(
    caller,
    owner.signal,
  );
  if (!client.manifest.has('operations', PUBLISH))
    throw new Error(
      'The background service does not serve space notifications.',
    );
  return client;
}

/** Every space this install can produce chat or pipeline activity for. */
export async function listLocalNotificationSpaces(): Promise<{
  spaces: SpaceNotificationHostSpace[];
  complete: boolean;
}> {
  const { items } = await readAllSidebarItems();
  const spaces: SpaceNotificationHostSpace[] = [];
  let complete = true;
  for (const item of items) {
    if (item.type === 'cowork') {
      const ids = await listWorkEntryIds(item.id).catch((): null => null);
      if (ids === null) complete = false;
      for (const id of ids ?? [])
        spaces.push({ workspaceId: item.id, spaceId: id });
    } else {
      for (const worktree of item.worktrees) {
        spaces.push({
          workspaceId: item.id,
          spaceId: worktree.uuid,
          ...(worktree.storageKey !== undefined && {
            storageKey: worktree.storageKey,
          }),
        });
      }
    }
  }
  return { spaces, complete };
}

export interface SpaceNotificationMirrorDeps {
  readonly session: () => Promise<SpaceNotificationDaemonClient>;
  readonly listSpaces: typeof listLocalNotificationSpaces;
  readonly producerId: () => Promise<string>;
  /** Remote Control rows carry each space's server id (CAN-3615). */
  readonly spacesRegistered: () => void;
  readonly publish: (snapshot: SpaceNotificationPolicySnapshot) => void;
}

/** Main's read-only mirror of the daemon's policy replica. */
export class SpaceNotificationMirror {
  private snapshot: SpaceNotificationPolicySnapshot =
    EMPTY_SPACE_NOTIFICATION_POLICY_SNAPSHOT;
  private readonly listeners = new Set<
    (snapshot: SpaceNotificationPolicySnapshot) => void
  >();
  private stopStream: (() => void) | null = null;
  private reconnects = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private interval: ReturnType<typeof setInterval> | null = null;
  private stopped = false;

  constructor(private readonly deps: SpaceNotificationMirrorDeps) {}

  start(): void {
    this.stopped = false;
    void this.connect();
    this.interval = setInterval(() => {
      void this.publishSpaces('facts');
    }, SPACE_NOTIFICATION_FACTS_INTERVAL_MS);
    this.interval.unref?.();
  }

  stop(): void {
    this.stopped = true;
    if (this.interval) clearInterval(this.interval);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.interval = this.reconnectTimer = null;
    this.stopStream?.();
    this.stopStream = null;
  }

  getSnapshot(): SpaceNotificationPolicySnapshot {
    return this.snapshot;
  }

  subscribe(
    listener: (snapshot: SpaceNotificationPolicySnapshot) => void,
  ): () => void {
    this.listeners.add(listener);
    return (): void => void this.listeners.delete(listener);
  }

  onFocus(): void {
    void this.publishSpaces('focus');
  }

  async refresh(
    scope: SpaceNotificationScope,
  ): Promise<SpaceNotificationPolicySnapshot> {
    try {
      const client = await this.deps.session();
      this.apply(await client.instruction(REFRESH, scope, bounded()));
    } catch (error) {
      logMainProcessWarn('[space-notifications] refresh failed', error);
    }
    return this.snapshot;
  }

  async set(
    request: SpaceNotificationSetRequest,
  ): Promise<SpaceNotificationSetResult> {
    try {
      const client = await this.deps.session();
      const result = await client.instruction(SET, request, bounded());
      this.apply(result.snapshot);
      return { status: result.status, snapshot: this.snapshot };
    } catch (error) {
      // Unconfirmed: never replayed; a later snapshot settles it.
      logMainProcessWarn('[space-notifications] save failed', error);
      return { status: 'failed', snapshot: this.snapshot };
    }
  }

  /** The daemon's newest snapshot; newly registered spaces republish rows. */
  private apply(next: SpaceNotificationPolicySnapshot): void {
    const previous = this.snapshot;
    this.snapshot = next;
    this.deps.publish(next);
    const registered = Object.entries(next.spaces).some(
      ([key, state]) =>
        previous.spaces[key]?.notificationSpaceId !== state.notificationSpaceId,
    );
    if (registered && next.accountKey === previous.accountKey)
      this.deps.spacesRegistered();
    this.listeners.forEach((listener): void => listener(next));
  }

  private async publishSpaces(
    reason: 'changed' | 'focus' | 'facts',
  ): Promise<void> {
    if (this.stopStream === null) return;
    try {
      const [listing, producerId, client] = await Promise.all([
        this.deps.listSpaces(),
        this.deps.producerId(),
        this.deps.session(),
      ]);
      await client.instruction(
        PUBLISH,
        { producerId, ...listing, reason },
        bounded(),
      );
    } catch (error) {
      logMainProcessWarn('[space-notifications] publish failed', error);
    }
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;
    try {
      const client = await this.deps.session();
      const handle = await client.openStream(
        EVENTS,
        { cursor: null },
        { signal: client.signal },
      );
      let open = true;
      const ended = (): void => {
        if (!open) return;
        open = false;
        client.signal.removeEventListener('abort', ended);
        handle.close();
        this.lost();
      };
      client.signal.addEventListener('abort', ended, { once: true });
      if (client.signal.aborted) return ended();
      this.stopStream = (): void => {
        open = false;
        client.signal.removeEventListener('abort', ended);
        handle.close();
      };
      handle.onFrame((frame) => {
        if (!open) return;
        if (frame.kind === 'end') return ended();
        this.reconnects = 0;
        this.apply(frame.item.snapshot);
      });
      void this.publishSpaces('changed');
    } catch (error) {
      logMainProcessWarn('[space-notifications] daemon unavailable', error);
      this.lost();
    }
  }

  /** Fail closed until the daemon answers again, then reconnect. */
  private lost(): void {
    this.stopStream = null;
    if (this.snapshot !== EMPTY_SPACE_NOTIFICATION_POLICY_SNAPSHOT)
      this.apply(EMPTY_SPACE_NOTIFICATION_POLICY_SNAPSHOT);
    if (this.stopped) return;
    const gap =
      RECONNECT_GAPS_MS[
        Math.min(this.reconnects, RECONNECT_GAPS_MS.length - 1)
      ];
    this.reconnects += 1;
    this.reconnectTimer = setTimeout(() => void this.connect(), gap);
    this.reconnectTimer.unref?.();
  }
}

let mirror: SpaceNotificationMirror | null = null;

export function getSpaceNotificationMirror(): SpaceNotificationMirror {
  mirror ??= new SpaceNotificationMirror({
    session: notificationDaemonSession,
    listSpaces: listLocalNotificationSpaces,
    producerId: async (): Promise<string> =>
      spaceNotificationProducerId(await getDesktopOAuthClientDeviceId()),
    spacesRegistered: (): void =>
      scheduleDesktopStructureChanged('structural.space-notification-policy'),
    publish: publishSpaceNotificationPolicy,
  });
  return mirror;
}
