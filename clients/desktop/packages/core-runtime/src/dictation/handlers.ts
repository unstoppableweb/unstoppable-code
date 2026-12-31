import type {
  CanopyInstructionHandlerMap,
  CanopyQueryHandlerMap,
  DictationModel,
} from '@canopy/protocol/canopy-core';

import { CanopyOperationError } from '../runtime/errors';
import type { CanopyHandlerContext } from '../runtime/types';
import { isVoiceModelId } from '../voice/manifest';
import { DEFAULT_SPEECH_MODEL, RETIRED_SPEECH_MODEL_IDS } from './manifest';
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
  | 'core.dictation.model.retired.remove'
>;

export interface CoreDictationHandlers {
  queries: DictationQueryHandlers;
  instructions: DictationInstructionHandlers;
  idle(): Promise<void>;
}

export interface CoreDictationHandlerOptions {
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

export function createCoreDictationHandlers(
  host: CoreDictationHost,
  options: CoreDictationHandlerOptions = {},
): CoreDictationHandlers {
  const slot = createSpeechModelSlot({
    host,
    model: options.model ?? DEFAULT_SPEECH_MODEL,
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
        slot.install(params.trigger, context, params.proxies),
      'core.dictation.model.install.cancel': (_params, context) =>
        slot.cancel(context),
      'core.dictation.model.remove': (_params, context) => slot.remove(context),
      'core.dictation.model.retired.remove': (_params, context) =>
        slot.removeRetired(RETIRED_SPEECH_MODEL_IDS, context),
    },
    idle: () => slot.idle(),
  };
}
