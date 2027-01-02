import type {
  RemoteControlChatAgentProviderType,
  RemoteControlChatUsage,
} from '@canopy/protocol/remote-control/shell';
import {
  resolveModelSelectionMetadata,
  advanceThinkingLevelIn,
  clampThinkingLevelToSupported,
  type AgentExecutionHarness,
  type ModelCatalogThinkingLevel,
} from '@canopy/protocol/models';
import type { ThinkingLevel, ThinkingUiLevel } from '@canopy/protocol/thinking';
import type {
  ChatComposerOverflowMenuItemConfig,
  ModelCatalog,
  ModelCatalogOption,
  UsageIndicatorUsage,
} from '@canopy/ui-shared';
import {
  advanceChatThinkingLevel,
  type ChatThinkingProviderHint,
} from '@canopy/ui-shared/lib';
import { PlanModeIcon, ThinkingIcon } from '@canopy/ui-shared/icons';
import { FastModeIcon } from '@canopy/ui-shared/icons/AppIcons';

export { defaultChatPlaceholder } from '@canopy/ui-shared/lib';

export function resolveUsageIndicatorIsCodex(
  executionHarness: string | undefined,
  availableModels: ModelCatalog | undefined,
  model: string | undefined,
): boolean {
  return (
    resolveModelSelectionMetadata({
      catalog: availableModels,
      selection: model,
      executionHarness,
    }).executionHarness === 'codex'
  );
}

export function toUsageIndicatorUsage(
  usage: RemoteControlChatUsage | undefined,
  fallbackContextWindow: number | undefined,
  fallbackModel: string | undefined,
): UsageIndicatorUsage | undefined {
  if (usage === undefined) return undefined;
  const resolvedWindow =
    usage.contextWindow !== undefined && usage.contextWindow > 0
      ? usage.contextWindow
      : (fallbackContextWindow ?? 0);
  const contextWindow = usage.contextTokens === undefined ? 0 : resolvedWindow;
  return {
    ...(usage.reportedTurnUsage !== undefined
      ? { reportedTurnUsage: usage.reportedTurnUsage }
      : {}),
    contextTokens: usage.contextTokens ?? 0,
    contextWindow,
    ...(usage.totalCostUsd === undefined
      ? {}
      : { totalCostUsd: usage.totalCostUsd }),
    inputTokens: usage.inputTokens ?? 0,
    outputTokens: usage.outputTokens ?? 0,
    cacheReadInputTokens: usage.cacheReadTokens ?? 0,
    ...(usage.cacheWriteTokens === undefined
      ? {}
      : { cacheCreationInputTokens: usage.cacheWriteTokens }),
    ...(usage.durationMs === undefined ? {} : { durationMs: usage.durationMs }),
    numTurns: usage.numTurns ?? 0,
    model: usage.model ?? fallbackModel ?? '',
  };
}

export function resolveRemoteControlExecutionHarness(
  providerType: ChatThinkingProviderHint,
  capturedHarness: AgentExecutionHarness | undefined,
): ChatThinkingProviderHint {
  return capturedHarness ?? providerType;
}

export function resolveModelOptionProviderType(
  option: ModelCatalogOption | undefined,
  fallbackProviderType: RemoteControlChatAgentProviderType | undefined,
  capturedHarness?: AgentExecutionHarness,
): RemoteControlChatAgentProviderType | undefined {
  if (capturedHarness !== undefined) return capturedHarness;
  if (option === undefined) return fallbackProviderType;
  const provider = option.harness ?? option.provider;
  return provider === 'claude' ||
    provider === 'codex' ||
    provider === 'ollama' ||
    provider === 'cursor' ||
    provider === 'copilot' ||
    provider === 'opencode' ||
    provider === 'antigravity'
    ? provider
    : undefined;
}

export { getSlashCommandInsertText } from '@canopy/ui-rich/plugins';

export function resolveComposerThinking({
  current,
  executionHarness,
  supportedLevels,
}: {
  current: ThinkingUiLevel;
  executionHarness: ChatThinkingProviderHint;
  supportedLevels?: readonly ModelCatalogThinkingLevel[];
}): { display: ThinkingUiLevel; next: ThinkingUiLevel } {
  if (supportedLevels && supportedLevels.length > 0) {
    return {
      display: clampThinkingLevelToSupported(current, supportedLevels),
      next: advanceThinkingLevelIn(current, supportedLevels),
    };
  }
  const codexMaxClamped =
    executionHarness === 'codex' && current === 'max' ? 'xhigh' : current;
  return {
    display: codexMaxClamped,
    next: advanceChatThinkingLevel(codexMaxClamped, executionHarness),
  };
}

export interface ComposerOverflowMenuArgs {
  canUsePlanMode: boolean;
  supportsFastMode: boolean;
  effectivePlanMode: boolean;
  effectiveFastMode: boolean;
  displayThinkingLevel: ThinkingLevel;
  thinkingDefaultSelected?: boolean;
  thinkingLabel: string;
  commandsDisabled?: boolean;
  thinkingSupported?: boolean;
  onTogglePlan: () => void;
  onToggleFast: () => void;
  onCycleThinking: () => void;
}

export function buildComposerOverflowMenuItems({
  canUsePlanMode,
  supportsFastMode,
  effectivePlanMode,
  effectiveFastMode,
  displayThinkingLevel,
  thinkingDefaultSelected = false,
  thinkingLabel,
  commandsDisabled = false,
  thinkingSupported = true,
  onTogglePlan,
  onToggleFast,
  onCycleThinking,
}: ComposerOverflowMenuArgs): ChatComposerOverflowMenuItemConfig[] {
  const items: ChatComposerOverflowMenuItemConfig[] = [];
  if (canUsePlanMode) {
    items.push({
      key: 'plan',
      icon: <PlanModeIcon size="sm" active={effectivePlanMode} />,
      label: 'Plan mode',
      stateLabel: effectivePlanMode ? 'On' : 'Off',
      active: effectivePlanMode,
      onSelect: onTogglePlan,
      closeOnSelect: true,
      ariaLabel: `Plan mode ${effectivePlanMode ? 'on' : 'off'}; tap to toggle`,
      dataTestId: 'remote-control-chat-overflow-plan',
    });
  }
  if (supportsFastMode) {
    items.push({
      key: 'fast',
      icon: <FastModeIcon size="sm" active={effectiveFastMode} />,
      label: 'Fast mode',
      stateLabel: effectiveFastMode ? 'On' : 'Off',
      active: effectiveFastMode,
      onSelect: onToggleFast,
      closeOnSelect: true,
      ariaLabel: `Fast mode ${effectiveFastMode ? 'on' : 'off'}; tap to toggle`,
      dataTestId: 'remote-control-chat-overflow-fast',
    });
  }
  if (thinkingSupported) {
    const stateLabel = thinkingDefaultSelected
      ? 'Default'
      : displayThinkingLevel === 'off'
        ? 'None'
        : thinkingLabel;
    items.push({
      key: 'thinking',
      icon: <ThinkingIcon aria-hidden="true" />,
      label: 'Thinking',
      stateLabel,
      active: !thinkingDefaultSelected && displayThinkingLevel !== 'off',
      role: 'menuitem',
      onSelect: (): void => {
        if (commandsDisabled) return;
        onCycleThinking();
      },
      closeOnSelect: false,
      ariaLabel: `Thinking level ${thinkingDefaultSelected ? 'default' : displayThinkingLevel}; tap to cycle`,
      dataTestId: 'remote-control-chat-overflow-thinking',
    });
  }
  return items;
}
