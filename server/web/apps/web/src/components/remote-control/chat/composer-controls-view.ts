import { resolveModelSelectionMetadata } from '@canopy/protocol/models';
import type {
  RemoteControlChatProviderAvailability,
  RemoteControlChatTabPluginSelections,
  SendWhileRunning,
} from '@canopy/protocol/remote-control/shell';
import {
  getModelCatalogProviderLabel,
  resolveModelCatalogThinkingLevels,
  type AgentExecutionHarness,
  type ModelCatalog,
  type ModelCatalogOption,
  type ModelCatalogProvider,
} from '@canopy/protocol/models';
import {
  clampModelThinkingLevel,
  type ThinkingLevel,
} from '@canopy/protocol/thinking';
import {
  offersThinkingLevelChoice,
  thinkingLevelLabel,
  defaultChatPlaceholder,
  runningTurnPlaceholder,
  type ChatThinkingProviderHint,
} from '@canopy/ui-shared/lib';

export interface ComposerModelViewInput {
  readonly isGuest: boolean;
  readonly availableModels: ModelCatalog | undefined;
  readonly model: string | undefined;
  readonly modelLabel: string | undefined;
  readonly providerType: ChatThinkingProviderHint | undefined;
  readonly thinkingProviderHint: ChatThinkingProviderHint | undefined;
  readonly capturedHarness: AgentExecutionHarness | undefined;
  readonly thinkingLevel: ThinkingLevel;
  readonly thinkingDefaultSelected: boolean;
  readonly canSelectModel: boolean;
  readonly hasModelNotice?: boolean;
  readonly commandsDisabled: boolean;
  readonly autoSelected: boolean;
  readonly pluginSelections: RemoteControlChatTabPluginSelections | undefined;
}

export interface ComposerControlsData {
  readonly availableModels: ModelCatalog | undefined;
  readonly providerAvailability:
    | RemoteControlChatProviderAvailability
    | undefined;
  readonly model: string | undefined;
  readonly modelLabel: string | undefined;
  readonly providerType: ChatThinkingProviderHint | undefined;
  readonly thinkingProviderHint: ChatThinkingProviderHint | undefined;
  readonly thinkingLevel: ThinkingLevel;
  readonly pluginSelections: RemoteControlChatTabPluginSelections | undefined;
  readonly planMode: boolean;
  readonly fastMode: boolean | undefined;
  readonly fastModeSupported: boolean | undefined;
}

export interface ComposerModelView {
  readonly model: {
    readonly live: boolean;
    readonly label: string;
    readonly provider: ComposerChipProvider;
  };
  readonly effort: {
    readonly visible: boolean;
    readonly levels: readonly ThinkingLevel[];
    readonly level: ThinkingLevel;
    readonly label: string;
  };
  readonly plugins: RemoteControlChatTabPluginSelections;
  readonly guestModel: ModelCatalogOption | undefined;
}

export interface ComposerPlaceholderInput {
  readonly queuedWhileReconnecting: boolean;
  readonly planMode: boolean;
  readonly runningTurn: SendWhileRunning | undefined;
  readonly placeholderOverride: string | undefined;
  readonly commandsAvailable: boolean;
  readonly fileMentionsAvailable: boolean;
  readonly phone: boolean;
}

export type ComposerControlsViewInput = ComposerModelViewInput &
  ComposerPlaceholderInput;

export interface ComposerControlsView extends ComposerModelView {
  readonly placeholder: string;
}

const EMPTY_SELECTIONS: RemoteControlChatTabPluginSelections = {
  collectionIds: [],
  skillRefs: [],
  pluginRefs: [],
};
Object.freeze(EMPTY_SELECTIONS.collectionIds);
Object.freeze(EMPTY_SELECTIONS.skillRefs);
Object.freeze(EMPTY_SELECTIONS.pluginRefs);
Object.freeze(EMPTY_SELECTIONS);

type ComposerChipProvider = 'claude' | 'codex' | 'ollama';

function chipProviderOf(
  provider: string | undefined,
): ComposerChipProvider | undefined {
  return provider === 'claude' || provider === 'codex' || provider === 'ollama'
    ? provider
    : undefined;
}

export function modelProviderOf(
  providerType: ChatThinkingProviderHint | undefined,
): 'claude' | 'codex' | 'ollama' {
  if (providerType === 'codex' || providerType === 'ollama') {
    return providerType;
  }
  return 'claude';
}

export function providerLabelFallback(
  providerType: ChatThinkingProviderHint | undefined,
): string {
  if (providerType === undefined) return 'Model';
  if (providerType === 'codex') return 'Codex';
  if (providerType === 'ollama') return 'Ollama';
  return 'Claude';
}

function coerceProvider(
  provider: string | undefined,
): ModelCatalogProvider | undefined {
  return provider === 'claude' ||
    provider === 'codex' ||
    provider === 'ollama' ||
    provider === 'cursor' ||
    provider === 'copilot' ||
    provider === 'antigravity'
    ? provider
    : undefined;
}

function pickerTriggerLabel(
  catalog: ModelCatalog,
  model: string | undefined,
  modelLabel: string | undefined,
  providerType: ChatThinkingProviderHint | undefined,
  autoSelected: boolean,
): string {
  if (autoSelected) return 'Auto';
  const selected = resolveModelSelectionMetadata({
    catalog,
    selection: model,
  }).metadataRow;
  const hint = coerceProvider(providerType);
  return (
    selected?.label ??
    modelLabel ??
    (hint ? getModelCatalogProviderLabel(hint) : 'Model')
  );
}

export function composerThinkingLevels(
  availableModels: ModelCatalog | undefined,
  model: string | undefined,
  thinkingProviderHint: ChatThinkingProviderHint | undefined,
  providerType: ChatThinkingProviderHint | undefined,
  capturedHarness: AgentExecutionHarness | undefined,
): readonly ThinkingLevel[] {
  return resolveModelCatalogThinkingLevels(
    availableModels,
    model,
    capturedHarness ?? thinkingProviderHint ?? providerType,
  );
}

export function composerThinkingLevel(
  level: ThinkingLevel,
  levels: readonly ThinkingLevel[],
): ThinkingLevel {
  return level === 'persistent'
    ? level
    : clampModelThinkingLevel(level, levels);
}

export function resolveComposerModelView(
  input: ComposerModelViewInput,
  levels: readonly ThinkingLevel[] = composerThinkingLevels(
    input.availableModels,
    input.model,
    input.thinkingProviderHint,
    input.providerType,
    input.capturedHarness,
  ),
): ComposerModelView {
  const {
    isGuest,
    availableModels,
    model,
    modelLabel,
    providerType,
    thinkingLevel,
    thinkingDefaultSelected,
  } = input;
  const guestModel = isGuest
    ? availableModels?.find((option) =>
        model === undefined ? option.isDefault : option.id === model,
      )
    : undefined;
  const resolvedLabel = modelLabel ?? providerLabelFallback(providerType);
  const live =
    input.canSelectModel &&
    ((availableModels?.length ?? 0) > 0 || input.hasModelNotice === true) &&
    !input.commandsDisabled;
  if (input.autoSelected || isGuest) {
    levels = levels.filter((effort) => effort !== 'persistent');
  }
  const level = composerThinkingLevel(thinkingLevel, levels);
  return {
    model: {
      live,
      label:
        live && availableModels
          ? pickerTriggerLabel(
              availableModels,
              model,
              modelLabel,
              providerType,
              input.autoSelected,
            )
          : isGuest
            ? (modelLabel ?? guestModel?.label ?? resolvedLabel)
            : resolvedLabel,
      provider:
        chipProviderOf(guestModel?.provider) ?? modelProviderOf(providerType),
    },
    effort: {
      visible: offersThinkingLevelChoice(levels),
      levels,
      level,
      label: thinkingDefaultSelected
        ? 'Default'
        : thinkingLevelLabel(level, levels.includes('low')),
    },
    plugins: input.pluginSelections ?? EMPTY_SELECTIONS,
    guestModel,
  };
}

export function resolveComposerPlaceholder(
  input: ComposerPlaceholderInput,
): string {
  return input.queuedWhileReconnecting
    ? 'Reconnecting — your message will queue'
    : input.planMode
      ? 'Plan mode: describe what you want planned'
      : input.runningTurn !== undefined
        ? runningTurnPlaceholder(input.runningTurn, input.phone)
        : (input.placeholderOverride ??
          defaultChatPlaceholder(
            input.commandsAvailable,
            input.fileMentionsAvailable,
            input.phone,
          ));
}

export function resolveComposerControlsView(
  input: ComposerControlsViewInput,
): ComposerControlsView {
  return {
    ...resolveComposerModelView(input),
    placeholder: resolveComposerPlaceholder(input),
  };
}
