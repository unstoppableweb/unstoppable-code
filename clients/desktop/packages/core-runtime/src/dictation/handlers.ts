import type {
  CanopyInstructionHandlerMap,
  CanopyQueryHandlerMap,
  DictationModel,
} from '@canopy/protocol/canopy-core';

import { CanopyOperationError } from '../runtime/errors';
import type { CanopyHandlerContext } from '../runtime/types';
import { isVoiceModelId } from '../voice/manifest';
import { DEFAULT_SPEECH_MODEL } from './manifest';
import type { CoreDictationHost, SpeechModelManifestEntry } from './ports';
import { createSpeechModelSlot } from './slot';

type DictationQueryHandlers = Pick<
  CanopyQueryHandlerMap<CanopyHandlerContext>,
  'core.dictation.model.status.get'
>;
type DictationInstructionHandlers = Pick<
  CanopyInstructionHandlerMap<CanopyHandlerContext>,
  | 'core.dictation.model.install'
  | 'core.dictation.model.install.cancel'
  | 'core.dictation.model.remove'
>;

export interface CoreDictationHandlers {
  queries: DictationQueryHandlers;
  instructions: DictationInstructionHandlers;
  /** Settles when no install is running. For shutdown and tests. */
  idle(): Promise<void>;
}

export interface CoreDictationHandlerOptions {
  /** The model this version installs; defaults to the manifest's. */
  readonly model?: SpeechModelManifestEntry;
}

function publicModel(entry: SpeechModelManifestEntry): DictationModel {
  return {
    id: entry.id,
    displayName: entry.displayName,
    architecture: entry.architecture,
    language: entry.language,
    sizeBytes: entry.sizeBytes,
    license: entry.license,
  };
}

function unsupported(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    code: 'core.dictation.unsupported',
    message: 'This computer has no speech model to manage.',
    retry: { kind: 'never' },
  });
}

/**
 * `core.dictation.*` for one host (CAN-7231): the recognition model Linux
 * dictation and voice features share. Core owns which model this version
 * uses, when to download it, and which copies to remove: an older model is
 * removed only after its replacement verified. The host owns the files.
 * The store also holds the synthesis model `core.voice.*` manages, which
 * this never touches.
 */
export function createCoreDictationHandlers(
  host: CoreDictationHost,
  options: CoreDictationHandlerOptions = {},
): CoreDictationHandlers {
  const slot = createSpeechModelSlot({
    host,
    model: options.model ?? DEFAULT_SPEECH_MODEL,
    // Everything in the store but the voices, so a removal still clears a
    // leftover directory of any other name.
    owns: (id) => !isVoiceModelId(id),
    publicModel,
    unsupported,
    sourceUnavailableCode: 'core.dictation.sourceUnavailable',
    sourceUnavailableMessage:
      'This build has no download location for the speech model.',
  });

  return {
    queries: {
      'core.dictation.model.status.get': async () => slot.status(),
    },
    instructions: {
      'core.dictation.model.install': (params, context) =>
        slot.install(params.trigger, context),
      'core.dictation.model.install.cancel': (_params, context) =>
        slot.cancel(context),
      'core.dictation.model.remove': (_params, context) => slot.remove(context),
    },
    idle: () => slot.idle(),
  };
}
