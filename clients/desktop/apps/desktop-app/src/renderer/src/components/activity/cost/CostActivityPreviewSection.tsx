import type { JSX } from 'react';
import type { CostScopeStore } from '@canopy/app-state/cost';
import type { CostScopeRef } from '@canopy/protocol/cost-view';
import { CostActivityPreview } from '@canopy/ui-app/cost';
import { useDesktopCostNavigator } from '@/hooks/useDesktopCostNavigator';
import { desktopCostClient } from '@/lib/cost/ipc-cost-client';

export interface CostActivityPreviewSectionProps {
  readonly scope: CostScopeRef;
  readonly store: CostScopeStore;
  readonly maxRows?: number;
  readonly expandedCard?: boolean;
}

/** Lazy desktop mount for the shared cost Activity preview. */
export function CostActivityPreviewSection({
  scope,
  store,
  maxRows,
  expandedCard = false,
}: CostActivityPreviewSectionProps): JSX.Element {
  const navigator = useDesktopCostNavigator(scope);
  const preview = (
    <CostActivityPreview
      client={desktopCostClient}
      navigator={navigator}
      scope={scope}
      store={store}
      maxRows={maxRows}
      layout={expandedCard ? 'card' : 'rail'}
    />
  );
  return expandedCard ? (
    <div data-testid="activity-card-cost-expanded">{preview}</div>
  ) : (
    preview
  );
}
