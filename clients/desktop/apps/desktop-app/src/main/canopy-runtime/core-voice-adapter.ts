import { untilCallAborted } from '@canopy/core-runtime';
import type { CoreDictationHost } from '@canopy/core-runtime/dictation';
import {
  createCoreVoiceConversationHandlers,
  createCoreVoiceHandlers,
  type CoreVoiceConversationHandlers,
  type CoreVoiceConversationHost,
  type CoreVoiceHandlers,
} from '@canopy/core-runtime/voice';
import { daemonSpeechModelsRoute } from '../voice/daemon-speech-models-route';

/*
 * Registers `core.voice.*` on the desktop dispatcher.
 *
 * - `core.voice.model.{status.get,install,install.cancel,remove}` (CAN-8467,
 *   CAN-9909): in production (no injected host), all 4 operations forward
 *   fail-closed to core-daemon, which is the single writer of
 *   `<dataDir>/dictation/models` alongside `core.dictation.model.*`.
 * - `core.voice.speech.availability.get` (CAN-9909): in production, forwards
 *   fail-closed to core-daemon, which checks with its own Cloud account
 *   (CAN-6997 custody). Main's session-start check (cloud-speech-host.ts
 *   effectiveCloudTts) stays a read-only second reader beside the synthesis
 *   connection main still opens.
 * - `core.voice.agent.reply` and `core.voice.handoff.{answer,follow,report}`
 *   (CAN-8468): remain in main while Remote Control (CAN-8398), chat state,
 *   provider auth (#13287) and hosted Claude turns (8a-H) stay in main.
 */

type VoiceHostResolver = () => Promise<CoreDictationHost>;
type VoiceConversationHostResolver = () => Promise<CoreVoiceConversationHost>;

async function loadDesktopVoiceConversationHost(): Promise<CoreVoiceConversationHost> {
  const { createDesktopVoiceAgentHost } =
    await import('../voice/voice-agent-host');
  return createDesktopVoiceAgentHost();
}

/** Resolves once, and again after a failed load. */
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

export function createCoreVoiceAdapter(
  resolveHost?: VoiceHostResolver,
  resolveConversationHost: VoiceConversationHostResolver = loadDesktopVoiceConversationHost,
): Pick<CoreVoiceHandlers, 'queries' | 'instructions'> & {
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
  const conversation = lazily(async () =>
    createCoreVoiceConversationHandlers(await resolveConversationHost()),
  );
  return {
    queries: {
      'core.voice.speech.availability.get': async (params, context) => {
        if (resolveInjected) {
          return (await resolveInjected()).queries[
            'core.voice.speech.availability.get'
          ](params, context);
        }
        // The daemon answers; an abandoned call stops waiting for it.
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
        return daemonSpeechModelsRoute().voiceInstall(context.caller);
      },
      'core.voice.model.install.cancel': async (params, context) => {
        if (resolveInjected) {
          return (await resolveInjected()).instructions[
            'core.voice.model.install.cancel'
          ](params, context);
        }
        // An abandoned call stops waiting; the daemon still finishes the write.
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
      'core.voice.agent.reply': async (params, context) =>
        (await conversation()).instructions['core.voice.agent.reply'](
          params,
          context,
        ),
      'core.voice.handoff.answer': async (params, context) =>
        (await conversation()).instructions['core.voice.handoff.answer'](
          params,
          context,
        ),
      'core.voice.handoff.follow': async (params, context) =>
        (await conversation()).instructions['core.voice.handoff.follow'](
          params,
          context,
        ),
      'core.voice.handoff.report': async (params, context) =>
        (await conversation()).instructions['core.voice.handoff.report'](
          params,
          context,
        ),
    },
  };
}
