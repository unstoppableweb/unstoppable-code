import { join } from 'node:path';
import type { CanopyHandlerContext, RuntimeModule } from '@canopy/core-runtime';
import {
  createCoreOllamaModule,
  type CoreOllamaModule,
  type OllamaPreferences,
  type OllamaServiceBrand,
} from '@canopy/core-runtime/node/ollama';
import { ollamaModelPreferenceUsages } from '@canopy/core-runtime/node/ollama/model-entries';
import type { PreferencesData } from '@canopy/protocol/preferences';

/*
 * CAN-9909 P1: the daemon is the one writer of the managed `ollama serve`
 * process, its port and `<data>/ollama-model-cache.json`, served as
 * `core.ollama.*`. It reads and saves the three Ollama preferences through
 * its own preferences document; while that document holds writes (an app
 * from before the flip is still running) a save is refused and nothing is
 * written. Electron main keeps the file dialog, the window broadcasts and the
 * build's Ollama gate, and sends app quit. The daemon refuses a model delete
 * saved settings use and announces `providerModelsChanged`, on which main
 * ends its own Ollama sessions (CAN-9905).
 */

export const OLLAMA_MODEL_CACHE_FILE_NAME = 'ollama-model-cache.json';

/** The document reads and saves the Ollama module uses. */
export interface DaemonOllamaPreferences {
  read(): Promise<PreferencesData>;
  update(
    updater: (latest: PreferencesData) => Promise<Partial<PreferencesData>>,
  ): Promise<PreferencesData>;
}

export interface DaemonOllamaOptions {
  readonly dataRoot: string;
  readonly platform: NodeJS.Platform;
  readonly brand: OllamaServiceBrand;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly preferences: DaemonOllamaPreferences;
  readonly log: {
    warn(message: string, details?: Record<string, unknown>): void;
  };
  /**
   * How long a server the daemon started may run with no Electron main
   * following `core.ollama.events` before the daemon stops it (owner loss).
   */
  readonly ownerGraceMs?: number;
}

export interface DaemonOllama {
  installedModelIds(): string[] | undefined;
  readonly module: RuntimeModule;
  /** Stops a managed server the daemon started; the daemon's stop runs it. */
  shutdown(): Promise<void>;
  /** See `CoreOllamaModule.prepareForClaudeDiscovery`: never starts a server. */
  prepareForClaudeDiscovery(
    context: CanopyHandlerContext,
  ): Promise<{ readonly port: number }>;
}

function ollamaPreferences(preferences: PreferencesData): OllamaPreferences {
  return {
    mode: preferences.ollamaConnectionMode,
    port: preferences.ollamaServerPort,
    executablePath: preferences.ollamaExecutablePath,
  };
}

export function createDaemonOllama(options: DaemonOllamaOptions): DaemonOllama {
  const ollama: CoreOllamaModule = createCoreOllamaModule({
    platform: options.platform,
    brand: options.brand,
    environment: options.environment,
    readPreferences: async () =>
      ollamaPreferences(await options.preferences.read()),
    preferenceUsages: async (model) =>
      ollamaModelPreferenceUsages(await options.preferences.read(), model),
    writeConfiguration: async (update) => {
      try {
        await options.preferences.update(() =>
          Promise.resolve({
            ...(update.mode !== undefined
              ? { ollamaConnectionMode: update.mode }
              : {}),
            ...(update.port !== undefined
              ? { ollamaServerPort: update.port }
              : {}),
            ...(update.executablePath !== undefined
              ? { ollamaExecutablePath: update.executablePath }
              : {}),
          }),
        );
      } catch (error) {
        // A held or failed save is the service's failure, with its copy.
        throw new Error(
          error instanceof Error && error.message.length > 0
            ? error.message
            : "Ollama settings couldn't be saved.",
        );
      }
    },
    modelCacheFilePath: () =>
      join(options.dataRoot, OLLAMA_MODEL_CACHE_FILE_NAME),
    logWarn: (message, details) => options.log.warn(message, details),
    ...(options.ownerGraceMs !== undefined
      ? { ownerGraceMs: options.ownerGraceMs }
      : {}),
  });
  return {
    module: ollama.module,
    installedModelIds: () => ollama.installedModelIds(),
    shutdown: () => ollama.shutdown(),
    prepareForClaudeDiscovery: (context) =>
      ollama.prepareForClaudeDiscovery(context),
  };
}
