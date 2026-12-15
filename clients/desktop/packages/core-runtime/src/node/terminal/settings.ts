import {
  CORE_TERMINAL_SETTINGS_RESOURCE,
  type CanopyInstructionHandlerMap,
  type CanopyQueryHandlerMap,
  type CoreTerminalPreset,
  type CoreTerminalProfileId,
  type CoreTerminalSettings,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../runtime/errors';
import type { CanopyHandlerContext } from '../../runtime/types';
import { KeyedOutcomes } from './keyed-outcomes';

/** The two lists an update replaces. */
export interface TerminalSettingsValue {
  readonly disabledProfileIds: readonly CoreTerminalProfileId[];
  readonly presets: readonly CoreTerminalPreset[];
}

export type TerminalSettingsReplaceOutcome =
  | { readonly outcome: 'replaced'; readonly settings: CoreTerminalSettings }
  | { readonly outcome: 'conflict'; readonly settings: CoreTerminalSettings };

/** Where a host keeps its one terminal settings record. */
export interface TerminalSettingsStore {
  /** The committed settings. Throws `TerminalSettingsUnavailableError` when unreadable. */
  read(): Promise<CoreTerminalSettings>;
  /**
   * Replaces both lists when the committed revision equals
   * `expectedRevision`, atomically with every other writer of the record.
   * Throws `TerminalPresetIconMissingError` for an artifact it cannot
   * resolve, `TerminalSettingsUnavailableError` when the record cannot be
   * written, `TerminalSettingsOutcomeUnknownError` when the write's outcome
   * is unknown. Nothing is written when it throws before the save.
   *
   * `presetImages` maps artifact ids to data URLs for new images the caller
   * introduces; a store that stages images in-process (AsyncLocalStorage) may
   * ignore it.
   */
  replace(
    expectedRevision: number,
    next: TerminalSettingsValue,
    signal?: AbortSignal,
    presetImages?: ReadonlyMap<string, string>,
  ): Promise<TerminalSettingsReplaceOutcome>;
}

export class TerminalSettingsUnavailableError extends Error {
  public readonly code = 'TERMINAL_SETTINGS_UNAVAILABLE';
  public constructor(
    message = 'Terminal settings cannot be read or written right now.',
  ) {
    super(message);
    this.name = 'TerminalSettingsUnavailableError';
  }
}

export class TerminalSettingsOutcomeUnknownError extends Error {
  public readonly code = 'TERMINAL_SETTINGS_OUTCOME_UNKNOWN';
  public constructor() {
    super('The terminal settings write may not have completed.');
    this.name = 'TerminalSettingsOutcomeUnknownError';
  }
}

export class TerminalPresetIconMissingError extends Error {
  public readonly code = 'TERMINAL_PRESET_ICON_MISSING';
  public constructor(public readonly presetId: string) {
    super('A preset icon refers to an image this host does not have.');
    this.name = 'TerminalPresetIconMissingError';
  }
}

export interface CoreTerminalSettingsHandlers {
  queries: Pick<
    CanopyQueryHandlerMap<CanopyHandlerContext>,
    'core.terminal.settings.get'
  >;
  instructions: Pick<
    CanopyInstructionHandlerMap<CanopyHandlerContext>,
    'core.terminal.settings.update'
  >;
}

function assertGlobalScope(scope: object | undefined): void {
  if (scope && Object.keys(scope).length > 0) {
    throw new CanopyOperationError({
      kind: 'capability_unavailable',
      message: 'This host keeps one terminal settings record.',
      retry: { kind: 'never' },
    });
  }
}

interface CachedTerminalSettingsOutcome {
  readonly settings: Omit<CoreTerminalSettings, 'presetImages'>;
  readonly hasPresetImages: boolean;
}

export function createCoreTerminalSettingsHandlers(
  store: TerminalSettingsStore,
): CoreTerminalSettingsHandlers {
  const outcomes = new KeyedOutcomes<CachedTerminalSettingsOutcome>(
    () =>
      new CanopyOperationError({
        kind: 'conflict',
        message: 'This idempotency key was used with other parameters.',
        retry: { kind: 'never' },
      }),
  );
  const inFlightImages = new Map<
    string,
    {
      count: number;
      images: CoreTerminalSettings['presetImages'];
    }
  >();
  return {
    queries: {
      'core.terminal.settings.get': async (params) => {
        assertGlobalScope(params.scope);
        try {
          return await store.read();
        } catch (error) {
          if (error instanceof TerminalSettingsUnavailableError) {
            throw new CanopyOperationError({
              kind: 'unavailable',
              code: 'core.terminal.settingsUnavailable',
              message: 'Terminal settings cannot be read right now.',
              retry: { kind: 'never' },
            });
          }
          throw error;
        }
      },
    },
    instructions: {
      'core.terminal.settings.update': async (params, context) => {
        assertGlobalScope(params.scope);
        const {
          scope,
          expectedRevision,
          disabledProfileIds,
          presets,
          presetImages,
        } = params;
        const presetImagesMap = presetImages
          ? new Map(Object.entries(presetImages))
          : undefined;
        const key = context.metadata.idempotencyKey;
        const inFlightKey = key
          ? `${context.caller.principalId}\0${context.caller.clientInstanceId}\0${key}`
          : undefined;
        const inFlight = inFlightKey
          ? (inFlightImages.get(inFlightKey) ?? { count: 0, images: undefined })
          : undefined;
        if (inFlightKey && inFlight) {
          inFlight.count += 1;
          inFlightImages.set(inFlightKey, inFlight);
        }
        let cached: CachedTerminalSettingsOutcome;
        let liveImages: CoreTerminalSettings['presetImages'];
        try {
          cached = await outcomes.run(
            context,
            {
              scope,
              expectedRevision,
              disabledProfileIds,
              presets,
              ...(presetImages !== undefined && { presetImages }),
            },
            async () => {
              const ids = new Set<string>();
              for (const preset of presets) {
                if (ids.has(preset.presetId)) {
                  throw new CanopyOperationError({
                    kind: 'invalid_argument',
                    code: 'core.terminal.presetDuplicate',
                    message: 'Each preset needs its own id.',
                    retry: { kind: 'never' },
                  });
                }
                ids.add(preset.presetId);
              }
              const trimmed = presets.map((preset) => {
                const name = preset.name.trim();
                const command = preset.command.trim();
                if (!name || !command) {
                  throw new CanopyOperationError({
                    kind: 'invalid_argument',
                    code: 'core.terminal.settingsInvalid',
                    message: !name
                      ? 'A preset needs a name.'
                      : 'A preset needs a command.',
                    retry: { kind: 'never' },
                  });
                }
                if (
                  preset.icon?.kind === 'image' &&
                  preset.icon.lightArtifactId === null &&
                  preset.icon.darkArtifactId === null
                ) {
                  throw new CanopyOperationError({
                    kind: 'invalid_argument',
                    code: 'core.terminal.presetIconMissing',
                    message: 'An image icon needs a light or dark image.',
                    retry: { kind: 'never' },
                  });
                }
                return { ...preset, name, command };
              });
              try {
                const outcome = await store.replace(
                  expectedRevision,
                  { disabledProfileIds, presets: trimmed },
                  context.signal,
                  presetImagesMap,
                );
                if (outcome.outcome === 'conflict') {
                  throw new CanopyOperationError({
                    kind: 'conflict',
                    code: 'core.terminal.settingsConflict',
                    message: 'Terminal settings changed since they were read.',
                    retry: {
                      kind: 'after_refresh',
                      resource: CORE_TERMINAL_SETTINGS_RESOURCE,
                    },
                  });
                }
                // Keep image payloads out of KeyedOutcomes so repeated saves do
                // not retain up to 256 snapshots in memory (CAN-9905).
                const { presetImages: resultImages, ...rest } =
                  outcome.settings;
                if (inFlight) inFlight.images = resultImages;
                else liveImages = resultImages;
                return {
                  settings: rest,
                  hasPresetImages: resultImages !== undefined,
                };
              } catch (error) {
                if (context.signal.aborted && error === context.signal.reason) {
                  throw new CanopyOperationError({
                    kind: 'unavailable',
                    message: 'The terminal settings update was interrupted.',
                    retry: { kind: 'same_idempotency_key' },
                  });
                }
                if (error instanceof TerminalPresetIconMissingError) {
                  throw new CanopyOperationError({
                    kind: 'invalid_argument',
                    code: 'core.terminal.presetIconMissing',
                    message:
                      'A preset icon refers to an image this host does not have.',
                    retry: { kind: 'never' },
                  });
                }
                if (error instanceof TerminalSettingsUnavailableError) {
                  throw new CanopyOperationError({
                    kind: 'unavailable',
                    message: 'Terminal settings cannot be saved right now.',
                    retry: { kind: 'never' },
                  });
                }
                if (error instanceof TerminalSettingsOutcomeUnknownError) {
                  throw new CanopyOperationError({
                    kind: 'unavailable',
                    message:
                      'The terminal settings save may not have completed.',
                    retry: { kind: 'same_idempotency_key' },
                  });
                }
                throw error;
              }
            },
          );
          if (inFlight && inFlight.images !== undefined) {
            liveImages = inFlight.images;
          }
        } finally {
          if (inFlightKey && inFlight) {
            inFlight.count -= 1;
            if (inFlight.count <= 0) inFlightImages.delete(inFlightKey);
          }
        }
        if (liveImages !== undefined) {
          return { ...cached.settings, presetImages: liveImages };
        }
        if (!cached.hasPresetImages) return cached.settings;
        const neededIds = new Set<string>();
        for (const preset of cached.settings.presets) {
          if (preset.icon?.kind !== 'image') continue;
          if (preset.icon.lightArtifactId !== null)
            neededIds.add(preset.icon.lightArtifactId);
          if (preset.icon.darkArtifactId !== null)
            neededIds.add(preset.icon.darkArtifactId);
        }
        if (neededIds.size === 0) {
          return { ...cached.settings, presetImages: {} };
        }
        try {
          const current = await store.read();
          if (current.presetImages) {
            const resolved: Record<string, string> = {};
            for (const id of neededIds) {
              const url = current.presetImages[id];
              if (url === undefined) return cached.settings;
              resolved[id] = url;
            }
            return { ...cached.settings, presetImages: resolved };
          }
        } catch {
          // Replay still returns the committed metadata; callers fall back to a read.
        }
        return cached.settings;
      },
    },
  };
}
