import {
  app,
  MessageChannelMain,
  type IpcMainInvokeEvent,
  type WebContents,
} from 'electron';
import { z } from 'zod';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { resolveVoiceId } from '@canopy/core-runtime/voice';
import {
  VOICE_GRANTS,
  type CanopyCallerDescriptor,
  type VoiceModelStatus,
} from '@canopy/protocol/canopy-core';
import {
  DEFAULT_VOICE_SPEAKING_SPEED,
  VOICE_SPEAKING_SPEED_MAX,
  VOICE_SPEAKING_SPEED_MIN,
} from '@canopy/protocol/preferences';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import {
  ReadAloudRequestSchema,
  type ReadAloudEvent,
} from '@canopy/desktop-shared/voice-call/read-aloud';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import type { DesktopCanopyDispatcher } from '../canopy-runtime/desktop-runtime';
import { readPreferencesFile } from '../lib/preferences-store';
import { isRemoteBridgeSender } from '../remote-control/host/bridge-window';
import {
  createCloudSpeechSession,
  effectiveCloudTts,
  newCloudSpeechSessionId,
} from '../voice-call/cloud-speech-host';
import type { CloudTtsConfig } from '../voice-call/config';
import { startSynthesisWorker } from '../voice-call/speech-host';
import {
  ReadAloudService,
  type ReadAloudOwner,
} from '../voice/read-aloud-service';
import { resolveInstalledVoiceModel } from '../voice/speech-model-source';
import { logMainProcessInfo } from '../lib/main-process-logging';
import { registerIpcHandler } from './register';
import type { DesktopIpcCallerResolver } from './file-tree';

type VoiceDispatcher = Pick<DesktopCanopyDispatcher, 'query' | 'instruction'>;

/** Main's own caller for a first read aloud's download. */
const READ_ALOUD_CALLER: CanopyCallerDescriptor = {
  principalId: 'core',
  clientInstanceId: 'electron-main-read-aloud',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: [],
};

const VoiceModelRequestSchema = z.strictObject({
  op: z.enum(['status', 'install', 'cancel', 'remove']),
});

/**
 * `voice:voice-model` projects `core.voice.model.*` on the desktop
 * dispatcher (CAN-8467), as `voice:speech-model-*` does `core.dictation.*`.
 * A refusal the status explains (voice features off, no download location)
 * answers with that status; anything else rejects with its message.
 */
export function createVoiceModelActions(
  dispatcher: VoiceDispatcher,
  callerDescriptor: CanopyCallerDescriptor,
): Record<
  z.output<typeof VoiceModelRequestSchema>['op'],
  () => Promise<VoiceModelStatus>
> {
  const caller: CanopyCallerDescriptor = {
    ...callerDescriptor,
    grants: [VOICE_GRANTS.read, VOICE_GRANTS.write],
  };
  const status = (): Promise<VoiceModelStatus> =>
    dispatcher.query('core.voice.model.status.get', {}, { caller });
  const explainedByStatus = async (
    action: () => Promise<VoiceModelStatus>,
  ): Promise<VoiceModelStatus> => {
    try {
      return await action();
    } catch (error) {
      if (error instanceof CanopyOperationError) {
        const code = error.payload.code;
        if (
          code === 'core.voice.sourceUnavailable' ||
          code === 'core.voice.unsupported'
        )
          return status();
        throw new Error(error.payload.message);
      }
      throw error;
    }
  };
  return {
    status,
    install: () =>
      explainedByStatus(() =>
        dispatcher.instruction('core.voice.model.install', {}, { caller }),
      ),
    cancel: () =>
      explainedByStatus(() =>
        dispatcher.instruction(
          'core.voice.model.install.cancel',
          {},
          { caller },
        ),
      ),
    remove: () =>
      explainedByStatus(() =>
        dispatcher.instruction('core.voice.model.remove', {}, { caller }),
      ),
  };
}

/**
 * The chosen voice and speed, falling back to the defaults, and the paid
 * cloud voice when it is chosen and available now.
 */
async function voiceSettings(): Promise<{
  voice: string;
  speed: number;
  cloud: CloudTtsConfig | null;
}> {
  const preferences = await readPreferencesFile();
  const speed = preferences.voiceSpeakingSpeed;
  return {
    voice: resolveVoiceId(preferences.voiceReadAloudVoice),
    speed:
      speed !== undefined &&
      speed >= VOICE_SPEAKING_SPEED_MIN &&
      speed <= VOICE_SPEAKING_SPEED_MAX
        ? speed
        : DEFAULT_VOICE_SPEAKING_SPEED,
    cloud: await effectiveCloudTts(preferences, null),
  };
}

function ownerFor(sender: WebContents): ReadAloudOwner {
  return {
    id: sender.id,
    send: (event: ReadAloudEvent, port): void => {
      if (sender.isDestroyed()) {
        port?.close();
        return;
      }
      if (port)
        sender.postMessage(IPC_CHANNELS.voiceReadAloudEvent, event, [port]);
      else sender.send(IPC_CHANNELS.voiceReadAloudEvent, event);
    },
    onGone: (listener) => {
      if (sender.isDestroyed()) {
        listener();
        return (): void => undefined;
      }
      const onNavigation = (
        details: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>,
      ): void => {
        if (details.isMainFrame && !details.isSameDocument) listener();
      };
      sender.once('destroyed', listener);
      sender.on('did-start-navigation', onNavigation);
      return (): void => {
        sender.removeListener('destroyed', listener);
        sender.removeListener('did-start-navigation', onNavigation);
      };
    },
  };
}

/**
 * `voice:voice-model` (the voices' download in Settings),
 * `voice:read-aloud` (a window's read aloud sessions). Both serve this
 * computer's own windows only; a Remote Control
 * bridge is refused.
 */
export function registerReadAloudHandlers(
  dispatcher: VoiceDispatcher,
  resolveCaller: DesktopIpcCallerResolver,
): void {
  const mainActions = createVoiceModelActions(dispatcher, READ_ALOUD_CALLER);
  let service: ReadAloudService | null = null;
  const readAloud = (): ReadAloudService =>
    (service ??= new ReadAloudService({
      enabled: () => true,
      modelStatus: mainActions.status,
      installModel: mainActions.install,
      modelDirectory: resolveInstalledVoiceModel,
      voiceSettings,
      startWorker: startSynthesisWorker,
      // A billing session id per read aloud, minted here: the window's own
      // session id never names what is billed.
      cloudSession: ({ config, chat, reply, onFallback }) =>
        createCloudSpeechSession({
          config,
          surface: () => 'read_aloud',
          sessionId: newCloudSpeechSessionId(),
          chat: () => chat,
          reply,
          onFallback,
        }),
      newChannel: () => new MessageChannelMain(),
      timers: {
        setTimeout: (callback, ms) => setTimeout(callback, ms),
        clearTimeout: (handle) => clearTimeout(handle),
      },
    }));
  const refuseBridge = (event: IpcMainInvokeEvent): void => {
    if (isRemoteBridgeSender(event.sender))
      throw new Error('Read aloud runs only in this computer’s own windows.');
  };
  registerIpcHandler(
    IPC_CHANNELS.voiceModel,
    async (event: IpcMainInvokeEvent, raw: unknown) => {
      refuseBridge(event);
      const request = VoiceModelRequestSchema.parse(raw);
      return createVoiceModelActions(dispatcher, resolveCaller(event))[
        request.op
      ]();
    },
  );
  registerIpcHandler(
    IPC_CHANNELS.voiceReadAloud,
    (event: IpcMainInvokeEvent, raw: unknown): void => {
      refuseBridge(event);
      const request = ReadAloudRequestSchema.parse(raw);
      const owner = ownerFor(event.sender);
      switch (request.op) {
        case 'start':
          // Answers at once; the session reports its progress as events.
          readAloud()
            .start(
              owner,
              request.sessionId,
              request.sentences,
              request.chat ?? null,
            )
            .catch((error: unknown) =>
              logMainProcessInfo('read aloud session failed', {
                error: error instanceof Error ? error.message : String(error),
              }),
            );
          return;
        case 'stop':
          readAloud().stop(owner, request.sessionId);
          return;
        case 'played':
          readAloud().played(owner, request.sessionId);
          return;
      }
    },
  );
  app.once('will-quit', () => {
    service?.dispose();
  });
}
