'use client';

import type { JSX } from 'react';
import {
  ModelProviderIcon,
  SettingsButtonRow,
  SettingsMarkLabel,
  SettingsRowsGroup,
} from '@canopy/ui-shared/components';
import { Network } from '@canopy/ui-shared/icons/AppIcons';
import {
  AI_GATEWAY_PRESETS,
  type AiGatewayPreset,
  type AiGatewayPresetId,
} from '@canopy/protocol/model-gateway/presets';

export interface AiGatewayPresetPickerProps {
  readonly layout: 'page' | 'dialog';
  readonly onChoose: (preset: AiGatewayPreset) => void;
  readonly onCustom: () => void;
  readonly addedPresetIds?: ReadonlySet<AiGatewayPresetId>;
}

export function AiGatewayPresetMark({
  preset,
}: {
  readonly preset: AiGatewayPreset;
}): JSX.Element | null {
  return (
    <ModelProviderIcon
      provider={preset.id}
      size="xl"
      aria-hidden="true"
      className="shrink-0"
    />
  );
}

export function AiGatewayPresetPicker({
  layout,
  onChoose,
  onCustom,
  addedPresetIds,
}: AiGatewayPresetPickerProps): JSX.Element {
  return (
    <div
      data-testid="ai-gateway-preset-picker"
      data-settings-card-rows={layout === 'page' ? '' : undefined}
    >
      <SettingsRowsGroup surface="plain">
        {AI_GATEWAY_PRESETS.map((preset) => (
          <SettingsButtonRow
            key={preset.id}
            trailing="open"
            data-testid={`ai-gateway-preset-${preset.id}`}
            onClick={() => onChoose(preset)}
            {...(addedPresetIds?.has(preset.id) ? { meta: 'Added' } : {})}
            label={
              <SettingsMarkLabel
                mark={
                  <ModelProviderIcon
                    provider={preset.id}
                    size="md"
                    aria-hidden="true"
                    className="shrink-0 fg-primary"
                  />
                }
                title={preset.name}
              />
            }
          />
        ))}
        <SettingsButtonRow
          trailing="open"
          data-testid="ai-gateway-custom-url"
          onClick={onCustom}
          label={
            <SettingsMarkLabel
              mark={<Network size="md" className="shrink-0 fg-primary" />}
              title="Custom gateway URL"
            />
          }
        />
      </SettingsRowsGroup>
    </div>
  );
}
