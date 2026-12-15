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
  /**
   * `page` sits inside the editor's settings box, so the rows take over the
   * box's vertical inset. `dialog` sits on the dialog's own surface.
   */
  readonly layout: 'page' | 'dialog';
  /** One click opens that provider's key step. */
  readonly onChoose: (preset: AiGatewayPreset) => void;
  readonly onCustom: () => void;
  /**
   * Presets the owner already has (CAN-10012). They say Added and stay
   * selectable: a second LiteLLM is fine.
   */
  readonly addedPresetIds?: ReadonlySet<AiGatewayPresetId>;
}

/** The gateway's own brand mark, beside its name. */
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

/**
 * A row per well-known gateway, then a row for the custom URL form, the way
 * in for any other gateway. Each row opens that gateway's setup. The marks
 * share the settings mark column: 16px, monochrome in the row's ink.
 */
export function AiGatewayPresetPicker({
  layout,
  onChoose,
  onCustom,
  addedPresetIds,
}: AiGatewayPresetPickerProps): JSX.Element {
  return (
    <div
      data-testid="ai-gateway-preset-picker"
      // In the editor's box the rows set the box's vertical rhythm, as its
      // own rows do. Either way the list is plain rows, never a box of its
      // own inside the box or the dialog (docs/design/forms.md).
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
