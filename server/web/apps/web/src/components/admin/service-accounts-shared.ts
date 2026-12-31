import type {
  ServiceAccountApiKeyListItem,
  ServiceAccountRole,
} from '@/lib/admin/service-accounts-schemas';

export const SERVICE_ACCOUNT_ROLE_OPTIONS: ReadonlyArray<{
  value: ServiceAccountRole;
  label: string;
}> = [
  { value: 'VIEWER', label: 'Viewer' },
  { value: 'DEVELOPER', label: 'Developer' },
  { value: 'ADMIN', label: 'Admin' },
];

export function formatServiceAccountRole(role: ServiceAccountRole): string {
  const option = SERVICE_ACCOUNT_ROLE_OPTIONS.find(
    (entry) => entry.value === role,
  );
  return option ? option.label : role;
}

export function formatServiceAccountDate(value: string): string {
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) return value;
  return new Date(ms).toLocaleDateString();
}

export function formatServiceAccountDateTime(value: string): string {
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) return value;
  return new Date(ms).toLocaleString();
}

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
  } catch {}
  return fallback;
}
