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

export const DAEMON_SPLIT_PR_MAP_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

export const DAEMON_SPLIT_PR_MAP_CALL_TIMEOUT_MS = 10_000;

const SPLIT_MAP_READ_OPERATION = 'core.pullRequest.splitMap.read' as const;
const SPLIT_MAP_WRITE_OPERATION = 'core.pullRequest.splitMap.write' as const;
const SPLIT_MAP_DELETE_OPERATION = 'core.pullRequest.splitMap.delete' as const;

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

export function selectDaemonSplitPrMap(): boolean {
  const platform = hostPlatform();
  return (
    platform !== null &&
    DAEMON_SPLIT_PR_MAP_PLATFORMS[platform] &&
    !getElectronDaemonHealth().isLatched()
  );
}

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
