import type { StandardThinkingLevel } from '@canopy/protocol/thinking';
import type { JSX, ReactNode, Ref } from 'react';
import {
  CLAUDE_MODELS,
  CODEX_MODELS,
  OLLAMA_MODELS,
  getModelDisplayName,
  getProviderForModel,
  getThinkingUiValueForProvider,
} from '@canopy/desktop-shared/types';
import {
  ThinkingLevelControl,
  ThinkingLevelProviderHint,
} from '@canopy/ui-shared';
import {
  SettingsSelect,
  type SettingsSelectItem,
} from '@canopy/ui-shared/components';
import { useCursorChatAvailable } from '@/hooks/useCursorChatAvailable';
import { useCursorModels } from '@/hooks/useCursorModels';
import {
  getModelPreferenceThinkingLevels,
  isNativeModelPreferenceOption,
  thinkingLevelForChosenModel,
} from '@canopy/desktop-shared/lib/model-thinking-preference';
import { SettingsRow } from './SettingsLayout';

interface ModelThinkingPreferenceRowProps {
  layout?: 'row' | 'wide';
  title: string;
  selectLabel?: string;
  description?: ReactNode;
  model: string;
  thinkingLevel: StandardThinkingLevel | undefined;
  defaultThinkingLevel: StandardThinkingLevel;
  onModelChange: (model: string, thinkingLevel: StandardThinkingLevel) => void;
  onThinkingChange: (thinkingLevel: StandardThinkingLevel) => void;
  disabled?: boolean;
  includeOllama?: boolean;
  includeCursor?: boolean;
  testIdPrefix?: string;
  modelSelectRef?: Ref<HTMLButtonElement>;
}

export function ModelThinkingPreferenceRow({
  layout = 'row',
  title,
  selectLabel = title,
  description,
  model,
  thinkingLevel,
  defaultThinkingLevel,
  onModelChange,
  onThinkingChange,
  disabled = false,
  includeOllama = true,
  includeCursor = false,
  testIdPrefix,
  modelSelectRef,
}: ModelThinkingPreferenceRowProps): JSX.Element {
  const cursorAvailable = useCursorChatAvailable(includeCursor);
  const { models: cursorModels } = useCursorModels(
    cursorAvailable,
    includeCursor,
  );
  const provider = getProviderForModel(model) ?? 'claude';
  const modelAvailable =
    isNativeModelPreferenceOption(model, includeOllama) ||
    (cursorAvailable && cursorModels.some((entry) => entry.id === model));
  const savedThinkingLevel = thinkingLevel ?? defaultThinkingLevel;
  const supportedThinkingLevels = modelAvailable
    ? getModelPreferenceThinkingLevels(model)
    : [savedThinkingLevel];
  const thinkingSupported =
    provider !== 'cursor' && supportedThinkingLevels.length > 0;

  const modelOptions: SettingsSelectItem[] = [];
  if (!modelAvailable) {
    modelOptions.push({
      value: model,
      label: `${model} (unavailable)`,
      disabled: true,
    });
  }
  modelOptions.push(
    {
      label: 'Claude',
      options: CLAUDE_MODELS.map((m) => ({
        value: m,
        label: getModelDisplayName(m),
      })),
    },
    {
      label: 'Codex',
      options: CODEX_MODELS.map((m) => ({
        value: m,
        label: getModelDisplayName(m),
      })),
    },
  );
  if (includeOllama && OLLAMA_MODELS.length > 0) {
    modelOptions.push({
      label: 'Ollama',
      options: OLLAMA_MODELS.map((m) => ({
        value: m,
        label: getModelDisplayName(m),
      })),
    });
  }
  if (cursorAvailable && cursorModels.length > 0) {
    modelOptions.push({
      label: 'Cursor',
      options: cursorModels.map((entry) => ({
        value: entry.id,
        label: entry.label,
      })),
    });
  }

  const wide = layout === 'wide';
  const controls = (
    <>
      <span
        className={wide ? 'inline-flex min-w-0 flex-1' : 'inline-flex w-36'}
      >
        <SettingsSelect
          width="fill"
          aria-label={selectLabel}
          data-testid={testIdPrefix ? `${testIdPrefix}-model` : undefined}
          {...(modelSelectRef ? { ref: modelSelectRef } : {})}
          options={modelOptions}
          value={model}
          disabled={disabled}
          onValueChange={(newModel): void => {
            onModelChange(
              newModel,
              thinkingLevelForChosenModel(
                newModel,
                thinkingLevel ?? defaultThinkingLevel,
              ),
            );
          }}
        />
      </span>
      {thinkingSupported && (
        <div className={wide ? 'min-w-0 flex-1' : 'w-36'}>
          <ThinkingLevelProviderHint providerHint={provider}>
            <ThinkingLevelControl
              value={
                modelAvailable
                  ? getThinkingUiValueForProvider(
                      thinkingLevel,
                      defaultThinkingLevel,
                      provider,
                      model,
                    )
                  : savedThinkingLevel
              }
              supportedLevels={supportedThinkingLevels}
              includeLow={!modelAvailable}
              onChange={(next): void => {
                if (next !== undefined && next !== 'persistent') {
                  onThinkingChange(next);
                }
              }}
              variant="select"
              selectFill
              disabled={disabled || !modelAvailable}
              testId={testIdPrefix ? `${testIdPrefix}-thinking` : undefined}
            />
          </ThinkingLevelProviderHint>
        </div>
      )}
    </>
  );
  return (
    <SettingsRow
      label={title}
      description={description}
      control={
        wide ? (
          <div className="flex w-72 max-w-full gap-2">{controls}</div>
        ) : (
          controls
        )
      }
    />
  );
}
