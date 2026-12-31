import type { JSX } from 'react';
import {
  Button,
  ModelProviderIcon,
  Tooltip,
} from '@canopy/ui-shared/components';
import {
  AI_GATEWAY_PRESETS,
  type AiGatewayPresetId,
} from '@canopy/protocol/model-gateway/presets';

const MAX_INLINE_PRESETS = 6;
const SHOWN_WHEN_FOLDED = 5;

export interface GatewayPresetMarksProps {
  readonly onPick: (presetId: AiGatewayPresetId) => void;
  readonly onMore: () => void;
}

export function GatewayPresetMarks({
  onPick,
  onMore,
}: GatewayPresetMarksProps): JSX.Element {
  const folded = AI_GATEWAY_PRESETS.length > MAX_INLINE_PRESETS;
  const shown = folded
    ? AI_GATEWAY_PRESETS.slice(0, SHOWN_WHEN_FOLDED)
    : AI_GATEWAY_PRESETS;
  const hidden = AI_GATEWAY_PRESETS.length - shown.length;
  return (
    <div
      className="flex items-center gap-1"
      data-testid="ai-gateway-preset-marks"
    >
      {shown.map((preset) => (
        <Tooltip key={preset.id} label={preset.name}>
          <Button
            variant="ghost"
            size="compact"
            iconOnly
            aria-label={preset.name}
            data-testid={`ai-gateway-preset-mark-${preset.id}`}
            onClick={() => onPick(preset.id)}
          >
            <ModelProviderIcon
              provider={preset.id}
              size="sm"
              aria-hidden="true"
            />
          </Button>
        </Tooltip>
      ))}
      {hidden > 0 ? (
        <Tooltip label="More gateways">
          <Button
            variant="ghost"
            size="compact"
            iconOnly
            aria-label="More gateways"
            data-testid="ai-gateway-preset-marks-more"
            onClick={onMore}
          >
            <span className="text-xs">{`+${String(hidden)}`}</span>
          </Button>
        </Tooltip>
      ) : null}
    </div>
  );
}
