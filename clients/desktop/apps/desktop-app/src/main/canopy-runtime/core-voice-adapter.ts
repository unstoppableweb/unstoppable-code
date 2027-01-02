import {
  chatHostPlatform,
  openDaemonChatSession,
  typedChatDaemonError,
} from './daemon-chat-session';
import { createDaemonVoiceInstructions } from '../voice/daemon-voice-route';
import { untilCallAborted } from '@canopy/core-runtime';
import type { CoreDictationHost } from '@canopy/core-runtime/dictation';
import {
  createCoreVoiceHandlers,
  type CoreVoiceConversationHandlers,
  type CoreVoiceHandlers,
} from '@canopy/core-runtime/voice';
import { daemonSpeechModelsRoute } from '../voice/daemon-speech-models-route';
import { resolveSpeechDownloadProxies } from '../voice/speech-download-proxies';

type VoiceHostResolver = () => Promise<CoreDictationHost>;

function lazily<T>(load: () => Promise<T>): () => Promise<T> {
  let loaded: Promise<T> | null = null;
  return () => {
    loaded ??= load().catch((error: unknown) => {
      loaded = null;
      throw error;
    });
    return loaded;
  };
}

export function createCoreVoiceAdapter(resolveHost?: VoiceHostResolver): Pick<
  CoreVoiceHandlers,
  'queries' | 'instructions'
> & {
  instructions: CoreVoiceHandlers['instructions'] &
    CoreVoiceConversationHandlers['instructions'];
} {
  const cloudSpeechAvailable = async (): Promise<boolean> => {
    const { cloudSpeechAvailability } =
      await import('../voice-call/cloud-speech-host');
    return cloudSpeechAvailability().available();
  };
  const resolveInjected = resolveHost
    ? lazily(async () =>
        createCoreVoiceHandlers(await resolveHost(), {
          cloudSpeechAvailable,
        }),
      )
    : null;
  return {
    queries: {
      'core.voice.speech.availability.get': async (params, context) => {
        if (resolveInjected) {
          return (await resolveInjected()).queries[
            'core.voice.speech.availability.get'
          ](params, context);
        }
        return untilCallAborted(
          daemonSpeechModelsRoute().speechAvailability(),
          context.signal,
        );
      },
      'core.voice.model.status.get': async (params, context) => {
        if (resolveInjected) {
          return (await resolveInjected()).queries[
            'core.voice.model.status.get'
          ](params, context);
        }
        return untilCallAborted(
          daemonSpeechModelsRoute().voiceStatus(),
          context.signal,
        );
      },
    },
    instructions: {
      'core.voice.model.install': async (params, context) => {
        if (resolveInjected) {
          return (await resolveInjected()).instructions[
            'core.voice.model.install'
          ](params, context);
        }
        return daemonSpeechModelsRoute().voiceInstall(
          context.caller,
          resolveSpeechDownloadProxies,
        );
      },
      'core.voice.model.install.cancel': async (params, context) => {
        if (resolveInjected) {
          return (await resolveInjected()).instructions[
            'core.voice.model.install.cancel'
          ](params, context);
        }
        return untilCallAborted(
          daemonSpeechModelsRoute().voiceCancel(context.caller),
          context.signal,
        );
      },
      'core.voice.model.remove': async (params, context) => {
        if (resolveInjected) {
          return (await resolveInjected()).instructions[
            'core.voice.model.remove'
          ](params, context);
        }
        return untilCallAborted(
          daemonSpeechModelsRoute().voiceRemove(context.caller),
          context.signal,
        );
      },
      ...createDaemonVoiceInstructions({
        chatHostPlatform,
        openDaemonChatSession,
        typedChatDaemonError,
      }),
    },
  };
}
