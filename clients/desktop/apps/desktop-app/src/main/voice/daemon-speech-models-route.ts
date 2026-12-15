import { CanopyClientError, type CanopyClient } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  DICTATION_GRANTS,
  VOICE_GRANTS,
  type CanopyCallerDescriptor,
  type DICTATION_INSTRUCTION_DEFINITIONS,
  type DICTATION_QUERY_DEFINITIONS,
  type DictationModelStatus,
  type VOICE_INSTRUCTION_DEFINITIONS,
  type VOICE_QUERY_DEFINITIONS,
  type VoiceModelStatus,
} from '@canopy/protocol/canopy-core';
import {
  daemonUnreachableReason,
  markUnreachable,
} from '../canopy-runtime/electron-daemon-connection';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { getDataDir, isSameDataRoot } from '../lib/paths';

/**
 * Electron main's speech model store route on core-daemon (CAN-9909).
 *
 * core-daemon is the single writer of `<dataDir>/dictation/models` and
 * `.staging/` across macOS, Linux, and Windows (`win32: true`), serving all
 * 4 `core.dictation.model.*` ops and all 4 `core.voice.model.*` ops over
 * main's proven desktop peer. Nothing falls back to writing in process.
 */
export const DAEMON_SPEECH_MODELS_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

const REMOTE_PRINCIPAL_PREFIX = 'remote-device:';

const SPEECH_MODEL_GRANTS = [
  DICTATION_GRANTS.read,
  DICTATION_GRANTS.write,
  VOICE_GRANTS.read,
  VOICE_GRANTS.write,
] as const;

type SpeechModelsQueryDefinitions = typeof DICTATION_QUERY_DEFINITIONS &
  Pick<typeof VOICE_QUERY_DEFINITIONS, 'core.voice.model.status.get'>;

type SpeechModelsInstructionDefinitions =
  typeof DICTATION_INSTRUCTION_DEFINITIONS &
    typeof VOICE_INSTRUCTION_DEFINITIONS;

/** Main's daemon session seen through the 8 speech-model operations only. */
export interface DaemonSpeechModelsClient {
  readonly query: CanopyClient<
    SpeechModelsQueryDefinitions,
    SpeechModelsInstructionDefinitions,
    Record<string, never>
  >['query'];
  readonly instruction: CanopyClient<
    SpeechModelsQueryDefinitions,
    SpeechModelsInstructionDefinitions,
    Record<string, never>
  >['instruction'];
  readonly signal: AbortSignal;
  readonly manifest: Pick<
    CanopyClient<
      SpeechModelsQueryDefinitions,
      SpeechModelsInstructionDefinitions,
      Record<string, never>
    >['manifest'],
    'has'
  >;
}

export interface DaemonSpeechModelsRouteOptions {
  readonly platform?: PlatformOperatingSystem | null;
  readonly reachable: () => boolean;
  readonly session: (operation: string) => Promise<DaemonSpeechModelsClient>;
  readonly unreachableReason: (error: unknown) => string | null;
  readonly noteUnavailable?: (operation: string, reason: string) => void;
}

export interface DaemonSpeechModelsRoute {
  dictationStatus(): Promise<DictationModelStatus>;
  dictationInstall(
    trigger: 'user' | 'launch',
    caller: CanopyCallerDescriptor,
  ): Promise<DictationModelStatus>;
  dictationCancel(
    caller: CanopyCallerDescriptor,
  ): Promise<DictationModelStatus>;
  dictationRemove(
    caller: CanopyCallerDescriptor,
  ): Promise<DictationModelStatus>;
  voiceStatus(): Promise<VoiceModelStatus>;
  voiceInstall(caller: CanopyCallerDescriptor): Promise<VoiceModelStatus>;
  voiceCancel(caller: CanopyCallerDescriptor): Promise<VoiceModelStatus>;
  voiceRemove(caller: CanopyCallerDescriptor): Promise<VoiceModelStatus>;
}

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

function unavailableError(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message,
    retry: { kind: 'same_request' },
  });
}

function refuseRemoteWrite(caller: CanopyCallerDescriptor): void {
  if (!caller.principalId.startsWith(REMOTE_PRINCIPAL_PREFIX)) return;
  throw new CanopyOperationError({
    kind: 'permission_denied',
    message: 'Only someone at this computer can change its speech model.',
    retry: { kind: 'never' },
  });
}

function mapClientError(error: unknown): never {
  if (error instanceof CanopyOperationError) throw error;
  if (error instanceof CanopyClientError) {
    throw new CanopyOperationError(error.payload);
  }
  throw error;
}

export function createDaemonSpeechModelsRoute(
  options: DaemonSpeechModelsRouteOptions,
): DaemonSpeechModelsRoute {
  const noteUnavailable =
    options.noteUnavailable ??
    ((operation: string, reason: string): void => {
      logMainProcessWarn('Speech model operation unavailable', {
        operation,
        reason,
      });
    });

  async function connect(operation: string): Promise<DaemonSpeechModelsClient> {
    const platform =
      options.platform !== undefined ? options.platform : hostPlatform();
    const selected =
      platform !== null && DAEMON_SPEECH_MODELS_PLATFORMS[platform] === true;
    if (!selected || !options.reachable()) {
      noteUnavailable(operation, selected ? 'latched' : 'not selected');
      throw unavailableError(
        "The app's background service is unavailable, so speech models can't be managed right now. Try again in a moment.",
      );
    }
    let session: DaemonSpeechModelsClient;
    try {
      session = await options.session(operation);
    } catch (error) {
      const reason = options.unreachableReason(error);
      if (reason !== null) {
        noteUnavailable(operation, reason);
        throw unavailableError(
          "The app's background service is unavailable, so speech models can't be managed right now. Try again in a moment.",
        );
      }
      mapClientError(error);
    }
    if (!session.manifest.has('operations', operation)) {
      noteUnavailable(operation, 'operation not advertised');
      throw unavailableError(
        "The app's background service does not advertise this speech model operation yet.",
      );
    }
    return session;
  }

  interface RevisionTrack {
    session: DaemonSpeechModelsClient | null;
    offset: number;
    lastEmitted: number;
  }

  const dictationRevision: RevisionTrack = {
    session: null,
    offset: 0,
    lastEmitted: -1,
  };
  const voiceRevision: RevisionTrack = {
    session: null,
    offset: 0,
    lastEmitted: -1,
  };

  function withMonotonicRevision<T extends { readonly revision: number }>(
    track: RevisionTrack,
    session: DaemonSpeechModelsClient,
    status: T,
  ): T {
    if (track.session !== null && track.session !== session) {
      track.offset = track.lastEmitted + 1;
    }
    track.session = session;
    const revision = track.offset + status.revision;
    if (revision > track.lastEmitted) {
      track.lastEmitted = revision;
    }
    return revision === status.revision ? status : { ...status, revision };
  }

  async function run<T extends { readonly revision: number }>(
    operation: string,
    track: RevisionTrack,
    call: (session: DaemonSpeechModelsClient) => Promise<T>,
  ): Promise<T> {
    const session = await connect(operation);
    try {
      const status = await call(session);
      return withMonotonicRevision(track, session, status);
    } catch (error) {
      const wrapped = session.signal.aborted
        ? markUnreachable(error, 'connection_lost')
        : error;
      const reason = options.unreachableReason(wrapped);
      if (reason !== null) {
        noteUnavailable(operation, reason);
        throw unavailableError(
          "The app's background service stopped before confirming the speech model operation. Try again.",
        );
      }
      mapClientError(wrapped);
    }
  }

  return {
    dictationStatus: () =>
      run('core.dictation.model.status.get', dictationRevision, (session) =>
        session.query('core.dictation.model.status.get', {}),
      ),
    dictationInstall: async (trigger, caller) => {
      refuseRemoteWrite(caller);
      return run('core.dictation.model.install', dictationRevision, (session) =>
        session.instruction('core.dictation.model.install', { trigger }),
      );
    },
    dictationCancel: async (caller) => {
      refuseRemoteWrite(caller);
      return run(
        'core.dictation.model.install.cancel',
        dictationRevision,
        (session) =>
          session.instruction('core.dictation.model.install.cancel', {}),
      );
    },
    dictationRemove: async (caller) => {
      refuseRemoteWrite(caller);
      return run('core.dictation.model.remove', dictationRevision, (session) =>
        session.instruction('core.dictation.model.remove', {}),
      );
    },
    voiceStatus: () =>
      run('core.voice.model.status.get', voiceRevision, (session) =>
        session.query('core.voice.model.status.get', {}),
      ),
    voiceInstall: async (caller) => {
      refuseRemoteWrite(caller);
      return run('core.voice.model.install', voiceRevision, (session) =>
        session.instruction('core.voice.model.install', {}),
      );
    },
    voiceCancel: async (caller) => {
      refuseRemoteWrite(caller);
      return run('core.voice.model.install.cancel', voiceRevision, (session) =>
        session.instruction('core.voice.model.install.cancel', {}),
      );
    },
    voiceRemove: async (caller) => {
      refuseRemoteWrite(caller);
      return run('core.voice.model.remove', voiceRevision, (session) =>
        session.instruction('core.voice.model.remove', {}),
      );
    },
  };
}

const owner = new AbortController();
let verifiedDataRootPair: { canonical: string; local: string } | null = null;

async function acquireProductionSession(
  operation: string,
): Promise<DaemonSpeechModelsClient> {
  getElectronDaemonHealth().setConsumerEnabled('speech_models', true);
  let context: { authorityId: string; canonicalDataRoot: string };
  try {
    context = await getElectronDaemonFilesContext();
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  const localDataDir = getDataDir();
  if (
    verifiedDataRootPair === null ||
    verifiedDataRootPair.canonical !== context.canonicalDataRoot ||
    verifiedDataRootPair.local !== localDataDir
  ) {
    if (!(await isSameDataRoot(context.canonicalDataRoot, localDataDir))) {
      logMainProcessWarn('Speech model operation unavailable', {
        operation,
        reason: 'another data root spelling',
      });
      throw unavailableError(
        "The app's background service is using a different data root.",
      );
    }
    verifiedDataRootPair = {
      canonical: context.canonicalDataRoot,
      local: localDataDir,
    };
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:speech-models',
    authorityId: context.authorityId,
    interfaceKind: 'desktop',
    grants: [...SPEECH_MODEL_GRANTS],
  };
  const session: DaemonSpeechModelsClient = (
    await getElectronDaemonConnections().get(caller, owner.signal)
  ).client;
  return session;
}

const PRODUCTION_ROUTE: DaemonSpeechModelsRoute = createDaemonSpeechModelsRoute(
  {
    reachable: () => !getElectronDaemonHealth().isLatched(),
    session: acquireProductionSession,
    unreachableReason: (error) => {
      const reason = daemonUnreachableReason(error);
      if (reason !== null) {
        getElectronDaemonHealth().noteFallback('speech_models', reason);
      }
      return reason;
    },
  },
);

let registeredRoute: DaemonSpeechModelsRoute | null = null;

/** Test seam: replaces the production daemon route and returns its unregister. */
export function registerDaemonSpeechModelsRoute(
  route: DaemonSpeechModelsRoute,
): () => void {
  registeredRoute = route;
  return () => {
    if (registeredRoute === route) registeredRoute = null;
  };
}

export function daemonSpeechModelsRoute(): DaemonSpeechModelsRoute {
  return registeredRoute ?? PRODUCTION_ROUTE;
}
