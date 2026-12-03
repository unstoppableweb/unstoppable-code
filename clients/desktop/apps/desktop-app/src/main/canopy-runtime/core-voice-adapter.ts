import type { CoreDictationHost } from '@canopy/core-runtime/dictation';
import {
  createCoreVoiceConversationHandlers,
  createCoreVoiceHandlers,
  type CoreVoiceConversationHandlers,
  type CoreVoiceConversationHost,
  type CoreVoiceHandlers,
} from '@canopy/core-runtime/voice';

/*
 * Registers `core.voice.*` on the desktop dispatcher. The voices' store
 * Electron main hosts (CAN-8467) is the same directory as
 * `core.dictation.*`'s recognition model. Voice mode's conversation
 * (CAN-8468) runs over this computer's chats, helper routing and chat send
 * path. Each host loads on its first call, never when the runtime is built,
 * and one handler set serves every caller, so one download runs at a time
 * and one voice session's handoffs stay in one place.
 */

type VoiceHostResolver = () => Promise<CoreDictationHost>;
type VoiceConversationHostResolver = () => Promise<CoreVoiceConversationHost>;

async function loadDesktopVoiceHost(): Promise<CoreDictationHost> {
  const [{ createDesktopDictationHost }, { desktopVoiceModelHostOptions }] =
    await Promise.all([
      import('../voice/speech-model-host'),
      import('../voice/speech-model-source'),
    ]);
  return createDesktopDictationHost(desktopVoiceModelHostOptions());
}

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
  resolveHost: VoiceHostResolver = loadDesktopVoiceHost,
  resolveConversationHost: VoiceConversationHostResolver = loadDesktopVoiceConversationHost,
): Pick<CoreVoiceHandlers, 'queries' | 'instructions'> & {
  instructions: CoreVoiceHandlers['instructions'] &
    CoreVoiceConversationHandlers['instructions'];
} {
  const resolve = lazily(async () =>
    createCoreVoiceHandlers(await resolveHost()),
  );
  const conversation = lazily(async () =>
    createCoreVoiceConversationHandlers(await resolveConversationHost()),
  );
  return {
    queries: {
      'core.voice.model.status.get': async (params, context) =>
        (await resolve()).queries['core.voice.model.status.get'](
          params,
          context,
        ),
    },
    instructions: {
      'core.voice.model.install': async (params, context) =>
        (await resolve()).instructions['core.voice.model.install'](
          params,
          context,
        ),
      'core.voice.model.install.cancel': async (params, context) =>
        (await resolve()).instructions['core.voice.model.install.cancel'](
          params,
          context,
        ),
      'core.voice.model.remove': async (params, context) =>
        (await resolve()).instructions['core.voice.model.remove'](
          params,
          context,
        ),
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
