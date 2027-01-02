import {
  captureWindowsClosureContext,
  LocalAuthorityIdentityError,
} from '@canopy/core-platform';
import {
  type PlatformPowerServices,
  type PlatformSecureFileServices,
  type PlatformServices,
  type PlatformSupervisionServices,
  PlatformTrashError,
  type PlatformTrashServices,
} from '@canopy/core-runtime';

export interface ClosureGate {
  readonly platform: PlatformServices;
  readonly windowsPrincipal?: () => Promise<string>;
  seal(): void;
}

const SEALED = 'daemon closure sealed';

export function createClosureGate(
  raw: PlatformServices,
  host: { readonly windowsPrincipal?: () => Promise<string> } = {},
): ClosureGate {
  const checkContext = captureWindowsClosureContext();
  let sealed = false;
  const { secureFiles, supervision, power, trash } = raw;
  const { windowsPrincipal } = host;
  const gatedFiles: PlatformSecureFileServices = {
    ...secureFiles,
    syncDirectory: async (path) => {
      checkContext();
      if (sealed) throw new Error(SEALED);
      return secureFiles.syncDirectory(path);
    },
    permissions: async (request) => {
      checkContext();
      if (sealed) return { state: 'unverifiable', reason: SEALED };
      return secureFiles.permissions(request);
    },
  };
  const gatedSupervision: PlatformSupervisionServices = {
    ...supervision,
    killProcessTree: () =>
      Promise.reject(new Error('Process tree termination is unavailable.')),
    inspectProcess: async (request) => {
      checkContext();
      if (sealed) return { state: 'unverifiable', reason: SEALED };
      return supervision.inspectProcess(request);
    },
    readProcessTable: async (request) => {
      checkContext();
      if (sealed) return { kind: 'unavailable', reason: SEALED };
      return supervision.readProcessTable(request);
    },
    ...(supervision.terminateIdentifiedProcess && {
      terminateIdentifiedProcess: async (request) => {
        checkContext();
        if (sealed) return { state: 'unverifiable', reason: SEALED };
        return (
          supervision.terminateIdentifiedProcess?.(request) ?? {
            state: 'unverifiable',
            reason: 'Proven termination is unavailable.',
          }
        );
      },
    }),
    ...(supervision.listProcessGroup && {
      listProcessGroup: async (request) => {
        checkContext();
        if (sealed) return { state: 'unverifiable', reason: SEALED };
        return (
          supervision.listProcessGroup?.(request) ?? {
            state: 'unverifiable',
            reason: 'Process groups are unavailable.',
          }
        );
      },
    }),
  };
  const gatedPower: PlatformPowerServices = {
    mechanism: power.mechanism,
    preventSystemSleep: (request) => {
      checkContext();
      if (sealed) return { kind: 'unavailable', reason: SEALED };
      return power.preventSystemSleep(request);
    },
  };
  const gatedTrash: PlatformTrashServices | undefined = trash && {
    trashItem: async (path) => {
      checkContext();
      if (sealed) throw new PlatformTrashError('unavailable', SEALED);
      return trash.trashItem(path);
    },
  };
  return Object.freeze({
    platform: Object.freeze({
      ...raw,
      secureFiles: Object.freeze(gatedFiles),
      supervision: Object.freeze(gatedSupervision),
      power: Object.freeze(gatedPower),
      ...(gatedTrash && { trash: Object.freeze(gatedTrash) }),
    }),
    ...(windowsPrincipal && {
      windowsPrincipal: async (): Promise<string> => {
        checkContext();
        if (sealed)
          throw new LocalAuthorityIdentityError('principal_unavailable');
        return windowsPrincipal();
      },
    }),
    seal: (): void => {
      sealed = true;
    },
  });
}
