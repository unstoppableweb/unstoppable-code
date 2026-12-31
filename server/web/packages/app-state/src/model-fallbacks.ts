import type {
  ModelFallbackKey,
  ModelFallbackRow,
  ModelFallbackStatus,
  ModelPreferenceFallback,
} from '@canopy/protocol/preferences';

export interface ModelFallbackNoticeFacts {
  readonly storedModel: string;
  readonly inUseModel: string | null;
  readonly status: ModelFallbackStatus;
}

function merged(
  entries: readonly ModelPreferenceFallback[],
): ModelFallbackNoticeFacts | null {
  const [first] = entries;
  if (first === undefined) return null;
  const same = entries.filter(
    (entry) => entry.storedModel === first.storedModel,
  );
  return {
    storedModel: first.storedModel,
    inUseModel: same.every((entry) => entry.inUseModel === first.inUseModel)
      ? first.inUseModel
      : null,
    status: same.some((entry) => entry.status === 'checking')
      ? 'checking'
      : 'unavailable',
  };
}

const DEFAULT_PROVIDER_KEY: ModelFallbackKey = 'defaultWorktreeProvider';
const CREDITS_KEY: ModelFallbackKey =
  'defaultWorktreeModelByProvider.aiCredits';

export function taskRowModelFallback(
  fallbacks: readonly ModelPreferenceFallback[] | null,
  row: Exclude<ModelFallbackRow, 'defaultModel'>,
): ModelFallbackNoticeFacts | null {
  return merged((fallbacks ?? []).filter((entry) => entry.row === row));
}

export function defaultModelFallback(
  fallbacks: readonly ModelPreferenceFallback[] | null,
  storedProvider: string,
): ModelFallbackNoticeFacts | null {
  const slot = `defaultWorktreeModelByProvider.${storedProvider}`;
  const entries = fallbacks ?? [];
  const switched = entries.filter(
    (entry) => entry.key === DEFAULT_PROVIDER_KEY,
  );
  return merged(
    switched.length > 0
      ? switched
      : entries.filter((entry) => entry.key === slot),
  );
}

export function creditsModelFallback(
  fallbacks: readonly ModelPreferenceFallback[] | null,
): ModelFallbackNoticeFacts | null {
  return merged((fallbacks ?? []).filter((entry) => entry.key === CREDITS_KEY));
}

export function newChatModelFallback(
  fallbacks: readonly ModelPreferenceFallback[] | null,
  startingModel: string | undefined,
  row: 'defaultModel' | 'orchestrator' | 'defaultBot' = 'defaultModel',
): ModelFallbackNoticeFacts | null {
  if (startingModel === undefined) return null;
  const defaults = (fallbacks ?? []).filter((entry) => entry.row === row);
  const match =
    defaults.find(
      (entry) =>
        entry.key === DEFAULT_PROVIDER_KEY &&
        entry.inUseModel === startingModel,
    ) ?? defaults.find((entry) => entry.inUseModel === startingModel);
  return match === undefined
    ? null
    : {
        storedModel: match.storedModel,
        inUseModel: match.inUseModel,
        status: match.status,
      };
}
