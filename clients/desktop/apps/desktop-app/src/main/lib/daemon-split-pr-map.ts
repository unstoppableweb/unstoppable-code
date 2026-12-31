import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import type { SplitPrMap } from '@canopy/desktop-shared/types/github';
import {
  CORE_PULL_REQUEST_SPLIT_MAP_GRANTS,
  CORE_PULL_REQUEST_SPLIT_MAP_OPERATION_VERSION,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import { getDataDir, isSameDataRoot } from './paths';

/*
 * Pull request split map client on core-daemon (CAN-9912 L6): reads, writes,
 * and deletes `workspace_split_maps` through `core.pullRequest.splitMap.{read,
 * write,delete}` as the launching desktop's proven peer on macOS, Linux and
 * Windows (`win32: true`).
 *
 * Unavailable daemon: every call rejects. There is no in-process fallback.
 *
 * `lib/split-pr-persistence.ts` delegates `readSplitPrMap`, `writeSplitPrMap`,
 * and `deleteSplitPrMapForWorktree` here, making core-daemon the sole writer
 * of `workspace_split_maps`.
 */

/** Every desktop platform routes; nothing here is POSIX-only. */
export const DAEMON_SPLIT_PR_MAP_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

/** A stalled daemon fails the read after this rather than hanging the panel. */
export const DAEMON_SPLIT_PR_MAP_CALL_TIMEOUT_MS = 10_000;

const SPLIT_MAP_READ_OPERATION = 'core.pullRequest.splitMap.read' as const;
const SPLIT_MAP_WRITE_OPERATION = 'core.pullRequest.splitMap.write' as const;
const SPLIT_MAP_DELETE_OPERATION = 'core.pullRequest.splitMap.delete' as const;

/**
 * Typed refusal code when an attached daemon does not advertise the required
 * `core.pullRequest.splitMap.read` contract revision (e.g. a surviving daemon
 * from an earlier build that would return null for long-command checkpoints).
 */
export const DAEMON_SPLIT_PR_MAP_UNSUPPORTED_REVISION_CODE =
  'core.pullRequest.splitMap.unsupportedRevision' as const;

interface SplitPrMapClientManifest {
  has(kind: 'operations', name: string): boolean;
  readonly schemaRevisions?: ReadonlyMap<string, number>;
}

function advertisedSplitMapRevision(
  manifest: SplitPrMapClientManifest | undefined,
): number {
  if (!manifest?.has('operations', SPLIT_MAP_READ_OPERATION)) return 0;
  return manifest.schemaRevisions?.get(SPLIT_MAP_READ_OPERATION) ?? 1;
}

function unsupportedSplitMapRevisionError(
  advertisedRevision: number,
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    code: DAEMON_SPLIT_PR_MAP_UNSUPPORTED_REVISION_CODE,
    message:
      'The running core-daemon does not support the required pull request split map contract revision. Restart the app and try again.',
    details: {
      operation: SPLIT_MAP_READ_OPERATION,
      requiredRevision: CORE_PULL_REQUEST_SPLIT_MAP_OPERATION_VERSION,
      advertisedRevision,
    },
    retry: { kind: 'never' },
  });
}

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

export function selectDaemonSplitPrMap(
  platform: PlatformOperatingSystem | null = hostPlatform(),
): boolean {
  return (
    platform !== null &&
    DAEMON_SPLIT_PR_MAP_PLATFORMS[platform] &&
    !getElectronDaemonHealth().isLatched()
  );
}

/** One owner for every call, so calls share one session. */
const owner = new AbortController();

function withinBound<T>(
  pending: Promise<T>,
  signal: AbortSignal,
  label: string = 'the split map read',
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void =>
      reject(new Error(`core-daemon did not answer ${label} in time.`));
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    pending.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

async function withSplitMapClient<T>(
  label: string,
  grants: readonly CanopyCallerDescriptor['grants'][number][],
  run: (
    client: Awaited<
      ReturnType<ReturnType<typeof getElectronDaemonConnections>['get']>
    >['client'],
    signal: AbortSignal,
  ) => Promise<T>,
): Promise<T> {
  if (!selectDaemonSplitPrMap()) {
    throw new Error('The PR split map is not routed to core-daemon here.');
  }
  const signal = AbortSignal.any([
    owner.signal,
    AbortSignal.timeout(DAEMON_SPLIT_PR_MAP_CALL_TIMEOUT_MS),
  ]);
  return withinBound(
    (async (): Promise<T> => {
      const context = await getElectronDaemonFilesContext();
      if (!(await isSameDataRoot(context.canonicalDataRoot, getDataDir())))
        throw new Error('core-daemon serves another data root.');
      const caller: CanopyCallerDescriptor = {
        principalId: 'local-desktop-user',
        clientInstanceId: 'electron-main:pr-split-map',
        authorityId: context.authorityId,
        interfaceKind: 'desktop',
        grants: [...grants],
      };
      const { client } = await getElectronDaemonConnections().get(
        caller,
        owner.signal,
      );
      return run(client, signal);
    })(),
    signal,
    label,
  );
}

/** Reads a worktree's split map on core-daemon; null when it has none. */
export function readSplitPrMapFromDaemon(
  projectId: string,
  worktreeId: string,
): Promise<SplitPrMap | null> {
  return withSplitMapClient(
    'the split map read',
    [CORE_PULL_REQUEST_SPLIT_MAP_GRANTS.read],
    async (client, signal): Promise<SplitPrMap | null> => {
      const advertisedRevision = advertisedSplitMapRevision(client.manifest);
      if (advertisedRevision < CORE_PULL_REQUEST_SPLIT_MAP_OPERATION_VERSION) {
        throw unsupportedSplitMapRevisionError(advertisedRevision);
      }
      const result = await client.query(
        SPLIT_MAP_READ_OPERATION,
        { projectId, worktreeId },
        { signal },
      );
      return result.map;
    },
  );
}

/** Writes a worktree's split map on core-daemon (sole writer of `workspace_split_maps`). */
export function writeSplitPrMapToDaemon(
  projectId: string,
  worktreeId: string,
  map: SplitPrMap,
): Promise<void> {
  return withSplitMapClient(
    'the split map write',
    [CORE_PULL_REQUEST_SPLIT_MAP_GRANTS.write],
    async (client, signal): Promise<void> => {
      await client.instruction(
        SPLIT_MAP_WRITE_OPERATION,
        { projectId, worktreeId, map },
        { signal },
      );
    },
  );
}

/** Deletes a worktree's split map on core-daemon. */
export function deleteSplitPrMapFromDaemon(
  projectId: string,
  worktreeId: string,
): Promise<boolean> {
  return withSplitMapClient(
    'the split map delete',
    [CORE_PULL_REQUEST_SPLIT_MAP_GRANTS.write],
    async (client, signal): Promise<boolean> => {
      const result = await client.instruction(
        SPLIT_MAP_DELETE_OPERATION,
        { projectId, worktreeId },
        { signal },
      );
      return result.deleted;
    },
  );
}
