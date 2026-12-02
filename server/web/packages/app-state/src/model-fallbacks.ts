import type {
  ModelFallbackKey,
  ModelFallbackRow,
  ModelFallbackStatus,
  ModelPreferenceFallback,
} from '@canopy/protocol/preferences';

/**
 * One replaced saved model choice as a warning shows it (CAN-8111), merged
 * over every preference key that choice sets.
 */
export interface ModelFallbackNoticeFacts {
  readonly storedModel: string;
  /** Null when the keys use different models, or a slot is left empty. */
  readonly inUseModel: string | null;
  /** `checking` while any of its keys is still being checked. */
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

/**
 * The replaced choice a task row of Settings, Models shows. The default
 * model row uses {@link defaultModelFallback}, and its credits row
 * {@link creditsModelFallback}: their row also lists provider slots that
 * new chats do not start on.
 */
export function taskRowModelFallback(
  fallbacks: readonly ModelPreferenceFallback[] | null,
  row: Exclude<ModelFallbackRow, 'defaultModel'>,
): ModelFallbackNoticeFacts | null {
  return merged((fallbacks ?? []).filter((entry) => entry.row === row));
}

/**
 * The replaced default model new chats start on: the default-provider
 * switch, or else the saved default provider's own model. A switch also
 * empties that provider's slot, which new chats no longer start on.
 */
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

/** The replaced model of chats that run on credits. */
export function creditsModelFallback(
  fallbacks: readonly ModelPreferenceFallback[] | null,
): ModelFallbackNoticeFacts | null {
  return merged((fallbacks ?? []).filter((entry) => entry.key === CREDITS_KEY));
}

/**
 * The replaced default a new chat's composer warns about, while the chat
 * starts on the replacement: the default model, or for an Orchestrator chat
 * its own, which with Labs › Bots on is the Default Bot model. The caller
 * leaves out a chat whose model someone picked.
 */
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
