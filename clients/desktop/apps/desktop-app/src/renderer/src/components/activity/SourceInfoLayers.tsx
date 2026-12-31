import { SourceLayerSurface } from '@canopy/ui-shared/components';
import { Stack } from '@canopy/ui-shared/components';
import type { JSX, ReactNode } from 'react';
import {
  getSourceLayerStatusColor,
  getSourceLayerStatusLabel,
} from './source-info-layer-helpers';

type SourceInfoLayerStatus = 'active' | 'overridden' | 'disabled' | 'absent';

export interface SourceInfoLayer {
  sourceKey: string;
  sourceLabel: string;
  status: SourceInfoLayerStatus;
}

interface SourceInfoLayersProps<L extends SourceInfoLayer> {
  layers: ReadonlyArray<L>;
  activeStatus?: SourceInfoLayerStatus;
  renderBody: (layer: L) => ReactNode;
  emptyText: string;
  priorityLabel?: string;
  separateBody?: boolean;
}

export function SourceInfoLayers<L extends SourceInfoLayer>({
  layers,
  activeStatus = 'active',
  renderBody,
  emptyText,
  priorityLabel = 'Resolution priority (highest first):',
  separateBody = false,
}: SourceInfoLayersProps<L>): JSX.Element {
  return (
    <Stack gap="item">
      <p className="text-xs fg-secondary">{priorityLabel}</p>
      <Stack gap="inline">
        {layers.map((layer, index) => (
          <SourceLayerSurface
            key={layer.sourceKey}
            active={layer.status === activeStatus}
            separateBody={separateBody}
          >
            <div className="flex items-center justify-between">
              <span
                className={`inline-flex items-baseline gap-1.5 font-medium ${
                  layer.status === activeStatus
                    ? 'fg-success-strong'
                    : 'fg-primary/80'
                }`}
              >
                <span className="fg-secondary/60">{index + 1}.</span>
                {layer.sourceLabel}
              </span>
              <span
                className={`text-3xs font-medium ${getSourceLayerStatusColor(layer.status)}`}
              >
                {getSourceLayerStatusLabel(layer.status)}
              </span>
            </div>
            {renderBody(layer)}
          </SourceLayerSurface>
        ))}
        {layers.length === 0 && (
          <p className="py-2 text-xs fg-secondary">{emptyText}</p>
        )}
      </Stack>
    </Stack>
  );
}
