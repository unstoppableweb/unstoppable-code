export const PERSONAL_BILLING_PATH = '/account/billing';

export function organizationBillingPath(
  organizationExternalId: string,
): string {
  return `/organization/${encodeURIComponent(organizationExternalId)}/settings?tab=billing`;
}

export function publicAppBaseUrl(): string | null {
  const value = process.env.BETTER_AUTH_URL?.trim();
  return value ? value.replace(/\/$/, '') : null;
}
