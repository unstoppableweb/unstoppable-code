import type { ImportTrackedPlanResponse } from '@canopy/desktop-shared/types';

/**
 * A plan import for a host that doesn't announce `planImportInstruction`
 * (CAN-9225). Such a host ignores the origin chat, so the request goes
 * without it and the chat gets no instruction. An already-tracked request
 * isn't sent at all: with no file path, an older host would open its file
 * dialog.
 */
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
