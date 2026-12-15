import {
  createCoreDictationHandlers,
  type CoreDictationHandlerOptions,
  type CoreDictationHandlers,
  type CoreDictationHost,
} from '@canopy/core-runtime/dictation';
import { daemonSpeechModelsRoute } from '../voice/daemon-speech-models-route';

/*
 * Registers `core.dictation.*` on the desktop dispatcher (CAN-7231, CAN-9909).
 * In production (no injected host), all 4 operations forward fail-closed to
 * core-daemon, which is the single writer of `<dataDir>/dictation/models`.
 * Tests may still supply an injected `CoreDictationHost`.
 */

type DictationHostResolver = () => Promise<CoreDictationHost>;

export function createCoreDictationAdapter(
  resolveHost?: DictationHostResolver,
  resolveOptions: () => Promise<CoreDictationHandlerOptions> = (): Promise<CoreDictationHandlerOptions> =>
    Promise.resolve({}),
): Pick<CoreDictationHandlers, 'queries' | 'instructions'> {
  if (!resolveHost) {
    return {
      queries: {
        'core.dictation.model.status.get': () =>
          daemonSpeechModelsRoute().dictationStatus(),
      },
      instructions: {
        'core.dictation.model.install': (params, context) =>
          daemonSpeechModelsRoute().dictationInstall(
            params.trigger,
            context.caller,
          ),
        'core.dictation.model.install.cancel': (_params, context) =>
          daemonSpeechModelsRoute().dictationCancel(context.caller),
        'core.dictation.model.remove': (_params, context) =>
          daemonSpeechModelsRoute().dictationRemove(context.caller),
      },
    };
  }

  let handlers: Promise<CoreDictationHandlers> | null = null;
  const resolve = (): Promise<CoreDictationHandlers> => {
    handlers ??= Promise.all([resolveHost(), resolveOptions()]).then(
      ([host, options]) => createCoreDictationHandlers(host, options),
      (error: unknown) => {
        // Let the next call try loading the store again.
        handlers = null;
        throw error;
      },
    );
    return handlers;
  };
  return {
    queries: {
      'core.dictation.model.status.get': async (params, context) =>
        (await resolve()).queries['core.dictation.model.status.get'](
          params,
          context,
        ),
    },
    instructions: {
      'core.dictation.model.install': async (params, context) =>
        (await resolve()).instructions['core.dictation.model.install'](
          params,
          context,
        ),
      'core.dictation.model.install.cancel': async (params, context) =>
        (await resolve()).instructions['core.dictation.model.install.cancel'](
          params,
          context,
        ),
      'core.dictation.model.remove': async (params, context) =>
        (await resolve()).instructions['core.dictation.model.remove'](
          params,
          context,
        ),
    },
  };
}
