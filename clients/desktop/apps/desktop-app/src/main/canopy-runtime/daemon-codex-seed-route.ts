import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  CORE_AGENT_CODEX_RECONSTRUCTION_SEED_GRANTS,
  CoreAgentCodexReconstructionSeedPublishParamsSchema,
  CoreAgentCodexReconstructionSeedPublishResultSchema,
  type CoreAgentCodexReconstructionSeedPublishParams,
} from '@canopy/protocol/canopy-core';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
  isAdmittedAnotherBuildDaemon,
  onElectronDaemonLeaseActive,
} from './electron-daemon-access';
import {
  createElectronDaemonRouteSessions,
  type ElectronDaemonRouteSessionOptions,
} from './electron-daemon-connection';
import { getElectronDaemonHealth } from './electron-daemon-health';
import type { ElectronDaemonClient } from './electron-daemon-host';
import { getDaemonOwnerSession } from './electron-daemon-owner';
import { getDataDir, isSameDataRoot } from '../lib/paths';

const OPERATION = 'core.agent.codexReconstructionSeed.publish';
const NOT_SAVED = "Couldn't save the Codex provider history.";
const UNAVAILABLE_CODE = 'core.agent.codexReconstructionSeed.unavailable';

function unavailable(message: string, cause?: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      code: UNAVAILABLE_CODE,
      message,
      retry: { kind: 'same_request', delayMs: 1_000 },
    },
    cause,
  );
}

export const DAEMON_CODEX_SEED_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

export const DAEMON_CODEX_SEED_CALL_TIMEOUT_MS = 60_000;

export interface DaemonCodexSeedRouteOptions {
  readonly reachable: () => boolean;
  readonly daemonDataRoot: () => Promise<string>;
  readonly sameDataRoot: (daemonRoot: string) => Promise<boolean>;
  readonly send: (
    params: CoreAgentCodexReconstructionSeedPublishParams,
  ) => Promise<unknown>;
}

export type DaemonCodexSeedPublish = (
  items: readonly unknown[],
) => Promise<string>;

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

function withinCallBound<T>(
  pending: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void =>
      reject(
        unavailable(
          `${NOT_SAVED} The background service didn't answer in time.`,
        ),
      );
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

export function createDaemonCodexSeedRoute(
  options: DaemonCodexSeedRouteOptions,
): DaemonCodexSeedPublish {
  const platform = hostPlatform();
  return async (items) => {
    if (platform === null || !DAEMON_CODEX_SEED_PLATFORMS[platform])
      throw new CanopyOperationError({
        kind: 'capability_unavailable',
        message: `${NOT_SAVED} This device doesn't support the background service.`,
        retry: { kind: 'never' },
      });
    if (!options.reachable())
      throw unavailable(`${NOT_SAVED} The background service isn't running.`);
    const parsed =
      CoreAgentCodexReconstructionSeedPublishParamsSchema.safeParse({ items });
    if (!parsed.success)
      throw new CanopyOperationError(
        {
          kind: 'invalid_argument',
          message: `${NOT_SAVED} It must be valid history of at most 20,000 items and 48 MiB.`,
          retry: { kind: 'never' },
        },
        parsed.error,
      );
    const sameRoot = await withinCallBound(
      options.daemonDataRoot().then(options.sameDataRoot),
      AbortSignal.timeout(DAEMON_CODEX_SEED_CALL_TIMEOUT_MS),
    ).catch((error: unknown) => {
      throw error instanceof CanopyOperationError
        ? error
        : unavailable(
            `${NOT_SAVED} The background service's data folder couldn't be checked.`,
            error,
          );
    });
    if (!sameRoot)
      throw unavailable(
        `${NOT_SAVED} Quit and reopen the app so the background service uses this data folder.`,
      );
    const answer = await options.send(parsed.data).catch((error: unknown) => {
      if (
        error instanceof CanopyOperationError &&
        error.message !== `${OPERATION} returned an invalid result.`
      )
        throw error;
      throw unavailable(
        `${NOT_SAVED} The background service's reply couldn't be read.`,
        error,
      );
    });
    const result =
      CoreAgentCodexReconstructionSeedPublishResultSchema.safeParse(answer);
    if (!result.success)
      throw unavailable(
        `${NOT_SAVED} The background service's reply couldn't be read.`,
      );
    return result.data.seedId;
  };
}

export function codexSeedSender(
  host: Omit<
    ElectronDaemonRouteSessionOptions<ElectronDaemonClient>,
    'operations' | 'clientInstanceId' | 'grants' | 'unavailable' | 'notOffered'
  >,
): DaemonCodexSeedRouteOptions['send'] {
  const sessions = createElectronDaemonRouteSessions<ElectronDaemonClient>({
    rpcTimeoutMs: DAEMON_CODEX_SEED_CALL_TIMEOUT_MS,
    ...host,
    operations: [OPERATION],
    clientInstanceId: 'electron-main:codex-seeds',
    grants: [CORE_AGENT_CODEX_RECONSTRUCTION_SEED_GRANTS.host],
    unavailable: (busy) =>
      unavailable(
        `${NOT_SAVED} The background service isn't available now.`,
        busy,
      ),
    notOffered: () =>
      new CanopyOperationError({
        kind: 'capability_unavailable',
        message: `${NOT_SAVED} The background service doesn't accept it.`,
        retry: { kind: 'never' },
      }),
  });
  return async (params) => {
    const deadline = AbortSignal.timeout(DAEMON_CODEX_SEED_CALL_TIMEOUT_MS);
    for (;;) {
      try {
        return await sessions.run(OPERATION, (session, options) =>
          session.instruction(OPERATION, params, options),
        );
      } catch (error) {
        const busy =
          error instanceof CanopyOperationError ? error.runtimeCause : null;
        if (
          typeof busy !== 'object' ||
          busy === null ||
          !(await host.connections().idle?.(busy, deadline))
        )
          throw error;
      }
    }
  };
}

let route: DaemonCodexSeedPublish | undefined;

export function publishCodexReconstructionSeedInDaemon(
  items: readonly unknown[],
): Promise<string> {
  route ??= createDaemonCodexSeedRoute({
    reachable: () => !getElectronDaemonHealth().isLatched(),
    daemonDataRoot: async () =>
      (await getElectronDaemonFilesContext()).canonicalDataRoot,
    sameDataRoot: (daemonRoot) => isSameDataRoot(daemonRoot, getDataDir()),
    send: codexSeedSender({
      selected: () => true,
      connections: getElectronDaemonConnections,
      filesContext: getElectronDaemonFilesContext,
      sameDataRoot: (root) => isSameDataRoot(root, getDataDir()),
      health: {
        isLatched: () => getElectronDaemonHealth().isLatched(),
        enableConsumer: () => undefined,
        noteFallback: () => undefined,
      },
      onLeaseActive: onElectronDaemonLeaseActive,
      adoptOwner: () => getDaemonOwnerSession({ reprobe: true }),
      isAnotherBuild: isAdmittedAnotherBuildDaemon,
    }),
  });
  return route(items);
}
