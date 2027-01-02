import type {
  OsNotificationShowRequest,
  OsNotificationShowResponse,
} from '@canopy/desktop-shared';
import {
  INSTALLED_UPDATE_NOTIFICATION_ID_PREFIX,
  type linuxUpdateCopy,
} from '@canopy/desktop-shared/lib/linux-update-copy';

type InstalledUpdateNotificationOutcome =
  | 'posted'
  | 'focused'
  | 'disabled'
  | 'failed-read'
  | 'duplicate'
  | 'stale'
  | 'not-ready'
  | 'unsupported'
  | 'error'
  | 'failed'
  | 'withdrawn';

interface InstalledUpdateNotifierDeps {
  isAppFocused: () => boolean;
  isRelaunchReady: () => boolean;
  readOsNotificationsEnabled: () => Promise<boolean>;
  show: (
    request: OsNotificationShowRequest,
    onFailed: () => void,
  ) => OsNotificationShowResponse;
  close: (id: string) => void;
  log: (
    outcome: InstalledUpdateNotificationOutcome,
    rawVersion: string,
  ) => void;
  copy: Pick<
    ReturnType<typeof linuxUpdateCopy>['installed'],
    'notificationTitle' | 'notificationBody'
  >;
}

export interface InstalledUpdateNotifier {
  onObserved(rawVersion: string): void;
  onDetected(rawVersion: string, version: string): Promise<void>;
  onBaselineRestored(): void;
  beginRelaunch(): void;
  dispose(): void;
}

export function createInstalledUpdateNotifier(
  deps: InstalledUpdateNotifierDeps,
): InstalledUpdateNotifier {
  let observed: string | null = null;
  const decided = new Set<string>();
  let nextToken = 0;
  let pending = 0;
  let inFlight: number | null = null;
  let open: { id: string } | null = null;
  let relaunching = false;

  function invalidate(): void {
    pending = ++nextToken;
    inFlight = null;
  }

  function isStale(token: number, rawVersion: string): boolean {
    if (token === pending) return false;
    deps.log('stale', rawVersion);
    return true;
  }

  function canPresent(token: number, rawVersion: string): boolean {
    if (isStale(token, rawVersion)) return false;
    if (deps.isAppFocused()) {
      decided.add(rawVersion);
      deps.log('focused', rawVersion);
      return false;
    }
    if (!deps.isRelaunchReady()) {
      deps.log('not-ready', rawVersion);
      return false;
    }
    return true;
  }

  function onObserved(rawVersion: string): void {
    if (relaunching) return;
    if (rawVersion !== observed) {
      observed = rawVersion;
      invalidate();
    }
  }

  async function onDetected(rawVersion: string): Promise<void> {
    if (relaunching) return;
    onObserved(rawVersion);
    if (decided.has(rawVersion) || inFlight !== null) {
      deps.log('duplicate', rawVersion);
      return;
    }
    const token = ++nextToken;
    pending = token;
    inFlight = token;

    try {
      if (deps.isAppFocused()) {
        decided.add(rawVersion);
        deps.log('focused', rawVersion);
        return;
      }

      let enabled: boolean;
      try {
        enabled = await deps.readOsNotificationsEnabled();
      } catch {
        if (!isStale(token, rawVersion)) {
          decided.add(rawVersion);
          deps.log('failed-read', rawVersion);
        }
        return;
      }
      if (isStale(token, rawVersion)) return;
      if (!enabled) {
        decided.add(rawVersion);
        deps.log('disabled', rawVersion);
        return;
      }
      if (!canPresent(token, rawVersion)) return;

      if (open !== null) deps.close(open.id);
      if (!canPresent(token, rawVersion)) return;
      const id = `${INSTALLED_UPDATE_NOTIFICATION_ID_PREFIX}${rawVersion}:${token}`;
      let failed = false;
      decided.add(rawVersion);
      const result = deps.show(
        {
          id,
          title: deps.copy.notificationTitle,
          body: deps.copy.notificationBody,
        },
        (): void => {
          failed = true;
          if (open?.id === id) open = null;
          deps.log('failed', rawVersion);
        },
      );
      if (failed) return;
      if (!result.shown) {
        deps.log(result.reason ?? 'error', rawVersion);
        return;
      }
      open = { id };
      deps.log('posted', rawVersion);
    } finally {
      if (inFlight === token) inFlight = null;
    }
  }

  function withdraw(): void {
    if (observed !== null) decided.add(observed);
    invalidate();
    const previous = open;
    open = null;
    if (previous !== null) {
      deps.close(previous.id);
      if (observed !== null) deps.log('withdrawn', observed);
    }
  }

  function resetEpoch(): void {
    withdraw();
    observed = null;
    decided.clear();
  }

  function beginRelaunch(): void {
    relaunching = true;
    withdraw();
  }

  return {
    onObserved,
    onDetected,
    onBaselineRestored: resetEpoch,
    beginRelaunch,
    dispose: resetEpoch,
  };
}
