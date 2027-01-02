import { dirname } from 'node:path';
import { CanopyClientError } from '@canopy/core-client';
import {
  isCanopyAnswer,
  isCanopyOutcomeUnknown,
} from '@canopy/core-client/outcome';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import { hashCanonicalSecureStorageDir } from '@canopy/core-runtime/node/user-environment/store';
import { getEnvironmentConfigFilePath } from '@canopy/execution-engine/canopy-paths';
import {
  CONFIG_GRANTS,
  CORE_CONFIG_ENVIRONMENT_FILE_MAX_BYTES,
  ConfigEnvironmentSaveParamsSchema,
  ConfigEnvironmentSaveResultSchema,
  type ConfigEnvironmentSaveParams,
  type ConfigEnvironmentSaveResult,
} from '@canopy/protocol/canopy-core';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
  isAdmittedAnotherBuildDaemon,
  onElectronDaemonLeaseActive,
} from './electron-daemon-access';
import {
  createElectronDaemonRouteSessions,
  isElectronDaemonPreForwardRefusal,
  type ElectronDaemonRouteSessionOptions,
} from './electron-daemon-connection';
import { getElectronDaemonHealth } from './electron-daemon-health';
import type { ElectronDaemonClient } from './electron-daemon-host';
import { getDaemonOwnerSession } from './electron-daemon-owner';
import { getDataDir, isSameDataRoot } from '../lib/paths';

const OPERATION = 'core.config.environment.save';

export const DAEMON_ENVIRONMENT_CONFIG_SAVE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

export const DAEMON_ENVIRONMENT_CONFIG_SAVE_TIMEOUT_MS = 15_000;

export type DaemonEnvironmentConfigSaveClient = Pick<
  ElectronDaemonClient,
  'instruction' | 'manifest' | 'signal' | 'identity' | 'close'
>;

export type DaemonEnvironmentConfigSaveSender = (
  params: ConfigEnvironmentSaveParams,
  signal?: AbortSignal,
) => Promise<unknown>;

export interface DaemonEnvironmentConfigSaveRouteOptions {
  readonly platform?: PlatformOperatingSystem | null;
  readonly reachable?: () => boolean;
  readonly send: DaemonEnvironmentConfigSaveSender;
}

export type DaemonEnvironmentConfigSave = (
  params: ConfigEnvironmentSaveParams,
  signal?: AbortSignal,
) => Promise<ConfigEnvironmentSaveResult>;

function unavailable(
  reason: string,
  message: string,
  cause?: unknown,
): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      code: 'core.config.environment.unavailable',
      message,
      details: { effects: 'none', reason },
      retry: { kind: 'same_request' },
    },
    cause,
  );
}

function outcomeUnknown(cause: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      code: 'core.config.environment.unavailable',
      message:
        'The background service stopped answering, so environment settings may not have been saved. Try again in a moment.',
      details: { effects: 'unknown' },
      retry: { kind: 'same_request' },
    },
    cause,
  );
}

function cancelledBeforeSend(cause?: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'cancelled',
      message: 'Saving environment settings was cancelled.',
      details: { effects: 'none' },
      retry: { kind: 'never' },
    },
    cause,
  );
}

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

function validateBeforeDispatch(
  params: ConfigEnvironmentSaveParams,
): ConfigEnvironmentSaveParams {
  let serializedBytes: number;
  try {
    serializedBytes = Buffer.byteLength(
      JSON.stringify(params.file, null, 2),
      'utf8',
    );
  } catch (error) {
    throw new CanopyOperationError(
      {
        kind: 'invalid_argument',
        message: 'The environment configuration payload could not be encoded.',
        details: { effects: 'none' },
        retry: { kind: 'never' },
      },
      error,
    );
  }
  if (serializedBytes > CORE_CONFIG_ENVIRONMENT_FILE_MAX_BYTES) {
    throw new CanopyOperationError({
      kind: 'invalid_argument',
      code: 'core.config.environment.tooLarge',
      message: 'The environment configuration exceeds the size limit.',
      details: { effects: 'none' },
      retry: { kind: 'never' },
    });
  }
  const parsed = ConfigEnvironmentSaveParamsSchema.safeParse(params);
  if (!parsed.success) {
    throw new CanopyOperationError(
      {
        kind: 'invalid_argument',
        message: 'The environment configuration payload is invalid.',
        details: { effects: 'none' },
        retry: { kind: 'never' },
      },
      parsed.error,
    );
  }
  return parsed.data;
}

const LEASE_REQUIRED_MESSAGE =
  'This operation requires a live client lease on this connection.';
const LEASE_EXPIRED_MESSAGE = 'The client lease expired.';
const LEASE_MOVED_MESSAGE = 'The client lease moved to another connection.';

function isPreAdmissionLeaseRequiredRefusal(error: CanopyClientError): boolean {
  return (
    error.payload.kind === 'not_found' &&
    error.payload.code === undefined &&
    error.payload.message === LEASE_REQUIRED_MESSAGE
  );
}

function isPostDispatchLeaseFencedReply(error: CanopyClientError): boolean {
  if (error.payload.code !== undefined) return false;
  return (
    (error.payload.kind === 'not_found' &&
      error.payload.message === LEASE_EXPIRED_MESSAGE) ||
    (error.payload.kind === 'failed_precondition' &&
      error.payload.message === LEASE_MOVED_MESSAGE)
  );
}

function isUnknownEffectsError(error: CanopyOperationError): boolean {
  const details = error.payload.details;
  return (
    typeof details === 'object' &&
    details !== null &&
    !Array.isArray(details) &&
    details.effects === 'unknown'
  );
}

export function environmentConfigSaveSender<
  C extends DaemonEnvironmentConfigSaveClient = ElectronDaemonClient,
>(
  host: Omit<
    ElectronDaemonRouteSessionOptions<C>,
    'operations' | 'clientInstanceId' | 'grants' | 'unavailable' | 'notOffered'
  >,
): DaemonEnvironmentConfigSaveSender {
  const timeoutMs =
    host.rpcTimeoutMs ?? DAEMON_ENVIRONMENT_CONFIG_SAVE_TIMEOUT_MS;
  const sessions = createElectronDaemonRouteSessions<C>({
    rpcTimeoutMs: timeoutMs,
    ...host,
    operations: [OPERATION],
    clientInstanceId: 'electron-main:config-updates',
    grants: [CONFIG_GRANTS.read, CONFIG_GRANTS.write],
    unavailable: (cause) =>
      unavailable(
        'unavailable',
        'The background service is unavailable, so environment settings could not be saved.',
        cause,
      ),
    notOffered: () =>
      unavailable(
        'unsupported_operation',
        "The background service can't save environment settings in this build.",
      ),
  });

  return async (params, callerSignal) => {
    if (callerSignal?.aborted) {
      throw cancelledBeforeSend(callerSignal.reason);
    }
    const deadlineSignal = AbortSignal.timeout(timeoutMs);
    const waitSignal = callerSignal
      ? AbortSignal.any([deadlineSignal, callerSignal])
      : deadlineSignal;

    for (;;) {
      const state: {
        dispatched: boolean;
        definiteAnswer: CanopyOperationError | null;
        definitePreDispatch: CanopyOperationError | null;
        leaseRefused: boolean;
      } = {
        dispatched: false,
        definiteAnswer: null,
        definitePreDispatch: null,
        leaseRefused: false,
      };
      try {
        const runPromise = sessions.run(
          OPERATION,
          async (session, callOptions) => {
            if (callerSignal?.aborted) {
              const err = cancelledBeforeSend(callerSignal.reason);
              state.definitePreDispatch = err;
              throw err;
            }
            const requestSignal = callerSignal
              ? AbortSignal.any([callOptions.signal, callerSignal])
              : callOptions.signal;
            state.dispatched = true;
            try {
              return await session.instruction(OPERATION, params, {
                metadata: callOptions.metadata,
                signal: requestSignal,
              });
            } catch (error) {
              if (isElectronDaemonPreForwardRefusal(error)) {
                const err = unavailable(
                  'refused',
                  'The background service is unavailable, so environment settings could not be saved.',
                  error,
                );
                state.definitePreDispatch = err;
                throw err;
              }
              if (error instanceof CanopyClientError) {
                if (isPreAdmissionLeaseRequiredRefusal(error)) {
                  state.leaseRefused = true;
                  throw error;
                }
                if (isPostDispatchLeaseFencedReply(error)) {
                  if (error.payload.kind === 'not_found') {
                    throw error;
                  }
                  throw outcomeUnknown(error);
                }
                if (
                  error.payload.kind === 'deadline_exceeded' ||
                  error.payload.kind === 'cancelled' ||
                  isCanopyOutcomeUnknown(error)
                ) {
                  throw outcomeUnknown(error);
                }
                if (
                  isCanopyAnswer(error) ||
                  error.payload.kind === 'invalid_argument'
                ) {
                  const err = new CanopyOperationError(error.payload, error);
                  if (isUnknownEffectsError(err)) {
                    throw outcomeUnknown(err);
                  }
                  state.definiteAnswer = err;
                  throw err;
                }
                throw outcomeUnknown(error);
              }
              if (
                callOptions.signal.aborted ||
                callerSignal?.aborted ||
                session.signal.aborted
              ) {
                throw outcomeUnknown(error);
              }
              throw error;
            }
          },
        );
        if (!callerSignal) {
          return await runPromise;
        }
        void runPromise.catch(() => undefined);
        let onAbort: (() => void) | undefined;
        try {
          return await Promise.race([
            runPromise,
            new Promise<never>((_resolve, reject) => {
              onAbort = (): void => {
                reject(
                  state.dispatched
                    ? outcomeUnknown(callerSignal.reason)
                    : cancelledBeforeSend(callerSignal.reason),
                );
              };
              if (callerSignal.aborted) {
                onAbort();
              } else {
                callerSignal.addEventListener('abort', onAbort, { once: true });
              }
            }),
          ]);
        } finally {
          if (onAbort !== undefined) {
            callerSignal.removeEventListener('abort', onAbort);
          }
        }
      } catch (error) {
        if (state.definiteAnswer !== null) {
          throw state.definiteAnswer;
        }
        if (state.definitePreDispatch !== null) {
          throw state.definitePreDispatch;
        }
        if (state.leaseRefused) {
          throw unavailable(
            'lease_unavailable',
            'The background service is unavailable, so environment settings could not be saved.',
            error,
          );
        }
        if (state.dispatched) {
          if (
            error instanceof CanopyOperationError &&
            isUnknownEffectsError(error)
          ) {
            throw error;
          }
          if (
            error instanceof CanopyOperationError &&
            error.payload.kind !== 'unavailable' &&
            error.payload.kind !== 'cancelled' &&
            error.payload.kind !== 'deadline_exceeded'
          ) {
            throw error;
          }
          throw outcomeUnknown(error);
        }
        if (callerSignal?.aborted) {
          throw cancelledBeforeSend(callerSignal.reason);
        }
        const busy =
          error instanceof CanopyOperationError ? error.runtimeCause : null;
        if (
          typeof busy === 'object' &&
          busy !== null &&
          (await host.connections().idle?.(busy, waitSignal))
        ) {
          continue;
        }
        throw error;
      }
    }
  };
}

export function createDaemonEnvironmentConfigSaveRoute(
  options: DaemonEnvironmentConfigSaveRouteOptions,
): DaemonEnvironmentConfigSave {
  const platform =
    options.platform === undefined ? hostPlatform() : options.platform;
  const selected =
    platform !== null &&
    DAEMON_ENVIRONMENT_CONFIG_SAVE_PLATFORMS[platform] === true;

  return async (params, signal) => {
    if (!selected) {
      throw unavailable(
        'unsupported_platform',
        "This computer can't save environment settings here.",
      );
    }
    if (signal?.aborted) {
      throw cancelledBeforeSend(signal.reason);
    }
    const validated = validateBeforeDispatch(params);
    if (options.reachable?.() === false) {
      throw unavailable(
        'latched',
        'The background service is unavailable, so environment settings could not be saved.',
      );
    }
    const result = await options.send(validated, signal);
    const parsed = ConfigEnvironmentSaveResultSchema.safeParse(result);
    if (!parsed.success) {
      throw new CanopyOperationError({
        kind: 'internal',
        message: 'The background service returned an unreadable response.',
        retry: { kind: 'never' },
      });
    }
    return parsed.data;
  };
}

let route: DaemonEnvironmentConfigSave | undefined;

export async function saveEnvironmentConfigInDaemon(
  params: ConfigEnvironmentSaveParams,
): Promise<ConfigEnvironmentSaveResult> {
  route ??= createDaemonEnvironmentConfigSaveRoute({
    reachable: () => !getElectronDaemonHealth().isLatched(),
    send: environmentConfigSaveSender({
      selected: () => true,
      connections: getElectronDaemonConnections,
      filesContext: getElectronDaemonFilesContext,
      sameDataRoot: (root) => isSameDataRoot(root, getDataDir()),
      health: {
        isLatched: () => getElectronDaemonHealth().isLatched(),
        enableConsumer: () =>
          getElectronDaemonHealth().setConsumerEnabled('config_updates', true),
        noteFallback: (reason) =>
          getElectronDaemonHealth().noteFallback('config_updates', reason),
      },
      onLeaseActive: onElectronDaemonLeaseActive,
      adoptOwner: () => getDaemonOwnerSession({ reprobe: true }),
      isAnotherBuild: isAdmittedAnotherBuildDaemon,
    }),
  });
  const os = hostPlatform();
  const expectedSecureRootHash =
    params.expectedSecureRootHash ??
    (await hashCanonicalSecureStorageDir(
      dirname(getEnvironmentConfigFilePath()),
      os ? { os } : undefined,
    ));
  return route({ ...params, expectedSecureRootHash });
}
