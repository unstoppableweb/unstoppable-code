import {
  createCoreDictationHandlers,
  type CoreDictationHandlerOptions,
  type CoreDictationHandlers,
  type CoreDictationHost,
} from '@canopy/core-runtime/dictation';

/*
 * Registers `core.dictation.*` over the speech model store Electron main
 * hosts (CAN-7231). The store loads on the first call, never when the runtime
 * is built, and one handler set serves every caller so one download runs at
 * a time.
 */

type DictationHostResolver = () => Promise<CoreDictationHost>;

async function loadDesktopDictationHost(): Promise<CoreDictationHost> {
  const [{ createDesktopDictationHost }, { desktopSpeechModelHostOptions }] =
    await Promise.all([
      import('../voice/speech-model-host'),
      import('../voice/speech-model-source'),
    ]);
  return createDesktopDictationHost(desktopSpeechModelHostOptions());
}

/** The model this desktop installs (see `desktopSpeechModel`). */
async function loadDesktopDictationOptions(): Promise<CoreDictationHandlerOptions> {
  const { desktopSpeechModel } = await import('../voice/speech-model-source');
  return { model: desktopSpeechModel() };
}

export function createCoreDictationAdapter(
  resolveHost: DictationHostResolver = loadDesktopDictationHost,
  resolveOptions: () => Promise<CoreDictationHandlerOptions> = resolveHost ===
  loadDesktopDictationHost
    ? loadDesktopDictationOptions
    : (): Promise<CoreDictationHandlerOptions> => Promise.resolve({}),
): Pick<CoreDictationHandlers, 'queries' | 'instructions'> {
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
