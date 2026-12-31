import {
  isCanopyOrganizationRole,
  type CanopyOrganizationSummary,
  type CanopyTeamSummary,
} from '../pipelines';
import { normalizePersonalOrganizationId } from '../workspace-context';
import { normalizeUuid } from '../workspace-owner';
import type {
  CanopyAccountResponse,
  CanopyOrgBillingState,
  CanopyOrgEnforcedSettings,
} from './index';
import { normalizeOrgBillingStates } from './org-billing-state-parsing';
import {
  normalizeOrgEnforcedSettingsWithStatus,
  modelGatewayAccountFields,
  type ModelGatewayAccountFields,
} from './org-enforced-parsing';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isDisplayableLogoUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0) return false;
  try {
    const { protocol } = new URL(value);
    return protocol === 'https:' || protocol === 'http:';
  } catch {
    return false;
  }
}

export function normalizeCanopyOrganizationSummary(
  value: unknown,
): CanopyOrganizationSummary | null {
  if (!isRecord(value)) {
    return null;
  }
  if (
    typeof value.id !== 'string' ||
    typeof value.name !== 'string' ||
    typeof value.createdAt !== 'string' ||
    typeof value.updatedAt !== 'string'
  ) {
    return null;
  }
  return {
    id: value.id,
    name: value.name,
    ...(isCanopyOrganizationRole(value.role) ? { role: value.role } : {}),
    ...(isDisplayableLogoUrl(value.logoUrl) ? { logoUrl: value.logoUrl } : {}),
    ...(typeof value.allowExternalContainerSharing === 'boolean'
      ? { allowExternalContainerSharing: value.allowExternalContainerSharing }
      : {}),
    ...(typeof value.automaticPersonalProjectConversionExcluded === 'boolean'
      ? {
          automaticPersonalProjectConversionExcluded:
            value.automaticPersonalProjectConversionExcluded,
        }
      : {}),
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
  };
}

export function normalizeCanopyOrganizationSummaries(
  value: unknown,
): CanopyOrganizationSummary[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .map(normalizeCanopyOrganizationSummary)
    .filter((entry): entry is CanopyOrganizationSummary => entry !== null);
}

function isCanonicalRequiredString(value: unknown): value is string {
  return (
    typeof value === 'string' && value.length > 0 && value === value.trim()
  );
}

export function parseAuthoritativeOrganizationSnapshot(
  value: unknown,
): CanopyOrganizationSummary[] | null {
  if (!Array.isArray(value)) return null;
  const ids = new Set<string>();
  const organizations: CanopyOrganizationSummary[] = [];
  for (const entry of value) {
    if (
      !isRecord(entry) ||
      !isCanonicalRequiredString(entry.id) ||
      !isCanonicalRequiredString(entry.name) ||
      !isCanonicalRequiredString(entry.createdAt) ||
      !isCanonicalRequiredString(entry.updatedAt) ||
      ids.has(entry.id)
    ) {
      return null;
    }
    ids.add(entry.id);
    organizations.push({
      id: entry.id,
      name: entry.name,
      ...(isCanopyOrganizationRole(entry.role) ? { role: entry.role } : {}),
      ...(isDisplayableLogoUrl(entry.logoUrl)
        ? { logoUrl: entry.logoUrl }
        : {}),
      ...(typeof entry.allowExternalContainerSharing === 'boolean'
        ? { allowExternalContainerSharing: entry.allowExternalContainerSharing }
        : {}),
      ...(typeof entry.automaticPersonalProjectConversionExcluded === 'boolean'
        ? {
            automaticPersonalProjectConversionExcluded:
              entry.automaticPersonalProjectConversionExcluded,
          }
        : {}),
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
    });
  }
  return organizations;
}

export function normalizeCanopyTeams(value: unknown): CanopyTeamSummary[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter(
    (entry): entry is CanopyTeamSummary =>
      isRecord(entry) &&
      typeof entry.id === 'string' &&
      typeof entry.name === 'string' &&
      isRecord(entry.organization) &&
      typeof entry.organization.id === 'string' &&
      typeof entry.organization.name === 'string' &&
      typeof entry.organization.createdAt === 'string' &&
      typeof entry.organization.updatedAt === 'string' &&
      typeof entry.createdAt === 'string' &&
      typeof entry.updatedAt === 'string',
  );
}

const MAX_MEMORY_SEARCH_ORGANIZATIONS = 256;

export function normalizeOrganizationExternalId(value: unknown): string | null {
  return normalizeUuid(value);
}

export function normalizeMemorySearchOrganizationExternalIds(
  list: unknown,
  legacyId: unknown,
): string[] {
  const source: unknown[] = Array.isArray(list)
    ? list
    : legacyId === undefined
      ? []
      : [legacyId];
  const normalized: string[] = [];
  for (const raw of source.slice(0, MAX_MEMORY_SEARCH_ORGANIZATIONS)) {
    const id = normalizeOrganizationExternalId(raw);
    if (id !== null && !normalized.includes(id)) normalized.push(id);
  }
  return normalized;
}

export interface CanopyAccountSnapshot extends Readonly<ModelGatewayAccountFields> {
  readonly capabilities: string[];
  readonly personalOrganizationId: string | null;
  readonly organizations: CanopyOrganizationSummary[];
  readonly organizationsRefreshed: boolean;
  readonly teams: CanopyTeamSummary[];
  readonly enforcedSettings: CanopyOrgEnforcedSettings[];
  readonly telemetryEnforcementUnavailable?: true;
  readonly modelGatewayEnforcementUnavailable: boolean;
  readonly orgBillingStates?: CanopyOrgBillingState[];
  readonly memorySearchOrganizationExternalId?: string;
  readonly memorySearchOrganizationExternalIds?: string[];
}

function stringList(value: unknown): string[] | null {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : null;
}

export function parseCanopyAccountSnapshot(
  payload: unknown,
  advertisedCapabilities: readonly string[],
): CanopyAccountSnapshot {
  const body = isRecord(payload) ? payload : {};
  const authoritativeOrganizations = parseAuthoritativeOrganizationSnapshot(
    body.organizations,
  );
  const enforcement = normalizeOrgEnforcedSettingsWithStatus(
    body.enforcedSettings,
  );
  const memoryOrganizations = normalizeMemorySearchOrganizationExternalIds(
    body.memorySearchOrganizationExternalIds,
    body.memorySearchOrganizationExternalId,
  );
  return {
    capabilities: stringList(body.capabilities) ?? [...advertisedCapabilities],
    personalOrganizationId: normalizePersonalOrganizationId(
      body.personalOrganizationId,
    ),
    organizations:
      authoritativeOrganizations ??
      normalizeCanopyOrganizationSummaries(body.organizations),
    organizationsRefreshed: authoritativeOrganizations !== null,
    ...modelGatewayAccountFields(body),
    teams: normalizeCanopyTeams(body.teams),
    enforcedSettings: enforcement.settings,
    ...(enforcement.telemetryEnforcementUnavailable === true
      ? { telemetryEnforcementUnavailable: true }
      : {}),
    modelGatewayEnforcementUnavailable:
      enforcement.modelGatewayEnforcementUnavailable,
    ...(Array.isArray(body.orgBillingStates)
      ? { orgBillingStates: normalizeOrgBillingStates(body.orgBillingStates) }
      : {}),
    ...(typeof body.memorySearchOrganizationExternalId === 'string' &&
    body.memorySearchOrganizationExternalId.trim().length > 0
      ? {
          memorySearchOrganizationExternalId:
            body.memorySearchOrganizationExternalId.trim(),
        }
      : {}),
    ...(memoryOrganizations.length > 0
      ? { memorySearchOrganizationExternalIds: memoryOrganizations }
      : {}),
  };
}

export const CANOPY_ACCOUNT_REFRESH_REPLACED_FIELDS = [
  'personalOrganizationId',
  'personalModelGateway',
  'personalModelGateways',
  'personalModelGatewayEnforcementUnavailable',
  'personalModelGatewayConfig',
  'organizationModelGatewayConfigs',
  'memorySearchOrganizationExternalId',
  'memorySearchOrganizationExternalIds',
] as const;

export interface CanopyAccountRefreshSource {
  readonly capabilities: string[];
  readonly personalOrganizationId?: string | null;
  readonly personalModelGateway?: CanopyAccountResponse['personalModelGateway'];
  readonly personalModelGateways?: CanopyAccountResponse['personalModelGateways'];
  readonly personalModelGatewayEnforcementUnavailable?: boolean;
  readonly personalModelGatewayConfig?: CanopyAccountResponse['personalModelGatewayConfig'];
  readonly organizationModelGatewayConfigs?: CanopyAccountResponse['organizationModelGatewayConfigs'];
  readonly organizations: CanopyOrganizationSummary[];
  readonly teams: CanopyTeamSummary[];
  readonly enforcedSettings?: CanopyOrgEnforcedSettings[];
  readonly telemetryEnforcementUnavailable?: boolean;
  readonly modelGatewayEnforcementUnavailable?: boolean;
  readonly orgBillingStates?: CanopyOrgBillingState[];
  readonly memorySearchOrganizationExternalId?: string;
  readonly memorySearchOrganizationExternalIds?: string[];
}

export function canopyAccountRefreshFields(
  snapshot: CanopyAccountRefreshSource,
): {
  capabilities: string[];
  memorySearchOrganizationExternalId?: string;
  memorySearchOrganizationExternalIds?: string[];
  personalOrganizationId?: string;
  personalModelGateway?: CanopyAccountResponse['personalModelGateway'];
  personalModelGateways?: CanopyAccountResponse['personalModelGateways'];
  personalModelGatewayEnforcementUnavailable?: boolean;
  personalModelGatewayConfig?: CanopyAccountResponse['personalModelGatewayConfig'];
  organizationModelGatewayConfigs?: CanopyAccountResponse['organizationModelGatewayConfigs'];
  organizations: CanopyOrganizationSummary[];
  teams: CanopyTeamSummary[];
  enforcedSettings?: CanopyOrgEnforcedSettings[];
  telemetryEnforcementUnavailable: boolean;
  modelGatewayEnforcementUnavailable: boolean;
  orgBillingStates: CanopyOrgBillingState[];
} {
  return {
    capabilities: snapshot.capabilities,
    ...(snapshot.memorySearchOrganizationExternalId
      ? {
          memorySearchOrganizationExternalId:
            snapshot.memorySearchOrganizationExternalId,
        }
      : {}),
    ...(snapshot.memorySearchOrganizationExternalIds
      ? {
          memorySearchOrganizationExternalIds:
            snapshot.memorySearchOrganizationExternalIds,
        }
      : {}),
    ...(snapshot.personalOrganizationId
      ? { personalOrganizationId: snapshot.personalOrganizationId }
      : {}),
    ...modelGatewayAccountFields(snapshot),
    ...(snapshot.personalModelGatewayEnforcementUnavailable
      ? { personalModelGatewayEnforcementUnavailable: true }
      : {}),
    organizations: snapshot.organizations,
    teams: snapshot.teams,
    ...(snapshot.enforcedSettings
      ? { enforcedSettings: snapshot.enforcedSettings }
      : {}),
    telemetryEnforcementUnavailable:
      snapshot.telemetryEnforcementUnavailable === true,
    modelGatewayEnforcementUnavailable:
      snapshot.modelGatewayEnforcementUnavailable === true,
    orgBillingStates: snapshot.orgBillingStates ?? [],
  };
}
