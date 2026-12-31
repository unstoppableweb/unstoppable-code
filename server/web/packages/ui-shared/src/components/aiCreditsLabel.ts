import type { ModelLibraryAccess } from '@canopy/protocol/models';

export const AI_CREDITS_LABEL = 'AI Credits';

export function isFreeOnlyAiCredits(
  access: ModelLibraryAccess | undefined,
): boolean {
  return (
    access === 'needs_purchase' || access === 'needs_sign_in_then_purchase'
  );
}
