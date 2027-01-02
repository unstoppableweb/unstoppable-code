import type { JSX } from 'react';
import { Badge } from '../primitives/Badge';
import {
  dataSharingFeatureCaption,
  getDataSharingFeatures,
  type DataSharingScopeKey,
} from '../lib/data-sharing-features';

export interface DataSharingFeaturePillsProps {
  scope: DataSharingScopeKey;
  sharing: boolean;
  includeEnforcementOnly?: boolean;
  tone?: 'default' | 'quiet';
  dataTestId?: string;
  className?: string;
}

export function DataSharingFeaturePills({
  scope,
  sharing,
  includeEnforcementOnly = true,
  tone = 'default',
  dataTestId,
  className,
}: DataSharingFeaturePillsProps): JSX.Element | null {
  const features = getDataSharingFeatures(scope, { includeEnforcementOnly });
  if (features.length === 0) {
    return null;
  }

  const caption = dataSharingFeatureCaption(sharing);

  return (
    <div
      className={`flex flex-wrap items-center gap-1.5 ${className ?? ''}`}
      data-testid={dataTestId}
      data-sharing={sharing ? 'true' : 'false'}
    >
      <span className="text-3xs font-medium fg-secondary">{caption}</span>
      {features.map((entry) => (
        <Badge
          key={entry.id}
          muted={tone === 'quiet' || !sharing}
          data-testid={
            dataTestId ? `${dataTestId}-pill-${entry.id}` : undefined
          }
        >
          {entry.label}
        </Badge>
      ))}
    </div>
  );
}
