import { terminalPresetImageArtifactId } from '@canopy/core-runtime/node/terminal/preset-images';
import {
  TerminalPresetIconMissingError,
  TerminalSettingsOutcomeUnknownError,
  TerminalSettingsUnavailableError,
  createCoreTerminalSettingsHandlers,
  type TerminalSettingsStore,
  type TerminalSettingsValue,
  type TerminalSettingsReplaceOutcome,
} from '@canopy/core-runtime/node/terminal';
import {
  DESKTOP_PREFERENCES_CODEC,
  DEFAULT_PREFERENCES,
} from '@canopy/core-runtime/node/preferences/domain';
import type { DomainPreferencesData } from '@canopy/core-runtime/node/preferences/domain-preferences';
import {
  CanopyOperationError,
  defineRuntimeModule,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  isStorageOutcomeUnknownError,
  StorageWriteRefusedError,
} from '@canopy/core-runtime/storage';
import { configDocumentRevision } from '@canopy/core-runtime/node/preferences/commit-events';
import type {
  DaemonPreferences,
  DaemonStoredPreferences,
} from '@canopy/core-runtime/node/preferences/daemon-document';
import type {
  CoreTerminalPreset,
  CoreTerminalSettings,
  CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import { isTerminalPresetImageDataUrl } from '@canopy/protocol/preferences';
import type { TerminalPreset } from '@canopy/protocol/terminal';
import {
  CORE_TERMINAL_SETTINGS_GRANTS,
  CORE_TERMINAL_SETTINGS_QUERIES,
  CORE_TERMINAL_SETTINGS_INSTRUCTIONS,
} from '@canopy/protocol/canopy-core';
import type { WriteLatch } from './write-latch';

/**
 * Grant added to the proven peer connection (Electron main) when the daemon
 * serves terminal settings (CAN-9905). `core.config.read` is already in
 * `DAEMON_PREFERENCE_CALLER_GRANTS`; this adds the write grant for updates.
 */
export const DAEMON_TERMINAL_SETTINGS_CALLER_GRANTS: Readonly<
  CanopyCallerDescriptor['grants']
> = [CORE_TERMINAL_SETTINGS_GRANTS.write];

function typed(record: DaemonStoredPreferences): DomainPreferencesData {
  return {
    ...DEFAULT_PREFERENCES,
    ...DESKTOP_PREFERENCES_CODEC.normalize(record, 'persisted'),
  };
}

const recordOf = (value: object): Record<string, unknown> => ({ ...value });

function isUnavailablePreferenceError(error: unknown): boolean {
  if (error instanceof StorageWriteRefusedError) return true;
  if (error instanceof Error && error.name === 'StorageRowOwnerError')
    return true;
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'PREFERENCES_RECOVERY_REQUIRED'
  );
}

function project(preferences: ReturnType<typeof typed>): CoreTerminalSettings {
  const presetImages: Record<string, string> = {};
  const imageId = (url: string | undefined): string | null => {
    if (!url) return null;
    const id = terminalPresetImageArtifactId(url);
    presetImages[id] = url;
    return id;
  };
  return {
    revision: preferences.terminalSettingsRevision,
    disabledProfileIds: [...preferences.disabledTerminalShellProfileIds],
    presets: preferences.terminalPresets.map((preset) => ({
      presetId: preset.id,
      name: preset.name,
      profileId: preset.terminalProfileId,
      command: preset.command,
      enabled: preset.enabled,
      icon: !preset.icon
        ? null
        : preset.icon.kind === 'character'
          ? { ...preset.icon }
          : {
              kind: 'image',
              lightArtifactId: imageId(preset.icon.lightDataUrl),
              darkArtifactId: imageId(preset.icon.darkDataUrl),
            },
    })),
    presetImages,
  };
}

function toStored(
  preset: CoreTerminalPreset,
  images: ReadonlyMap<string, string>,
): TerminalPreset {
  const stored: TerminalPreset = {
    id: preset.presetId,
    name: preset.name,
    terminalProfileId: preset.profileId,
    command: preset.command,
    enabled: preset.enabled,
  };
  if (!preset.icon) return stored;
  if (preset.icon.kind === 'character')
    return { ...stored, icon: { ...preset.icon } };
  const resolveImage = (id: string): string => {
    const url = images.get(id);
    if (url !== undefined) return url;
    throw new TerminalPresetIconMissingError(preset.presetId);
  };
  const { lightArtifactId, darkArtifactId } = preset.icon;
  return {
    ...stored,
    icon: {
      kind: 'image',
      ...(lightArtifactId !== null
        ? { lightDataUrl: resolveImage(lightArtifactId) }
        : {}),
      ...(darkArtifactId !== null
        ? { darkDataUrl: resolveImage(darkArtifactId) }
        : {}),
    },
  };
}

/** Callback invoked after a committed terminal-settings update on the preferences repository. */
export type TerminalSettingsCommittedCallback = (change: {
  readonly previous: DaemonStoredPreferences;
  readonly next: DaemonStoredPreferences;
}) => void;

/** Implements `TerminalSettingsStore` over the daemon's preferences repository. */
export function createDaemonTerminalSettingsStore(
  preferences: DaemonPreferences,
  latch: Pick<WriteLatch, 'admit'>,
  onCommitted?: TerminalSettingsCommittedCallback,
): TerminalSettingsStore {
  const { repository } = preferences;

  return {
    async read(): Promise<CoreTerminalSettings> {
      try {
        const read = await repository.readAuthority();
        if (read.authority === 'unreadable')
          throw new TerminalSettingsUnavailableError();
        return project(typed(read.preferences));
      } catch (error) {
        if (isUnavailablePreferenceError(error)) {
          throw new TerminalSettingsUnavailableError();
        }
        throw error;
      }
    },

    async replace(
      expectedRevision: number,
      next: TerminalSettingsValue,
      signal?: AbortSignal,
      presetImages?: ReadonlyMap<string, string>,
    ): Promise<TerminalSettingsReplaceOutcome> {
      latch.admit('client');
      let conflict = false;
      let aborted = false;
      let previous: DaemonStoredPreferences | undefined;
      try {
        const change = await repository.update(
          (latest: DaemonStoredPreferences) => {
            conflict = false;
            aborted = false;
            previous = undefined;
            if (signal?.aborted) {
              aborted = true;
              return null;
            }
            const data = typed(latest);
            if (data.terminalSettingsRevision !== expectedRevision) {
              conflict = true;
              return null;
            }
            // Build image map from existing stored presets.
            const images = new Map<string, string>();
            for (const preset of data.terminalPresets) {
              if (preset.icon?.kind !== 'image') continue;
              for (const url of [
                preset.icon.lightDataUrl,
                preset.icon.darkDataUrl,
              ]) {
                if (url) images.set(terminalPresetImageArtifactId(url), url);
              }
            }
            // Validate and overlay caller-supplied images for new presets.
            if (presetImages) {
              for (const [id, url] of presetImages) {
                if (
                  !isTerminalPresetImageDataUrl(url) ||
                  terminalPresetImageArtifactId(url) !== id
                ) {
                  throw new CanopyOperationError({
                    kind: 'invalid_argument',
                    code: 'core.terminal.settingsInvalid',
                    message:
                      'Preset icons must be PNG, JPEG, GIF, WebP, or SVG images.',
                    retry: { kind: 'never' },
                  });
                }
                images.set(id, url);
              }
            }
            const newPresets = next.presets.map((preset) =>
              toStored(preset, images),
            );
            const patch = recordOf({
              disabledTerminalShellProfileIds: [...next.disabledProfileIds],
              terminalPresets: newPresets,
            });
            let merged: DaemonStoredPreferences;
            try {
              merged = preferences.codec.merge(latest, patch, {
                loadError: repository.peekLoadError(),
                migrationTimestamp: () => repository.migrationTimestamp(),
              });
            } catch (refused) {
              throw new CanopyOperationError({
                kind: 'invalid_argument',
                code: 'core.terminal.settingsInvalid',
                message:
                  (refused instanceof Error ? refused.message : '').slice(
                    0,
                    1024,
                  ) || 'These preferences could not be saved.',
                retry: { kind: 'never' },
              });
            }
            if (
              configDocumentRevision(merged) === configDocumentRevision(latest)
            )
              return null;
            previous = latest;
            return patch;
          },
          (committed) => {
            if (previous !== undefined)
              onCommitted?.({ previous, next: committed });
          },
        );
        if (aborted) signal?.throwIfAborted();
        return {
          outcome: conflict ? 'conflict' : 'replaced',
          settings: project(typed(change.next)),
        };
      } catch (error) {
        if (isUnavailablePreferenceError(error)) {
          throw new TerminalSettingsUnavailableError();
        }
        if (isStorageOutcomeUnknownError(error))
          throw new TerminalSettingsOutcomeUnknownError();
        throw error;
      }
    },
  };
}

/** `core.terminal.settings.get` and `.update` on the daemon (CAN-9905). */
export function createDaemonTerminalSettingsModule(
  preferences: DaemonPreferences,
  latch: Pick<WriteLatch, 'admit'>,
  onCommitted?: TerminalSettingsCommittedCallback,
): RuntimeModule {
  const store = createDaemonTerminalSettingsStore(
    preferences,
    latch,
    onCommitted,
  );
  const handlers = createCoreTerminalSettingsHandlers(store);
  return defineRuntimeModule({
    name: 'core.terminal.settings',
    plane: 'core',
    definitions: {
      queries: CORE_TERMINAL_SETTINGS_QUERIES,
      instructions: CORE_TERMINAL_SETTINGS_INSTRUCTIONS,
      streams: {},
    },
    handlers: {
      queries: handlers.queries,
      instructions: handlers.instructions,
      streams: {},
    },
  });
}
