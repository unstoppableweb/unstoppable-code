import type { ChatActivePlanContext } from '@canopy/desktop-shared/types';
import { validateId } from './validation';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseChatActivePlanContext(
  value: unknown,
): ChatActivePlanContext | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isRecord(value)) {
    throw new Error('Invalid active plan context.');
  }
  const { planId, viewedRevisionNumber } = value;
  validateId(planId, 'plan id');
  if (viewedRevisionNumber === undefined) {
    return { planId };
  }
  if (
    typeof viewedRevisionNumber !== 'number' ||
    !Number.isSafeInteger(viewedRevisionNumber) ||
    viewedRevisionNumber <= 0
  ) {
    throw new Error('Invalid active plan context.');
  }
  return { planId, viewedRevisionNumber };
}
