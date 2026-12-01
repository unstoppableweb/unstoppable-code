import { prisma } from '@/lib/prisma';
import { loggerFor } from '@/lib/logger';
import { MCP_POLICY_CATALOG } from '@/lib/mcp-server/catalog';
import { boundedExternalAgentName } from '@/lib/mcp-server/sender-name';
import { sendExternalAgentNotice } from '../external-agents/notices';
import type {
  ConsentDecision,
  ValidatedAuthorizationRequest,
} from './authorization-contract';
import { baselinePolicy } from './connection-policy';
import {
  createAgentConnection,
  OrganizationInclusionRefusal,
} from './connections';
import { type ConnectionPolicy, type HostedMcpServer } from './contract';
import { issueAuthorizationCode } from './authorization-codes';
import { grantedScopes } from './scopes';

const DAY_MS = 24 * 60 * 60 * 1000;
const log = loggerFor('oauth-server/consent-approval');

type ApprovalError = 'invalid_policy' | 'conflict';

class ApprovalStoreFailure extends Error {
  constructor(readonly code: ApprovalError) {
    super(code);
  }
}

export function policyFromConsent(
  server: HostedMcpServer,
  decision: ConsentDecision,
  now: Date,
): ConnectionPolicy {
  const baseline = baselinePolicy(server);
  const expiresAt =
    decision.durationDays === null
      ? null
      : new Date(now.getTime() + decision.durationDays * DAY_MS).toISOString();

  // Preserve foreign groups so the policy validator can reject them.
  const groups: ConnectionPolicy['groups'] = {
    account: 'read',
    ...decision.groups,
  };

  return {
    ...baseline,
    groups,
    // The decision lists every disabled tool: presets enable the four
    // baseline-disabled account reads, so the baseline list is not merged in.
    tools: {
      disabled: [...new Set(decision.disabledTools)],
      enabledDefaultOff: [...decision.enabledDefaultOff],
    },
    organizations: {
      mode: decision.organizations.mode,
      organizationIds: [...decision.organizations.organizationIds],
      overrides: [],
    },
    hosts: {
      managed: decision.hosts.managed,
      connected: {
        mode: decision.hosts.connected.mode,
        remoteIds: [...decision.hosts.connected.remoteIds],
      },
      exposeNames: decision.hosts.exposeNames,
    },
    duration: { expiresAt },
    ...(decision.textContentCompatibility === undefined
      ? {}
      : { textContentCompatibility: decision.textContentCompatibility }),
  };
}

function redirectLocation(
  request: ValidatedAuthorizationRequest,
  parameters: { code?: string; error?: string },
): string {
  const location = new URL(request.redirectUri);
  if (parameters.code !== undefined) {
    location.searchParams.set('code', parameters.code);
  }
  if (parameters.error !== undefined) {
    location.searchParams.set('error', parameters.error);
  }
  if (request.state !== null) location.searchParams.set('state', request.state);
  location.searchParams.set('iss', request.identity.issuer.issuerUrl);
  return location.toString();
}

export async function approveAuthorization(input: {
  user: { id: number; externalId: string };
  request: ValidatedAuthorizationRequest;
  decision: ConsentDecision;
  /** The person's own name for the connection; null for none. */
  label: string | null;
  remoteControlEnabled: boolean;
  now?: Date;
}): Promise<
  { ok: true; location: string } | { ok: false; error: ApprovalError }
> {
  const now = input.now ?? new Date();
  const connectedHostsRequested =
    input.decision.hosts.connected.mode === 'all' ||
    input.decision.hosts.connected.remoteIds.length > 0;
  if (!input.remoteControlEnabled && connectedHostsRequested) {
    return { ok: false, error: 'invalid_policy' };
  }

  const policy = policyFromConsent(input.request.server, input.decision, now);
  try {
    const approval = await prisma.$transaction(async (tx) => {
      const connection = await createAgentConnection(tx, {
        userId: input.user.id,
        oauthClientId: input.request.client.oauthClientId,
        brand: input.request.identity.brand,
        server: input.request.server,
        resourceUrl: input.request.resource,
        issuerUrl: input.request.identity.issuer.issuerUrl,
        clientName: input.request.client.displayName,
        label: input.label,
        verified: input.request.trust.verified,
        redirectUri: input.request.redirectUri,
        metadataDocumentHost: input.request.trust.metadataDocumentHost,
        policy,
        catalog: MCP_POLICY_CATALOG,
        audit: {
          userExternalId: input.user.externalId,
          clientId: input.request.client.clientId,
        },
        now,
      });
      if (!connection.ok) {
        throw new ApprovalStoreFailure(
          connection.error === 'invalid_policy' ? 'invalid_policy' : 'conflict',
        );
      }

      const issued = await issueAuthorizationCode(tx, {
        connection: connection.value,
        codeChallenge: input.request.codeChallenge,
        grantedScopes: grantedScopes(policy, input.request.server),
        now,
      });
      if (!issued.ok) {
        throw new ApprovalStoreFailure(
          issued.error === 'invalid_policy' ? 'invalid_policy' : 'conflict',
        );
      }
      return {
        location: redirectLocation(input.request, { code: issued.value.code }),
        connectionId: connection.value.externalId,
        revision: connection.value.revision,
      };
    });

    try {
      await sendExternalAgentNotice({
        kind: 'connected',
        userId: input.user.id,
        connectionId: approval.connectionId,
        revision: approval.revision,
        clientName: boundedExternalAgentName({
          clientName: input.request.client.displayName,
          label: input.label,
        }),
        server: input.request.server,
        brand: input.request.identity.brand,
      });
    } catch {
      log.warn('External agent connected notice failed', {
        noticeKind: 'connected',
        server: input.request.server,
        deliveryStatus: 'failed',
      });
    }

    return { ok: true, location: approval.location };
  } catch (error) {
    if (error instanceof OrganizationInclusionRefusal) {
      return { ok: false, error: error.code };
    }
    return {
      ok: false,
      error: error instanceof ApprovalStoreFailure ? error.code : 'conflict',
    };
  }
}

export function denyAuthorizationLocation(
  request: ValidatedAuthorizationRequest,
): string {
  return redirectLocation(request, { error: 'access_denied' });
}
