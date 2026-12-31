import {
  CANOPY_OUTCOME_UNKNOWN_CODE,
  CORE_REMOTE_CONTROL_HOST_ERROR_CODES,
  CORE_REMOTE_CONTROL_HOST_INSTRUCTION_DEFINITIONS,
  CORE_REMOTE_CONTROL_HOST_QUERY_DEFINITIONS,
  CORE_REMOTE_CONTROL_HOST_SCHEMA_REVISIONS,
  CORE_REMOTE_CONTROL_HOST_STATUS_SCHEMA_REVISION,
  CORE_REMOTE_CONTROL_HOST_STREAM_DEFINITIONS,
  type CoreRemoteControlHostFile,
  type CoreRemoteControlHostNameResult,
  type CoreRemoteControlHostRelayState,
} from '@canopy/protocol/canopy-core';
import { REMOTE_CONTROL_LABEL } from '@canopy/protocol/ui-labels';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../runtime/errors';
import type { CanopyHandlerContext } from '../../runtime/types';
import type { RemoteControlComputerName } from './computer-name';
import {
  remoteControlDesktopHostPresent,
  remoteControlNameSetInDesktopApp,
} from './desktop-key';
import { remoteControlHostKeyUnavailable } from './host-key';
import type { RemoteControlHostState } from './state';

export type RemoteControlRelayStatus =
  | CoreRemoteControlHostRelayState
  | 'desktop_app';

export interface RemoteControlHostModuleOptions {
  readonly state: RemoteControlHostState;
  readonly computerName: RemoteControlComputerName;
  readonly desktopKeyPresent: () => Promise<boolean>;
  readonly listSupported: boolean;
  readonly leaseCurrent: (leaseId: string) => boolean;
  readonly relayStatus?: () => RemoteControlRelayStatus;
}

function notEnabled(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: CORE_REMOTE_CONTROL_HOST_ERROR_CODES.notEnabled,
    message: `Turn on ${REMOTE_CONTROL_LABEL} before pairing a device.`,
    retry: { kind: 'never' },
  });
}

function platformUnsupported(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: CORE_REMOTE_CONTROL_HOST_ERROR_CODES.platformUnsupported,
    message: `${REMOTE_CONTROL_LABEL} on this computer isn't supported on Windows yet. Use the desktop app.`,
    retry: { kind: 'never' },
  });
}

function stillWanted(signal: AbortSignal): void {
  if (signal.aborted)
    throw new CanopyOperationError({
      kind: 'cancelled',
      message: 'The request was cancelled.',
      retry: { kind: 'never' },
    });
}

function outcomeUnknown(error: unknown): error is CanopyOperationError {
  return (
    error instanceof CanopyOperationError &&
    error.payload.code === CANOPY_OUTCOME_UNKNOWN_CODE
  );
}

function stillCurrent(
  context: CanopyHandlerContext,
  now: number,
  leaseCurrent: (leaseId: string) => boolean,
): void {
  stillWanted(context.signal);
  const { deadlineAt } = context.metadata;
  if (deadlineAt !== undefined && Date.parse(deadlineAt) <= now)
    throw new CanopyOperationError({
      kind: 'deadline_exceeded',
      message: 'The request ran past its deadline before anything changed.',
      retry: { kind: 'never' },
    });
  if (context.lease === undefined || !leaseCurrent(context.lease.leaseId))
    throw new CanopyOperationError({
      kind: 'deadline_exceeded',
      message: "The request's lease ended before anything changed.",
      retry: { kind: 'never' },
    });
}

function startWriting(
  context: CanopyHandlerContext,
  now: number,
  leaseCurrent: (leaseId: string) => boolean,
): void {
  stillCurrent(context, now, leaseCurrent);
  context.markDispatched?.();
}

export function createRemoteControlHostModule(
  options: RemoteControlHostModuleOptions,
): RuntimeModule {
  const {
    state,
    computerName,
    desktopKeyPresent,
    listSupported,
    leaseCurrent,
    relayStatus,
  } = options;
  const { store, key, serialized, livePairing, endPairing } = state;
  const save = (
    file: CoreRemoteControlHostFile,
    change: Partial<CoreRemoteControlHostFile>,
  ): Promise<void> => store.write({ ...file, ...change });
  const readName = async (): Promise<CoreRemoteControlHostNameResult> => {
    const { name, readable } = await computerName.read();
    return {
      name,
      hostName: computerName.hostName(),
      problem: readable ? null : 'unreadable',
    };
  };

  const following = new Set<() => void>();
  const setName = async (
    name: string | null,
    context: CanopyHandlerContext,
  ): Promise<CoreRemoteControlHostNameResult> => {
    startWriting(context, state.now(), leaseCurrent);
    await computerName.write(name);
    return readName();
  };

  return defineRuntimeModule({
    name: 'core.remoteControl.host',
    plane: 'core',
    definitions: {
      queries: CORE_REMOTE_CONTROL_HOST_QUERY_DEFINITIONS,
      instructions: CORE_REMOTE_CONTROL_HOST_INSTRUCTION_DEFINITIONS,
      streams: CORE_REMOTE_CONTROL_HOST_STREAM_DEFINITIONS,
    },
    handlers: {
      queries: {
        'core.remoteControl.host.status': ({ revision }) =>
          serialized(async () => {
            const file = await store.read();
            const pairing = livePairing();
            const desktopApp =
              file.enabled &&
              file.host !== null &&
              revision === CORE_REMOTE_CONTROL_HOST_STATUS_SCHEMA_REVISION &&
              (relayStatus
                ? relayStatus() === 'desktop_app'
                : await desktopKeyPresent());
            const relay = (): CoreRemoteControlHostRelayState => {
              if (!file.enabled || file.host === null || !relayStatus)
                return 'off';
              return relayStatus() === 'connected'
                ? 'connected'
                : 'unavailable';
            };
            return {
              enabled: file.enabled,
              host: file.host && {
                deviceId: file.host.deviceId,
                publicKey: file.host.publicKey,
              },
              devices: file.devices.length,
              pairingExpiresAt:
                pairing && new Date(pairing.expiresAt).toISOString(),
              ...(revision !== undefined && { relay: relay() }),
              ...(desktopApp && { desktopApp }),
            };
          }),
        'core.remoteControl.host.devices.list': () =>
          serialized(async () => ({
            devices: [...(await store.read()).devices],
          })),
        'core.remoteControl.host.name.get': () => serialized(readName),
      },
      instructions: {
        'core.remoteControl.host.enable': (_, context) =>
          serialized(async () => {
            if (await desktopKeyPresent())
              throw remoteControlDesktopHostPresent();
            if (!listSupported) throw platformUnsupported();
            const file = await store.read();
            startWriting(context, state.now(), leaseCurrent);
            const presence = await key.presence().catch(() => 'unreadable');
            if (presence === 'unreadable' && file.host !== null)
              throw remoteControlHostKeyUnavailable();
            const listedKeyHeld =
              file.host !== null &&
              presence === 'stored' &&
              (await key.checkPair(file.host)) === 'match';
            if (file.host !== null && listedKeyHeld) {
              await save(file, { enabled: true });
              return {
                host: {
                  deviceId: file.host.deviceId,
                  publicKey: file.host.publicKey,
                },
                identity: 'existing' as const,
              };
            }
            const cleared = {
              ...file,
              enabled: false,
              host: null,
              devices: [],
            };
            try {
              await store.write(cleared);
            } catch (error) {
              if (outcomeUnknown(error)) endPairing();
              throw error;
            }
            endPairing();
            const host = await key.create();
            await save(cleared, {
              enabled: true,
              host: { ...host, createdAt: new Date(state.now()).toISOString() },
            });
            return {
              host,
              identity:
                file.host === null
                  ? ('created' as const)
                  : ('replaced' as const),
            };
          }),
        'core.remoteControl.host.disable': (_, context) =>
          serialized(async () => {
            if (!listSupported) return { changed: false };
            const file = await store.read();
            const hadPairing = livePairing() !== null;
            startWriting(context, state.now(), leaseCurrent);
            let unconfirmed: CanopyOperationError | null = null;
            try {
              await save(file, { enabled: false });
            } catch (error) {
              if (!outcomeUnknown(error)) throw error;
              unconfirmed = error;
            }
            endPairing();
            if (unconfirmed !== null) throw unconfirmed;
            return { changed: file.enabled || hadPairing };
          }),
        'core.remoteControl.host.pairing.create': ({ workspaceIds }, context) =>
          serialized(async () => {
            const file = await store.read();
            if (!file.enabled || file.host === null) throw notEnabled();
            if (await desktopKeyPresent())
              throw remoteControlDesktopHostPresent();
            startWriting(context, state.now(), leaseCurrent);
            const { secret, expiresAt } = state.openPairing(workspaceIds ?? []);
            return {
              deviceId: file.host.deviceId,
              secret: secret.toString('base64url'),
              expiresAt: new Date(expiresAt).toISOString(),
            };
          }),
        'core.remoteControl.host.devices.revoke': ({ deviceId }, context) =>
          serialized(async () => {
            if (!listSupported) return { removed: false };
            const file = await store.read();
            const devices = file.devices.filter(
              (device) => device.deviceId !== deviceId,
            );
            startWriting(context, state.now(), leaseCurrent);
            await save(file, { devices });
            return { removed: devices.length !== file.devices.length };
          }),
        'core.remoteControl.host.name.set': ({ name }, context) =>
          serialized(async () => {
            if (following.size > 0 || (await desktopKeyPresent()))
              throw remoteControlNameSetInDesktopApp();
            if (!listSupported) throw platformUnsupported();
            return setName(name, context);
          }),
        'core.remoteControl.host.appName.set': ({ name }, context) =>
          serialized(() => setName(name, context)),
      },
      streams: {
        'core.remoteControl.host.appName.events': async (
          _params,
          _context,
          sink,
        ) => {
          const send = async (): Promise<void> => {
            if (sink.emit(await serialized(readName)) === null) stop();
          };
          const unlisten = computerName.onChange(() => void send());
          const stop = (): void => {
            following.delete(stop);
            unlisten();
          };
          following.add(stop);
          await send();
          return stop;
        },
      },
    },
    schemaRevisions: CORE_REMOTE_CONTROL_HOST_SCHEMA_REVISIONS,
  });
}
