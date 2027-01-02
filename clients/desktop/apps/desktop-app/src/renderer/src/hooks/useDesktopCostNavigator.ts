import type { CostNavigator } from '@canopy/app-core';
import type { CostScopeRef } from '@canopy/protocol/cost-view';
import { desktopCostNavigatorFor } from '@/lib/cost/cost-navigator';
import { useScopeCapabilities } from './useScopeCapabilities';

export function useDesktopCostNavigator(scope: CostScopeRef): CostNavigator {
  return desktopCostNavigatorFor(
    useScopeCapabilities({ projectId: scope.projectId }),
  );
}
