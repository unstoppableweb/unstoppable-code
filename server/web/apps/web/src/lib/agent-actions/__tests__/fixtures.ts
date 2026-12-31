import type { ConformanceWorld } from '@canopy/agent-actions/conformance';
import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import type { OwnedChat } from '@/lib/cloud/cloud-service';
import type { WebAgentActionHost } from '../host-context';

function apiUser(): CurrentCanopyApiUser {
  return {
    apiKeyId: 1,
    apiKeySource: 'COWORK_SESSION',
    id: 7,
    externalId: 'user-7',
    name: 'Ada',
    email: 'ada@example.com',
    image: null,
    role: 'DEVELOPER',
    status: 'ACTIVE',
    isAnonymous: false,
    isServiceAccount: false,
    organizationIds: [],
    organizationTeamIds: [],
    organizationExternalIds: [],
    organizationTeamExternalIds: [],
    personalOrganizationId: null,
    personalOrganizationExternalId: null,
    sessionToken: {
      tokenHash: 'hash',
      coreSessionId: 'session-1',
      spentCredits: '0',
      ceilingCredits: null,
    },
  };
}

export function ownedChat(overrides: Partial<OwnedChat> = {}): OwnedChat {
  return {
    workspaceId: 'W1',
    workspaceCoreSandboxId: null,
    chatId: 'C1',
    coreAgentSessionId: 'session-1',
    accountId: 'account-1',
    userId: 7,
    ownerIsGuest: false,
    activeCapabilityBundleDigest: null,
    pendingCapabilityBundleDigest: null,
    capabilityBundleStateVersion: 0,
    protocolVersion: 2,
    catalogBrand: 'canopy',
    workspaceOwnerOrganization: null,
    ...overrides,
  };
}

export function webHost(world: ConformanceWorld): WebAgentActionHost {
  return {
    user: apiUser(),
    chat: ownedChat({
      workspaceId: world.current.workspaceId,
      chatId: world.current.chatId,
    }),
    scope: { ...world.current },
    workspaceName: world.workspace.name,
    agentSpawnDepth: world.callerDepth,
    managedDelegation: false,
    brandId: 'canopy',
    brand: world.brand,
  };
}
