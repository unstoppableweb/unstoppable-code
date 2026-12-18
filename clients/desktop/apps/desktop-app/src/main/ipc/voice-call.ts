import { randomBytes } from 'node:crypto';
import { app, type IpcMainInvokeEvent, type WebContents } from 'electron';
import { getModelDisplayName } from '@canopy/execution-engine/model-catalog';
import type { VoiceCallEvent } from '@canopy/protocol/remote-control';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { logMainProcessInfo } from '../lib/main-process-logging';
import {
  isRemoteBridgeSender,
  remoteBridgeCommitGuard,
  remoteBridgeControllerKind,
  resolveRemoteBridgeSender,
} from '../remote-control/host/bridge-window';
import { VoiceCall, type CallOwner } from '../voice-call/call';
import {
  resolveVoiceCallConfig,
  type AsrModelFiles,
  type LocalTtsFiles,
  type TtsModelFiles,
  type VoiceCallConfig,
} from '../voice-call/config';
import { resolveVoiceId } from '@canopy/core-runtime/voice';
import { readPreferencesFile } from '../lib/preferences-store';
import {
  installedAsrModel,
  resolveInstalledVoiceModel,
} from '../voice/speech-model-source';
import { phoneVoiceCallsEnabled } from '../voice/voice-features';
import { phoneCallCaller, voiceModeCaller } from '../voice/voice-mode-caller';
import {
  onVoiceChatTurnEnded,
  voiceChatWritable,
} from '../voice/voice-agent-host';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type {
  CanopyCallerDescriptor,
  DictationModelStatus,
  VoiceModelStatus,
  VoiceAgentReply,
  VoiceChatTarget,
} from '@canopy/protocol/canopy-core';
import { getActiveDesktopRuntime } from '../canopy-runtime/desktop-runtime';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import { createSpeechModelActions } from './voice-speech-model';
import { createVoiceModelActions } from './voice-read-aloud';
import {
  SpeechModelPreparer,
  type SpeechModelActions,
} from '../voice-call/speech-model-preparer';
import { TurnCredentialCache } from '../voice-call/turn-credential-cache';
import { issueWebTurnCredentials } from '../voice-call/web-turn-issuer';
import type { VoiceModeAgent } from '../voice-call/call';
import {
  VoiceReplyModelUnavailableError,
  type VoiceAgentTurn,
} from '../voice-call/conversation';
import { createLocalMediaEndpoint } from '../voice-call/local-media-endpoint';
import { resolveReplyModel } from '../voice-call/provider-language-model';
import { openVoiceMediaWindow } from '../voice-call/media-window';
import { setVoiceCallServed } from '../voice-call/gate';
import { getFeatureFlagService } from '../feature-flags';
import { subscribeCanopyCloudAccountChanges } from '../lib/canopy-cloud-account-store';
import { VoiceCallService, type ReplyModel } from '../voice-call/service';
import { startSpeechEngines } from '../voice-call/speech-host';
import {
  createCloudSpeechSession,
  effectiveCloudTts,
} from '../voice-call/cloud-speech-host';
import { requestMicrophoneAccess } from '../voice/preload-bridge';
import { sendToWebContents } from '../lib/web-contents-send';
import { registerIpcHandler } from './register';

/** URL-safe random IDs for calls and phrases. */
function newId(): string {
  return randomBytes(16).toString('base64url');
}

const timers = {
  setTimeout: (callback: () => void, ms: number): NodeJS.Timeout =>
    setTimeout(callback, ms),
  clearTimeout: (handle: NodeJS.Timeout): void => clearTimeout(handle),
  setInterval: (callback: () => void, ms: number): NodeJS.Timeout =>
    setInterval(callback, ms),
  clearInterval: (handle: NodeJS.Timeout): void => clearInterval(handle),
  now: (): number => Date.now(),
};

/**
 * The voice agent model, through normal helper routing (CAN-8468): the
 * Voice tab's choice, which follows the small tasks model until the person
 * picks another. Phone calls and voice mode share it (CAN-8781).
 */
async function replyModel(): Promise<ReplyModel | null> {
  const choice = await resolveReplyModel();
  if (choice === null) return null;
  return {
    placement: choice.onComputer ? 'local' : 'cloud',
    label: getModelDisplayName(choice.model),
  };
}

/**
 * The managed speech models (CAN-8467): the verified recognition model, and
 * the verified voices in the chosen voice and speed. Null where one is not
 * installed; Settings → Voice downloads them. With the paid cloud voice
 * chosen and available, synthesis speaks with it, the installed voices
 * standing by for a fallback: calls still need them up front.
 */
async function installedModels(): Promise<{
  asr: AsrModelFiles | null;
  tts: TtsModelFiles | null;
}> {
  const [asr, voices, preferences] = await Promise.all([
    installedAsrModel(),
    resolveInstalledVoiceModel(),
    readPreferencesFile(),
  ]);
  const local: LocalTtsFiles | null = voices
    ? {
        kind: 'local',
        root: voices,
        voice: resolveVoiceId(preferences.voiceReadAloudVoice),
        ...(preferences.voiceSpeakingSpeed !== undefined
          ? { speed: preferences.voiceSpeakingSpeed }
          : {}),
      }
    : null;
  return {
    asr,
    tts:
      local === null
        ? null
        : ((await effectiveCloudTts(preferences, local)) ?? local),
  };
}

function readConfig(): Promise<VoiceCallConfig> {
  return resolveVoiceCallConfig({
    enabled: phoneVoiceCallsEnabled(),
    localEnabled: true,
    models: installedModels,
  });
}

/** A refusal the person hears: the voice agent model can't run now. */
function spokenFailure(error: unknown): unknown {
  return error instanceof CanopyOperationError &&
    error.payload.code === 'core.voice.agentUnavailable'
    ? new VoiceReplyModelUnavailableError(error.payload.message)
    : error;
}

function agentTurn(reply: VoiceAgentReply): VoiceAgentTurn {
  return {
    say: reply.say,
    handoff: reply.handoff,
    ...(reply.delivery === undefined ? {} : { delivery: reply.delivery }),
  };
}

/**
 * The voice agent: `core.voice.*` on the desktop dispatcher, as `caller`.
 * Core sends each handoff as this same caller.
 */
function voiceAgent(caller: CanopyCallerDescriptor): VoiceModeAgent {
  const options = { caller };
  const runtime = (): ReturnType<typeof getActiveDesktopRuntime> =>
    getActiveDesktopRuntime();
  return {
    reply: (target: VoiceChatTarget, sessionId, utteranceId, text) =>
      runtime()
        .instruction(
          'core.voice.agent.reply',
          { target, sessionId, utteranceId, text: text.slice(0, 2_000) },
          options,
        )
        .then(agentTurn, (error: unknown) => {
          throw spokenFailure(error);
        }),
    answer: (target, sessionId, handoffId, send, spoken) =>
      runtime()
        .instruction(
          'core.voice.handoff.answer',
          {
            target,
            sessionId,
            handoffId,
            answer: send ? 'send' : 'decline',
            ...(spoken === undefined
              ? {}
              : {
                  spoken: {
                    utteranceId: spoken.utteranceId,
                    text: spoken.text.slice(0, 2_000),
                  },
                }),
          },
          options,
        )
        .then(agentTurn, (error: unknown) => {
          throw spokenFailure(error);
        }),
    follow: (target, sessionId, text, sentAfter) =>
      runtime()
        .instruction(
          'core.voice.handoff.follow',
          { target, sessionId, text: text.slice(0, 2_000), sentAfter },
          options,
        )
        .then((result) => result.handoff),
    report: (target, sessionId, handoffId) =>
      runtime()
        .instruction(
          'core.voice.handoff.report',
          { target, sessionId, handoffId },
          options,
        )
        .catch((error: unknown) => {
          // Core stopped following it (finished, or a long chat it can't
          // read), and said so if the person needed to hear it.
          if (
            error instanceof CanopyOperationError &&
            error.payload.code === 'core.voice.handoffNotFound'
          )
            return null;
          throw error;
        }),
  };
}

/** Main's own caller for the speech model downloads a phone's call needs. */
const PHONE_CALL_MODELS_CALLER: CanopyCallerDescriptor = {
  principalId: 'core',
  clientInstanceId: 'electron-main-phone-call-models',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: [],
};

/**
 * The recognition model and the voices, on the desktop dispatcher as
 * Settings and voice mode install them (`core.dictation.model.*`,
 * `core.voice.model.*`).
 */
function phoneCallModels(): {
  recognition: SpeechModelActions;
  voices: SpeechModelActions;
} {
  const recognition = (): ReturnType<typeof createSpeechModelActions> =>
    createSpeechModelActions(
      getActiveDesktopRuntime(),
      PHONE_CALL_MODELS_CALLER,
    );
  const voices = (): ReturnType<typeof createVoiceModelActions> =>
    createVoiceModelActions(
      getActiveDesktopRuntime(),
      PHONE_CALL_MODELS_CALLER,
    );
  return {
    recognition: {
      status: (): Promise<DictationModelStatus> => recognition().status(),
      install: (): Promise<DictationModelStatus> =>
        recognition().install('user'),
    },
    voices: {
      status: (): Promise<VoiceModelStatus> => voices().status(),
      install: (): Promise<VoiceModelStatus> => voices().install(),
    },
  };
}

/**
 * How long a phone's capabilities or start waits for TURN credentials before
 * answering without fresh ones; the issue keeps running for the next ask.
 */
const ICE_WAIT_MS = 3_000;

let service: VoiceCallService | null = null;

function createService(): VoiceCallService {
  const preparer = new SpeechModelPreparer({
    ...phoneCallModels(),
    timers,
    log: (message, fields): void => logMainProcessInfo(message, fields ?? {}),
  });
  const turn = new TurnCredentialCache({
    issue: issueWebTurnCredentials,
    now: (): number => Date.now(),
    setTimeout: timers.setTimeout,
  });
  // Credentials carry the account they were issued to: another account (or
  // none) never uses them.
  let accountId: string | null | undefined;
  subscribeCanopyCloudAccountChanges((entry) => {
    const next = entry?.account?.id ?? null;
    if (next !== accountId) turn.clear();
    accountId = next;
  });
  return new VoiceCallService({
    iceServers: () => turn.iceServers(ICE_WAIT_MS),
    enabled: phoneVoiceCallsEnabled,
    readConfig,
    prepareSpeechModels: (watcher) => preparer.prepare(watcher),
    newId,
    replyModel,
    microphoneAllowed: async (): Promise<boolean> =>
      (await requestMicrophoneAccess()) === 'granted',
    chatWritable: voiceChatWritable,
    createCall: (callId, owner, config, mode, target): VoiceCall => {
      if (!config.asr || !config.tts) throw new Error('voice_call_unavailable');
      return new VoiceCall(callId, owner, {
        models: { asr: config.asr, tts: config.tts },
        // The voice agent runs in core and hands work to the call's own
        // chat (CAN-8468): as this computer's person for voice mode, as the
        // paired phone for its call (CAN-8781).
        agent: voiceAgent(
          mode === 'local' ? voiceModeCaller() : phoneCallCaller(owner),
        ),
        target,
        onChatTurnEnded: onVoiceChatTurnEnded,
        openMedia: openVoiceMediaWindow,
        startSpeech: startSpeechEngines,
        cloudSpeech: createCloudSpeechSession,
        newId,
        timers,
        log: (message, fields): void =>
          logMainProcessInfo(message, fields ?? {}),
      });
    },
  });
}

/** Calls `listener` once `sender` is destroyed; returns its removal. */
function onceDestroyed(sender: WebContents, listener: () => void): () => void {
  if (sender.isDestroyed()) {
    listener();
    return (): void => undefined;
  }
  sender.once('destroyed', listener);
  return (): void => {
    sender.removeListener('destroyed', listener);
  };
}

/**
 * A paired phone's or browser's call owner: the Remote Control bridge that
 * placed the call. Exported for the host authorization golden, which pins
 * that its events take the bridge's push path.
 */
export function ownerFor(
  sender: WebContents,
  controllerDeviceId: string,
  isAuthorized: () => boolean,
  greets: boolean,
): CallOwner {
  return {
    controllerDeviceId,
    greets,
    bridgeId: sender.id,
    // The bridge forwards what main sends it to its own session only. Only
    // `sendToWebContents` reaches the bridge's push path: a raw `send` goes to
    // the hidden bridge page, which listens for none of it, so the phone or
    // browser would never hear the call's ICE, states or captions.
    push: (event: VoiceCallEvent): void => {
      if (!sender.isDestroyed())
        sendToWebContents(sender, IPC_CHANNELS.voiceCallEvent, event);
    },
    isAuthorized,
    onGone: (listener): (() => void) => onceDestroyed(sender, listener),
  };
}

/** Desktop voice mode's owner: the app window that started it. */
function localOwnerFor(sender: WebContents): CallOwner {
  return {
    controllerDeviceId: 'this-computer',
    bridgeId: sender.id,
    // Voice mode opens quietly (it starts through `local-started`).
    greets: false,
    push: (event: VoiceCallEvent): void => {
      if (!sender.isDestroyed())
        sender.send(IPC_CHANNELS.voiceCallLocalEvent, event);
    },
    isAuthorized: (): boolean => !sender.isDestroyed(),
    onGone: (listener): (() => void) => onceDestroyed(sender, listener),
  };
}

/**
 * `voice-call:signal`: a paired phone's or web Remote Control's call
 * signaling (CAN-8620). Only a Remote Control bridge reaches it (the host
 * refuses every controller kind but mobile and browser); this computer's own
 * windows are refused.
 *
 * `voice-call:local`: desktop voice mode, for this computer's own windows
 * only (never tunneled, and refused to a controller's bridge).
 */
export function registerVoiceCallHandlers(): void {
  const voiceCalls = (): VoiceCallService => (service ??= createService());
  registerIpcHandler(
    IPC_CHANNELS.voiceCallSignal,
    async (event: IpcMainInvokeEvent, request: unknown) => {
      const controllerDeviceId = resolveRemoteBridgeSender(event.sender);
      const isAuthorized = remoteBridgeCommitGuard(event.sender);
      if (
        controllerDeviceId === null ||
        isAuthorized === undefined ||
        !isAuthorized()
      )
        throw new Error(
          'Voice calls come only from a paired phone or web Remote Control.',
        );
      return voiceCalls().handle(
        ownerFor(
          event.sender,
          controllerDeviceId,
          isAuthorized,
          // Web Remote Control's voice mode opens quietly, as this
          // computer's voice mode does. Every other caller is a phone, which
          // keeps its greeting even when its pairing predates device kinds
          // and reads as another kind.
          remoteBridgeControllerKind(event.sender) !== 'browser',
        ),
        request,
      );
    },
  );
  registerIpcHandler(
    IPC_CHANNELS.voiceCallLocal,
    async (event: IpcMainInvokeEvent, request: unknown) => {
      if (isRemoteBridgeSender(event.sender))
        throw new Error('Voice mode runs only in this computer’s own windows.');
      const sender = event.sender;
      return voiceCalls().handleLocal(localOwnerFor(sender), request, () =>
        createLocalMediaEndpoint(sender),
      );
    },
  );
  setVoiceCallServed(() => voiceCalls().serves());
  // A call already connected ends when either flag turns phone calls off.
  getFeatureFlagService().onSnapshotChanged(() => service?.endPhoneCallIfOff());
  app.once('will-quit', () => service?.endAll());
}
