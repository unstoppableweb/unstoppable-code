import type {
  CanopyInstructionHandlerMap,
  CanopyQueryHandlerMap,
  VoiceModel,
} from '@canopy/protocol/canopy-core';

import { CanopyOperationError } from '../runtime/errors';
import type { CanopyHandlerContext } from '../runtime/types';
import type { CoreDictationHost } from '../dictation/ports';
import { createSpeechModelSlot } from '../dictation/slot';
import {
  DEFAULT_VOICE_MODEL,
  isVoiceModelId,
  type VoiceModelManifestEntry,
} from './manifest';

type VoiceQueryHandlers = Pick<
  CanopyQueryHandlerMap<CanopyHandlerContext>,
  'core.voice.model.status.get' | 'core.voice.speech.availability.get'
>;
type VoiceInstructionHandlers = Pick<
  CanopyInstructionHandlerMap<CanopyHandlerContext>,
  | 'core.voice.model.install'
  | 'core.voice.model.install.cancel'
  | 'core.voice.model.remove'
>;

export interface CoreVoiceHandlers {
  queries: VoiceQueryHandlers;
  instructions: VoiceInstructionHandlers;
  idle(): Promise<void>;
}

export interface CoreVoiceHandlerOptions {
  readonly model?: VoiceModelManifestEntry;
  readonly cloudSpeechAvailable?: () => Promise<boolean>;
}

function publicModel(entry: VoiceModelManifestEntry): VoiceModel {
  return {
    id: entry.id,
    displayName: entry.displayName,
    language: entry.language,
    sizeBytes: entry.sizeBytes,
    license: entry.license,
    voices: entry.voices.map(({ id, label }) => ({ id, label })),
  };
}

function unsupported(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    code: 'core.voice.unsupported',
    message: 'Voice features are off on this computer.',
    retry: { kind: 'never' },
  });
}

export function createCoreVoiceHandlers(
  host: CoreDictationHost,
  options: CoreVoiceHandlerOptions = {},
): CoreVoiceHandlers {
  const slot = createSpeechModelSlot({
    host,
    model: options.model ?? DEFAULT_VOICE_MODEL,
    owns: isVoiceModelId,
    publicModel,
    unsupported,
    sourceUnavailableCode: 'core.voice.sourceUnavailable',
    sourceUnavailableMessage:
      'This build has no download location for the voices.',
  });

  return {
    queries: {
      'core.voice.speech.availability.get': async () => {
        if (!options.cloudSpeechAvailable) throw unsupported();
        return { available: await options.cloudSpeechAvailable() };
      },
      'core.voice.model.status.get': async () => slot.status(),
    },
    instructions: {
      'core.voice.model.install': (params, context) =>
        slot.install('user', context, params.proxies),
      'core.voice.model.install.cancel': (_params, context) =>
        slot.cancel(context),
      'core.voice.model.remove': (_params, context) => slot.remove(context),
    },
    idle: () => slot.idle(),
  };
}
