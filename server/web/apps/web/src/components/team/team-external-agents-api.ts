import { TeamApiError } from '@canopy/ui-app/settings/organization/team-api';
import { fetchBackendUrl } from '@/lib/backend-api/base';
import {
  organizationAgentConnectionsResultSchema,
  removeOrganizationFromAgentConnectionResultSchema,
  type OrganizationAgentConnectionRow,
  type OrganizationAgentConnectionsResult,
  type RemoveOrganizationFromAgentConnectionResult,
} from '@/lib/external-agents/organization-agents-contract';

/**
 * Web-only calls for the organization External agents card: the owner's
 * access policy and the connections that can reach the organization. Only
 * the web serves the hosted MCP servers, so these stay out of the shared
 * settings module and call `fetchBackendUrl` directly. They throw the shared
 * {@link TeamApiError}, and `team-api.ts` re-exports them so callers keep one
 * import.
 */

const JSON_HEADERS = {
  'Content-Type': 'application/json',
  Accept: 'application/json',
} as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function readRecordString(value: unknown, key: string): string | null {
  if (!isRecord(value)) {
    return null;
  }
  const item = value[key];
  return typeof item === 'string' ? item : null;
}

async function readError(res: Response): Promise<TeamApiError> {
  let message = `Request failed (${res.status})`;
  let code: string | undefined;
  try {
    const body: unknown = await res.json();
    const error = readRecordString(body, 'error');
    if (error !== null) {
      message = error;
    }
    const details = isRecord(body) ? body.details : undefined;
    code =
      readRecordString(body, 'code') ??
      readRecordString(details, 'code') ??
      undefined;
  } catch {
    // Non-JSON error body — keep the generic message.
  }
  return new TeamApiError(res.status, message, code);
}

async function parseJson<T>(
  res: Response,
  validate: (value: unknown) => value is T,
): Promise<T> {
  if (!res.ok) {
    throw await readError(res);
  }
  const body: unknown = await res.json();
  if (!validate(body)) {
    throw invalidServerResponse(res.status);
  }
  return body;
}

function invalidServerResponse(status: number): TeamApiError {
  return new TeamApiError(status, 'Invalid server response');
}

function isOrganizationExternalAgentAccess(
  value: unknown,
): value is OrganizationAgentConnectionRow['externalAgentAccess'] {
  return (
    value === 'allowed' || value === 'read_only' || value === 'not_allowed'
  );
}

function readOrganizationExternalAgentPolicy(
  value: unknown,
  status: number,
): OrganizationExternalAgentPolicy | null {
  if (!isRecord(value)) {
    throw invalidServerResponse(status);
  }

  const hasAccess = Object.prototype.hasOwnProperty.call(
    value,
    'externalAgentAccess',
  );
  const hasApplicable = Object.prototype.hasOwnProperty.call(
    value,
    'applicable',
  );
  if (!hasAccess && !hasApplicable) {
    return null;
  }

  if (
    hasAccess &&
    hasApplicable &&
    isOrganizationExternalAgentAccess(value.externalAgentAccess) &&
    typeof value.applicable === 'boolean'
  ) {
    return {
      externalAgentAccess: value.externalAgentAccess,
      applicable: value.applicable,
    };
  }

  throw invalidServerResponse(status);
}

async function parseOrganizationExternalAgentPolicy(
  res: Response,
  allowAbsent: boolean,
): Promise<OrganizationExternalAgentPolicy | null> {
  if (!res.ok) {
    throw await readError(res);
  }
  const body: unknown = await res.json();
  const policy = readOrganizationExternalAgentPolicy(body, res.status);
  if (policy === null && !allowAbsent) {
    throw invalidServerResponse(res.status);
  }
  return policy;
}

function isOrganizationAgentConnectionsResult(
  value: unknown,
): value is OrganizationAgentConnectionsResult {
  return organizationAgentConnectionsResultSchema.safeParse(value).success;
}

function isRemoveOrganizationFromAgentConnectionResult(
  value: unknown,
): value is RemoveOrganizationFromAgentConnectionResult {
  return removeOrganizationFromAgentConnectionResultSchema.safeParse(value)
    .success;
}

export type OrganizationExternalAgentPolicy = {
  externalAgentAccess: OrganizationAgentConnectionRow['externalAgentAccess'];
  applicable: boolean;
};

/** Read the organization-level external-agent access policy when available. */
export async function getOrganizationExternalAgentPolicy(
  orgId: string,
): Promise<OrganizationExternalAgentPolicy | null> {
  const res = await fetchBackendUrl(
    `/account/organizations/${encodeURIComponent(orgId)}/config`,
    {
      method: 'GET',
      headers: { Accept: 'application/json' },
    },
  );
  return parseOrganizationExternalAgentPolicy(res, true);
}

/** Update the organization-level external-agent access policy. */
export async function updateOrganizationExternalAgentAccess(
  orgId: string,
  externalAgentAccess: OrganizationExternalAgentPolicy['externalAgentAccess'],
): Promise<OrganizationExternalAgentPolicy> {
  const res = await fetchBackendUrl(
    `/account/organizations/${encodeURIComponent(orgId)}/config`,
    {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({ externalAgentAccess }),
    },
  );
  const policy = await parseOrganizationExternalAgentPolicy(res, false);
  if (policy === null) {
    throw invalidServerResponse(res.status);
  }
  return policy;
}

/** Read one page of connections that can reach this organization. */
export async function listOrganizationAgentConnections(
  orgId: string,
  options: { cursor?: string | null; limit?: number } = {},
): Promise<OrganizationAgentConnectionsResult> {
  const query = new URLSearchParams();
  if (options.cursor !== undefined) {
    query.set('cursor', options.cursor ?? '');
  }
  if (options.limit !== undefined) {
    query.set('limit', String(options.limit));
  }
  const queryString = query.toString();
  const suffix = queryString === '' ? '' : `?${queryString}`;
  const res = await fetchBackendUrl(
    `/v1/organizations/${encodeURIComponent(orgId)}/external-agents${suffix}`,
    {
      method: 'GET',
      headers: { Accept: 'application/json' },
    },
  );
  return parseJson(res, isOrganizationAgentConnectionsResult);
}

/** Remove this organization from one member's external-agent connection. */
export async function removeOrganizationFromAgentConnection(
  orgId: string,
  connectionId: string,
  expectedRevision: number,
): Promise<RemoveOrganizationFromAgentConnectionResult> {
  const res = await fetchBackendUrl(
    `/v1/organizations/${encodeURIComponent(orgId)}/external-agents/${encodeURIComponent(connectionId)}/remove`,
    {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ expectedRevision }),
    },
  );
  return parseJson(res, isRemoveOrganizationFromAgentConnectionResult);
}
