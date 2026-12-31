import type {
  AgentProviderAuthStatus,
  AgentProviderType,
} from '@canopy/desktop-shared/types';

function fingerprint(status: AgentProviderAuthStatus): string {
  if (status.authFingerprint?.trim()) {
    return status.authFingerprint.trim();
  }
  return `${status.accountLabel ?? ''}::${status.detail ?? ''}`;
}

function planType(
  provider: AgentProviderType,
  status: AgentProviderAuthStatus,
): string | null {
  const value = status.planType?.trim().toLowerCase();
  if (!value) {
    return null;
  }
  if (provider !== 'claude') {
    return value;
  }

  if (value === 'max' || value === 'team') {
    return null;
  }

  const slug = value.replace(/[\s_]+/g, '-');
  if (slug.includes('max')) {
    if (/(?:^|\D)20x?(?:\D|$)/.test(slug)) {
      return 'max-20x';
    }
    if (/(?:^|\D)5x?(?:\D|$)/.test(slug)) {
      return 'max-5x';
    }
  }
  return slug;
}

export function isDifferentProviderAccount(
  provider: AgentProviderType,
  before: AgentProviderAuthStatus | null,
  after: AgentProviderAuthStatus,
): boolean {
  if (!after.authenticated) return false;
  if (!before || !before.authenticated) return true;

  const afterEmail = after.accountEmail?.trim().toLowerCase();
  const beforeEmail = before.accountEmail?.trim().toLowerCase();
  if (
    before.accountKind === 'subscription' &&
    after.accountKind === 'subscription' &&
    afterEmail &&
    beforeEmail
  ) {
    if (afterEmail !== beforeEmail) {
      return true;
    }
    const afterPlanType = planType(provider, after);
    const beforePlanType = planType(provider, before);
    return Boolean(
      afterPlanType && beforePlanType && afterPlanType !== beforePlanType,
    );
  }
  return fingerprint(before) !== fingerprint(after);
}
