import type { PreferencesData } from './types';

export function hasAcceptedLegalConsent(
  preferences: Pick<PreferencesData, 'legalConsentAcceptedAt'>,
): boolean {
  const acceptedAt = preferences.legalConsentAcceptedAt;
  return typeof acceptedAt === 'string' && acceptedAt.trim().length > 0;
}
