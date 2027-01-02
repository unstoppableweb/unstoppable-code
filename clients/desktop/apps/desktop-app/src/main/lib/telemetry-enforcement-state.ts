import {
  resolveTelemetryEnforcementByOrganization,
  resolveUsageDataProhibitionByOrganization,
  type OrgTelemetryEnforcement,
  type OrgUsageDataProhibition,
} from '@canopy/desktop-shared/lib/telemetry-enforcement';
import { getObservabilityService } from '../observability';
import {
  readCanopyCloudAccountWithStatus,
  toPublicCanopyCloudAccountState,
} from './canopy-cloud-account-store';

export type StoredTelemetryEnforcementByOrganization = ReadonlyMap<
  string,
  OrgTelemetryEnforcement
>;

export type StoredUsageDataProhibitionByOrganization = ReadonlyMap<
  string,
  OrgUsageDataProhibition
>;

export function recordTelemetryEnforcementReadFailure(
  reason: string,
  error: unknown,
): void {
  try {
    getObservabilityService().recordAppDiagnostic({
      version: 1,
      timestamp: new Date().toISOString(),
      kind: 'telemetry_enforcement_read_failed',
      reason,
      error: error instanceof Error ? error.message : String(error),
    });
  } catch {}
}

export async function loadStoredTelemetryEnforcementByOrganization(): Promise<StoredTelemetryEnforcementByOrganization> {
  const result = await readCanopyCloudAccountWithStatus();
  if (result.status === 'unavailable') {
    throw new Error('Secure account storage is unavailable.');
  }
  if (result.status === 'error') {
    throw result.error;
  }
  if (result.entry?.telemetryEnforcementUnavailable === true) {
    throw new Error('Organization telemetry policy is unavailable.');
  }
  const account = toPublicCanopyCloudAccountState(result.entry);
  return resolveTelemetryEnforcementByOrganization(account);
}

export async function loadStoredUsageDataProhibitionByOrganization(): Promise<StoredUsageDataProhibitionByOrganization> {
  const result = await readCanopyCloudAccountWithStatus();
  if (result.status === 'unavailable') {
    throw new Error('Secure account storage is unavailable.');
  }
  if (result.status === 'error') {
    throw result.error;
  }
  if (result.entry?.telemetryEnforcementUnavailable === true) {
    throw new Error('Organization usage-data policy is unavailable.');
  }
  return resolveUsageDataProhibitionByOrganization(
    toPublicCanopyCloudAccountState(result.entry),
  );
}
