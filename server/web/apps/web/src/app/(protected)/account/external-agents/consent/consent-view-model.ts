import 'server-only';

import { EXTERNAL_AGENT_ORGANIZATION_NOT_ALLOWED_REASON } from '@canopy/protocol/external-agents';
import type {
  ConsentGroupId,
  ConsentGroupView,
  ConsentLevel,
  ConsentOrganizationView,
  ConsentViewModel,
} from './consent-types';
import type { DesktopListState } from '@canopy/ui-app/external-agents/external-agents-parts';
import type { ValidatedAuthorizationRequest } from '@/lib/oauth-server/authorization-contract';
import {
  MAX_TOOLS_PER_CONNECTION,
  type ToolAccess,
} from '@/lib/oauth-server/contract';
import { projectExternalAgentAccessGroups } from '@/lib/external-agents/projections';
import { presetGroups } from '@/lib/mcp-server/presets';
import { textContentCompatibilityEnabled } from '@/lib/oauth-server/pre-registered-clients';
import { listOrganizationsForUser } from '@/lib/teams/team-service';

/** A preset never grants destructive access; anything else is dropped. */
function presetLevel(access: ToolAccess | undefined): 'read' | 'write' | null {
  return access === 'read' || access === 'write' ? access : null;
}

function filteredPresets(
  server: ValidatedAuthorizationRequest['server'],
  groups: readonly ConsentGroupView[],
): ConsentViewModel['presets'] {
  const availableGroups = groups.filter(
    (group) => group.unavailableReason === null,
  );
  const readSource = presetGroups(server, 'read');
  const writeSource = presetGroups(server, 'write');
  const read: ConsentViewModel['presets']['read'] = {};
  const write: ConsentViewModel['presets']['write'] = {};

  for (const group of availableGroups) {
    const readLevel = presetLevel(readSource[group.id]);
    if (readLevel !== null) read[group.id] = readLevel;

    const writeLevel = presetLevel(writeSource[group.id]);
    if (writeLevel !== null) write[group.id] = writeLevel;
  }

  return { read, write };
}

function hasGroupScope(
  scope: string,
  groups: readonly ConsentGroupView[],
): boolean {
  const [scopeGroup, scopeAccess] = scope.split(':');
  return (
    scopeAccess !== undefined && groups.some((group) => group.id === scopeGroup)
  );
}

function rankRequestedAccess(scopeAccess: string): number {
  if (scopeAccess === 'read') return 1;
  if (scopeAccess === 'write') return 2;
  if (scopeAccess === 'destructive') return 3;
  return 0;
}

function initialLevelsForRequest(
  request: ValidatedAuthorizationRequest,
  groups: readonly ConsentGroupView[],
  presets: ConsentViewModel['presets'],
): Omit<ConsentViewModel['initial'], 'textContentCompatibility'> {
  const groupScopeRequested = request.requestedScopes.some((scope) =>
    hasGroupScope(scope, groups),
  );
  const levels: Partial<Record<ConsentGroupId, ConsentLevel>> = {};

  if (!groupScopeRequested) {
    for (const group of groups) {
      levels[group.id] = presets.read[group.id] ?? 'off';
    }
    return { preset: 'read', levels };
  }

  const requestedRanks: Partial<Record<ConsentGroupId, number>> = {};
  for (const scope of request.requestedScopes) {
    const [scopeGroup, scopeAccess] = scope.split(':');
    if (scopeAccess === undefined) continue;
    const group = groups.find((candidate) => candidate.id === scopeGroup);
    if (!group) continue;
    const rank = rankRequestedAccess(scopeAccess);
    if (rank > (requestedRanks[group.id] ?? 0)) {
      requestedRanks[group.id] = rank;
    }
  }

  for (const group of groups) {
    if (group.unavailableReason !== null) {
      levels[group.id] = 'off';
      continue;
    }

    const requestedRank = requestedRanks[group.id] ?? 0;
    let level: ConsentLevel = 'off';
    if (requestedRank > 0 || group.minimum === 'read') {
      level = requestedRank >= 2 && group.writable ? 'write' : 'read';
    }
    levels[group.id] = level;
  }

  const matchesPreset = (
    presetLevels: ConsentViewModel['presets']['read'],
  ): boolean =>
    groups.every(
      (group) => levels[group.id] === (presetLevels[group.id] ?? 'off'),
    );

  const preset = matchesPreset(presets.read)
    ? 'read'
    : matchesPreset(presets.write)
      ? 'write'
      : 'custom';

  return { preset, levels };
}

function callbackHost(request: ValidatedAuthorizationRequest): string {
  return new URL(request.redirectUri).host;
}

export function buildConsentViewModel(input: {
  request: ValidatedAuthorizationRequest;
  snapshot: string;
  productName: string;
  signedInAs: string;
  organizations: ConsentOrganizationView[];
  remoteControlEnabled: boolean;
  desktops: DesktopListState;
}): ConsentViewModel {
  const groups = projectExternalAgentAccessGroups(input.request.server);
  const presets = filteredPresets(input.request.server, groups);
  const initial = initialLevelsForRequest(input.request, groups, presets);
  const callback = new URL(input.request.redirectUri);

  return {
    snapshot: input.snapshot,
    server: input.request.server,
    productName: input.productName,
    client: {
      name: input.request.client.displayName,
      verified: input.request.trust.verified,
      from:
        input.request.trust.metadataDocumentHost ?? input.request.client.domain,
      returnsTo: callbackHost(input.request),
      loopback:
        callback.hostname === '127.0.0.1' ||
        callback.hostname.toLowerCase() === 'localhost',
    },
    signedInAs: input.signedInAs,
    groups,
    presets,
    initial: {
      ...initial,
      textContentCompatibility: textContentCompatibilityEnabled(
        undefined,
        input.request.client.clientId,
      ),
    },
    organizations:
      input.request.server === 'account' ? input.organizations : [],
    remoteControlEnabled: input.remoteControlEnabled,
    desktops:
      input.request.server === 'tasks' && input.remoteControlEnabled
        ? input.desktops
        : { status: 'ready', desktops: [] },
    maxTools: MAX_TOOLS_PER_CONNECTION,
  };
}

export function consentOrganizationViews(
  memberships: Awaited<ReturnType<typeof listOrganizationsForUser>>,
  personalOrganizationExternalId: string | null,
  externalAgentAccess: ReadonlyMap<
    string,
    'allowed' | 'read_only' | 'not_allowed'
  >,
): ConsentOrganizationView[] {
  return memberships.map((membership) => ({
    id: membership.id,
    name: membership.name,
    roleLine:
      membership.role === 'OWNER'
        ? 'You are the owner.'
        : membership.role === 'ADMIN'
          ? 'You are an admin.'
          : 'You are a member.',
    personal:
      personalOrganizationExternalId !== null &&
      membership.id === personalOrganizationExternalId,
    unavailableReason:
      membership.id !== personalOrganizationExternalId &&
      externalAgentAccess.get(membership.id) === 'not_allowed'
        ? EXTERNAL_AGENT_ORGANIZATION_NOT_ALLOWED_REASON
        : null,
  }));
}
