import type {
  ServiceAccountApiKeyListItem,
  ServiceAccountRole,
} from '@/lib/admin/service-accounts-schemas';

/** Role options offered when creating or editing a service account. */
export const SERVICE_ACCOUNT_ROLE_OPTIONS: ReadonlyArray<{
  value: ServiceAccountRole;
  label: string;
}> = [
  { value: 'VIEWER', label: 'Viewer' },
  { value: 'DEVELOPER', label: 'Developer' },
  { value: 'ADMIN', label: 'Admin' },
];

/** Human-facing label for a service-account role. */
export function formatServiceAccountRole(role: ServiceAccountRole): string {
  const option = SERVICE_ACCOUNT_ROLE_OPTIONS.find(
    (entry) => entry.value === role,
  );
  return option ? option.label : role;
}

/** Locale-aware date (no time) for list-level metadata. */
export function formatServiceAccountDate(value: string): string {
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) return value;
  return new Date(ms).toLocaleDateString();
}

/** Locale-aware date-time for detail-level metadata. */
export function formatServiceAccountDateTime(value: string): string {
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) return value;
  return new Date(ms).toLocaleString();
}

/**
 * Build the per-key metadata line for a service-account API key, mirroring
 * the account API-keys panel:
 * `Created {createdAt} · IP {createdIpOrUnknown} · {lastUsedText}`
 */
export function formatServiceAccountApiKeyMetadata(
  key: ServiceAccountApiKeyListItem,
): string {
  const createdIpOrUnknown =
    key.createdIp && key.createdIp.trim().length > 0
      ? key.createdIp
      : 'Unknown';
  const lastUsedText = key.lastUsedAt
    ? `Last used ${formatServiceAccountDateTime(key.lastUsedAt)}`
    : 'Never used';
  return `Created ${formatServiceAccountDateTime(key.createdAt)} · IP ${createdIpOrUnknown} · ${lastUsedText}`;
}

/**
 * Extract the API's `{ error }` message from a failed response when safely
 * available; fall back to a stable generic message otherwise. Never throws.
 */
export async function readServiceAccountApiError(
  res: Response,
  fallback: string,
): Promise<string> {
  try {
    const data: unknown = await res.json();
    if (
      typeof data === 'object' &&
      data !== null &&
      'error' in data &&
      typeof data.error === 'string' &&
      data.error.trim().length > 0
    ) {
      return data.error;
    }
  } catch {
    // Non-JSON body (proxy error page, empty body, …) — use the fallback.
  }
  return fallback;
}
