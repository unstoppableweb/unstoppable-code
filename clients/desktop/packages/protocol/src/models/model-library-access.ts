export const MODEL_LIBRARY_ACCESS_VALUES = [
  'unlocked',
  'needs_sign_in',
  'needs_sign_in_then_purchase',
  'needs_purchase',
] as const;
export type ModelLibraryAccess = (typeof MODEL_LIBRARY_ACCESS_VALUES)[number];
export function isModelLibraryAccess(
  value: unknown,
): value is ModelLibraryAccess {
  return MODEL_LIBRARY_ACCESS_VALUES.some((access) => access === value);
}
export function decideModelLibraryAccess(input: {
  isGuest: boolean;
  requiresPurchase: boolean;
  hasQualifyingPurchaseOrCoverage: boolean;
}): ModelLibraryAccess {
  if (input.isGuest)
    return input.requiresPurchase
      ? 'needs_sign_in_then_purchase'
      : 'needs_sign_in';
  return !input.requiresPurchase || input.hasQualifyingPurchaseOrCoverage
    ? 'unlocked'
    : 'needs_purchase';
}

export const MODEL_LIBRARY_PROTOCOL_HEADER = 'x-canopy-model-library-protocol';
export const MODEL_LIBRARY_PROTOCOL_VERSION = 1;
export const MODEL_LIBRARY_REMOTE_CONTROL_CAPABILITY = 'model_library_v1';
