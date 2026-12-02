import { randomBytes } from 'node:crypto';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { app, type IpcMainInvokeEvent, type WebContents } from 'electron';
import { APP_ADVISOR_PROJECT_ID } from '@canopy/protocol/chat-targets';
import { getModelDisplayName } from '@canopy/execution-engine/model-catalog';
import type { VoiceCallEvent } from '@canopy/protocol/remote-control';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { resolveWorkEntryForChat } from '../lib/cowork-work-entries';
import { logMainProcessInfo } from '../lib/main-process-logging';
import {
  isRemoteBridgeSender,
  remoteBridgeCommitGuard,
  resolveRemoteBridgeSender,
} from '../remote-control/host/bridge-window';
import { createOrchestratorChatReads } from '../remote-control/host/hosted-chat-desktop';
import { readOrchestratorTurnStatus } from '../remote-control/host/hosted-orchestrator-desktop';
import { VoiceCall, type CallOwner } from '../voice-call/call';
import { readHandoffReply } from '../voice-call/handoff-reply';
import {
  resolveVoiceCallConfig,
  voiceCallEnabled,
  type AsrModelFiles,
  type TtsModelFiles,
  type VoiceCallConfig,
} from '../voice-call/config';
import { resolveVoiceId } from '@canopy/core-runtime/voice';
import { readPreferencesFile } from '../lib/preferences-store';
import {
  resolveInstalledSpeechModel,
  resolveInstalledVoiceModel,
} from '../voice/speech-model-source';
import { voiceFeaturesEnabled } from '../voice/voice-features';
import { CanopyOperationError } from '@canopy/core-runtime';
import {
  VOICE_GRANTS,
  type VoiceAgentReply,
  type VoiceChatTarget,
} from '@canopy/protocol/canopy-core';
import { getActiveDesktopRuntime } from '../canopy-runtime/desktop-runtime';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import type { VoiceModeAgent } from '../voice-call/call';
import {
  VoiceReplyModelUnavailableError,
  type VoiceAgentTurn,
} from '../voice-call/conversation';
import type {
  HandoffReads,
  HandoffTarget,
} from '../voice-call/handoff-progress';
import { createLocalMediaEndpoint } from '../voice-call/local-media-endpoint';
import {
  createProviderLanguageModel,
  resolveReplyModel,
} from '../voice-call/provider-language-model';
import { openVoiceMediaWindow } from '../voice-call/media-window';
import { setVoiceCallServed } from '../voice-call/gate';
import { VoiceCallService, type ReplyModel } from '../voice-call/service';
import { startSpeechEngines } from '../voice-call/speech-host';
import { requestMicrophoneAccess } from '../voice/preload-bridge';
import { registerIpcHandler } from './register';

/** URL-safe random IDs for calls, phrases and TURN labels. */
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

/** The Work Entry holding a handed-off chat (desktop mode names none). */
async function entryOf(target: HandoffTarget): Promise<string | null> {
  if (target.worktreeId) return target.worktreeId;
  const { entryId } = await resolveWorkEntryForChat(
    APP_ADVISOR_PROJECT_ID,
    target.chatId,
  );
  return entryId;
}

function handoffReads(): HandoffReads {
  const port = createOrchestratorChatReads('voice-call');
  return {
    status: async (target) => {
      const entryId = await entryOf(target);
      if (entryId === null) return 'not_found';
      return readOrchestratorTurnStatus(port, {
        entryId,
        chatId: target.chatId,
        userMessageId: target.handoffId,
      });
    },
    reply: async (target) => {
      const entryId = await entryOf(target);
      if (entryId === null) return null;
      return readHandoffReply(port, {
        worktreeId: entryId,
        chatId: target.chatId,
        userMessageId: target.handoffId,
      });
    },
  };
}

/**
 * The configured reply model, through normal helper routing: the
 * small-tasks model for a phone call, voice mode's voice agent model
 * (which follows it until the person picks another) for `local`.
 */
async function replyModel(mode: 'phone' | 'local'): Promise<ReplyModel | null> {
  const choice = await resolveReplyModel(
    mode === 'local' ? 'voice-mode' : 'phone-call',
  );
  if (choice === null) return null;
  return {
    placement: choice.onComputer ? 'local' : 'cloud',
    label: getModelDisplayName(choice.model),
    languageModel: createProviderLanguageModel(choice),
  };
}

/**
 * The managed speech models (CAN-8467): the verified recognition model, and
 * the verified voices in the chosen voice and speed. Null where one is not
 * installed; Settings → Voice downloads them.
 */
async function installedModels(): Promise<{
  asr: AsrModelFiles | null;
  tts: TtsModelFiles | null;
}> {
  const [recognition, voices, preferences] = await Promise.all([
    resolveInstalledSpeechModel(),
    resolveInstalledVoiceModel(),
    readPreferencesFile(),
  ]);
  return {
    asr: recognition
      ? {
          root: recognition.directory,
          model:
            recognition.architecture === 'small-streaming' ? 'small' : 'medium',
        }
      : null,
    tts: voices
      ? {
          root: voices,
          voice: resolveVoiceId(preferences.voiceReadAloudVoice),
          ...(preferences.voiceSpeakingSpeed !== undefined
            ? { speed: preferences.voiceSpeakingSpeed }
            : {}),
        }
      : null,
  };
}

function readConfig(): Promise<VoiceCallConfig> {
  return resolveVoiceCallConfig({
    env: process.env,
    isPackaged: app.isPackaged,
    // Not on Linux yet: its recognition model serves the dictation helper,
    // which voice mode's speech engine can't read (CAN-8468).
    localEnabled:
      voiceFeaturesEnabled() && hostPlatformOperatingSystem() !== 'linux',
    models: installedModels,
  });
}

/** The caller voice mode's core operations run as: this computer's person. */
const VOICE_MODE_CALLER = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'voice-mode',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: [VOICE_GRANTS.read, VOICE_GRANTS.write],
} as const;

/** A refusal the person hears: the voice agent model can't run now. */
function spokenFailure(error: unknown): unknown {
  return error instanceof CanopyOperationError &&
    error.payload.code === 'core.voice.agentUnavailable'
    ? new VoiceReplyModelUnavailableError(error.payload.message)
    : error;
}

function agentTurn(reply: VoiceAgentReply): VoiceAgentTurn {
  return { say: reply.say, handoff: reply.handoff };
}

/** Voice mode's voice agent: `core.voice.*` on the desktop dispatcher. */
function voiceModeAgent(): VoiceModeAgent {
  const options = {
    caller: { ...VOICE_MODE_CALLER, grants: [...VOICE_MODE_CALLER.grants] },
  };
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
    answer: (target, sessionId, handoffId, send) =>
      runtime()
        .instruction(
          'core.voice.handoff.answer',
          { target, sessionId, handoffId, answer: send ? 'send' : 'decline' },
          options,
        )
        .then(agentTurn, (error: unknown) => {
          throw spokenFailure(error);
        }),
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

let service: VoiceCallService | null = null;

function createService(): VoiceCallService {
  return new VoiceCallService({
    enabled: (): boolean => voiceCallEnabled(process.env, app.isPackaged),
    readConfig,
    newId,
    now: (): number => Date.now(),
    replyModel,
    microphoneAllowed: async (): Promise<boolean> =>
      (await requestMicrophoneAccess()) === 'granted',
    createCall: (callId, owner, config, model, mode, target): VoiceCall => {
      if (!config.asr || !config.tts) throw new Error('voice_call_unavailable');
      return new VoiceCall(callId, owner, {
        models: { asr: config.asr, tts: config.tts },
        languageModel: model.languageModel,
        // Voice mode's voice agent runs in core and hands work to the
        // call's own chat (CAN-8468); a phone sends its own handoffs to the
        // Orchestrator and this computer follows them.
        ...(mode === 'local'
          ? { agent: voiceModeAgent(), target: target ?? null }
          : { handoffReads: handoffReads() }),
        openMedia: openVoiceMediaWindow,
        startSpeech: startSpeechEngines,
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

function ownerFor(
  sender: WebContents,
  controllerDeviceId: string,
  isAuthorized: () => boolean,
): CallOwner {
  return {
    controllerDeviceId,
    bridgeId: sender.id,
    // The bridge forwards what main sends it to its own session only.
    push: (event: VoiceCallEvent): void => {
      if (!sender.isDestroyed())
        sender.send(IPC_CHANNELS.voiceCallEvent, event);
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
    push: (event: VoiceCallEvent): void => {
      if (!sender.isDestroyed())
        sender.send(IPC_CHANNELS.voiceCallLocalEvent, event);
    },
    isAuthorized: (): boolean => !sender.isDestroyed(),
    onGone: (listener): (() => void) => onceDestroyed(sender, listener),
  };
}

/**
 * `voice-call:signal`: a paired phone's call signaling. Only a Remote
 * Control bridge reaches it (the host already refuses every controller kind
 * but mobile); this computer's own windows are refused.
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
        throw new Error('Voice calls come only from a paired phone.');
      return voiceCalls().handle(
        ownerFor(event.sender, controllerDeviceId, isAuthorized),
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
  app.once('will-quit', () => service?.endAll());
}
