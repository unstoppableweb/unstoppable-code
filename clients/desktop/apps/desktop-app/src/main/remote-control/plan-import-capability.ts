import type { ImportTrackedPlanResponse } from '@canopy/desktop-shared/types';

export function planImportForLegacyHost(
  request: unknown,
): { forward: unknown } | { reply: ImportTrackedPlanResponse } {
  if (typeof request !== 'object' || request === null)
    return { forward: request };
  if (
    'alreadyTrackedPlanId' in request &&
    request.alreadyTrackedPlanId !== undefined
  )
    return { reply: { plan: null, trackedPlanFilePath: '' } };
  const forward: Record<string, unknown> = { ...request };
  delete forward.originChatId;
  return { forward };
}
