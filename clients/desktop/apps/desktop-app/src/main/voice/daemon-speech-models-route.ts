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
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import {
  DAEMON_DOMAIN_IDS,
  getDaemonDomainRoute,
} from '../canopy-runtime/electron-daemon-runtime-client';
import type { CloudAccountDaemonRoute } from '../canopy-cloud/daemon-account-provisioning';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { getDataDir, isSameDataRoot } from '../lib/paths';

/**
 * Electron main's speech model store route on core-daemon (CAN-9909).
 *
 * core-daemon is the single writer of `<dataDir>/dictation/models` and
 * `.staging/` across macOS, Linux, and Windows (`win32: true`), serving all
 * 4 `core.dictation.model.*` ops and all 4 `core.voice.model.*` ops over
 * main's proven desktop peer. Nothing falls back to writing in process. The
 * same session reads `core.voice.speech.availability.get` (CAN-9909), on the
 * daemon's Cloud account, once it holds this app's current sign-in.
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
  Pick<
    typeof VOICE_QUERY_DEFINITIONS,
    'core.voice.model.status.get' | 'core.voice.speech.availability.get'
  >;

type SpeechModelsInstructionDefinitions =
  typeof DICTATION_INSTRUCTION_DEFINITIONS &
    typeof VOICE_INSTRUCTION_DEFINITIONS;

/** Main's daemon session seen through the speech-model and availability operations only. */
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
  /**
   * The app's sign-in as the session's daemon holds it (CAN-6997): the
   * account the availability answer is for. `identity` waits for this app's
   * provisioning to settle on the session, undefined when it does not hold
   * the current sign-in; `refused` tells a definite "signed out" from an
   * unsettled admission; `fence` reads the daemon's custody for `identity`
   * now (its credential and generation), undefined unless it holds it.
   * Absent: the daemon has no account authority.
   */
  readonly accountAdmission?: {
    identity(session: DaemonSpeechModelsClient): Promise<string | undefined>;
    refused(session: DaemonSpeechModelsClient): boolean;
    fence(
      session: DaemonSpeechModelsClient,
      identity: string,
    ): Promise<string | undefined>;
  };
  /** Hands main's session-start check the answer for `identity`. */
  readonly warm?: (identity: string, available: boolean) => Promise<void>;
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
  /** The paid cloud voice's availability on the daemon's Cloud account. */
  speechAvailability(): Promise<{ readonly available: boolean }>;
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

/** What an outage stops, for its message. */
function subject(operation: string): string {
  return operation === 'core.voice.speech.availability.get'
    ? "the paid voice can't be checked"
    : "speech models can't be managed";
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
        `The app's background service is unavailable, so ${subject(operation)} right now. Try again in a moment.`,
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
          `The app's background service is unavailable, so ${subject(operation)} right now. Try again in a moment.`,
        );
      }
      mapClientError(error);
    }
    if (!session.manifest.has('operations', operation)) {
      noteUnavailable(operation, 'operation not advertised');
      throw unavailableError(
        `The app's background service does not offer this yet, so ${subject(operation)}.`,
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

  function run<T extends { readonly revision: number }>(
    operation: string,
    track: RevisionTrack,
    call: (session: DaemonSpeechModelsClient) => Promise<T>,
  ): Promise<T> {
    return send(operation, call, (session, status) =>
      withMonotonicRevision(track, session, status),
    );
  }

  async function send<T>(
    operation: string,
    call: (session: DaemonSpeechModelsClient) => Promise<T>,
    after: (session: DaemonSpeechModelsClient, value: T) => T = (_, value) =>
      value,
  ): Promise<T> {
    const session = await connect(operation);
    try {
      return after(session, await call(session));
    } catch (error) {
      const wrapped = session.signal.aborted
        ? markUnreachable(error, 'connection_lost')
        : error;
      const reason = options.unreachableReason(wrapped);
      if (reason !== null) {
        noteUnavailable(operation, reason);
        throw unavailableError(
          `The app's background service stopped before answering, so ${subject(operation)}. Try again.`,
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
    speechAvailability: () =>
      send('core.voice.speech.availability.get', async (session) => {
        const admission = options.accountAdmission;
        if (!admission) return { available: false };
        // Only an answer for this app's current sign-in, once the daemon
        // holds it: signed out reads unavailable without asking, and a
        // provisioning still in flight or a reply that outlived its sign-in
        // is retried rather than shown for the wrong account. The daemon
        // answers for the custody it holds, so the same custody generation
        // on both sides of the query binds the answer to this sign-in, even
        // across a sign-out and back or another client's sign-in.
        const admitted = async (): Promise<
          { readonly identity: string; readonly fence: string } | undefined
        > => {
          const identity = await admission.identity(session);
          const fence =
            identity === undefined
              ? undefined
              : await admission.fence(session, identity);
          if (identity !== undefined && fence !== undefined)
            return { identity, fence };
          if (!admission.refused(session))
            throw unavailableError(
              "The app's background service is still signing in to the cloud. Try again in a moment.",
            );
          return undefined;
        };
        const before = await admitted();
        if (!before) return { available: false };
        const answer = await session.query(
          'core.voice.speech.availability.get',
          {},
        );
        const after = await admitted();
        if (!after) return { available: false };
        if (after.fence !== before.fence)
          throw unavailableError(
            'The cloud account changed while checking the paid voice. Try again.',
          );
        // Before the reply, so a Preview right after it starts paid.
        await options.warm?.(after.identity, answer.available);
        return answer;
      }),
  };
}

const owner = new AbortController();
/** Each production session's daemon client, for its account admission. */
const sessionClients = new WeakMap<
  DaemonSpeechModelsClient,
  ElectronDaemonClient
>();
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
  const { client } = await getElectronDaemonConnections().get(
    caller,
    owner.signal,
  );
  sessionClients.set(client, client);
  return client;
}

function cloudAccountRoute(): CloudAccountDaemonRoute | null {
  return getDaemonDomainRoute<CloudAccountDaemonRoute>(
    DAEMON_DOMAIN_IDS.cloudAccount,
  );
}

const PRODUCTION_ROUTE: DaemonSpeechModelsRoute = createDaemonSpeechModelsRoute(
  {
    reachable: () => !getElectronDaemonHealth().isLatched(),
    session: acquireProductionSession,
    accountAdmission: {
      identity: async (session) => {
        const route = cloudAccountRoute();
        const client = sessionClients.get(session);
        return route && client ? route.admissionIdentity(client) : undefined;
      },
      // Without account authority the daemon holds no sign-in: definite.
      refused: (session) => {
        const route = cloudAccountRoute();
        const client = sessionClients.get(session);
        return !route || !client || route.admissionRefused(client);
      },
      fence: async (session, identity) => {
        const route = cloudAccountRoute();
        const client = sessionClients.get(session);
        return route && client
          ? route.custodyFence(client, identity)
          : undefined;
      },
    },
    // A warm that fails leaves main to check at session start, as before.
    warm: (identity, available) =>
      import('../voice-call/cloud-speech-host')
        .then(({ warmCloudSpeechAvailability }) =>
          warmCloudSpeechAvailability(identity, available),
        )
        .catch(() => undefined),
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
