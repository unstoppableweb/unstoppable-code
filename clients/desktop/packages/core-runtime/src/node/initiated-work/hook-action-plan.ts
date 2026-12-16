import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  CoreHookActionSchema,
  type CoreHookAction,
} from '@canopy/protocol/canopy-core';

/** A hook action as the daemon plans it for the owner (CAN-9913 H3a). */
export type PlannedHookAction = {
  action: CoreHookAction;
  actionDigest?: string;
};

/**
 * Both sides plan with this, JSON-safe (an `undefined` key is no change): the
 * whole action when it fits the wire, else the keys that fit (its gate too)
 * and the SHA-256 of its key-sorted JSON.
 */
export function planHookAction(action: unknown): PlannedHookAction {
  const own: unknown = JSON.parse(JSON.stringify(action ?? null));
  const parsed = CoreHookActionSchema.safeParse(own);
  if (parsed.success) return { action: parsed.data };
  const fits = ([key, value]: [string, unknown]): boolean =>
    key === 'type' ||
    CoreHookActionSchema.safeParse({ type: 'chat', [key]: value }).success;
  const fitted = CoreHookActionSchema.safeParse(
    Object.fromEntries(Object.entries(own ?? {}).filter(fits)),
  );
  // Only an action without a valid type fits no plan; it never ran.
  if (!fitted.success) throw new Error('This hook action has no valid type.');
  const sorted = JSON.stringify(own, (_key, item: unknown) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(
          Object.entries(item).sort(([a], [b]) => (a < b ? -1 : 1)),
        )
      : item,
  );
  const actionDigest = createHash('sha256').update(sorted).digest('hex');
  return { action: fitted.data, actionDigest };
}

/** Whether `action` is the one the daemon planned. */
export function isPlannedHookAction(
  action: unknown,
  planned?: { readonly action?: unknown; readonly actionDigest?: string },
): boolean {
  if (action === undefined || !planned) return false;
  const own = planHookAction(action);
  return (
    own.actionDigest === planned.actionDigest &&
    isDeepStrictEqual(own.action, planned.action)
  );
}
