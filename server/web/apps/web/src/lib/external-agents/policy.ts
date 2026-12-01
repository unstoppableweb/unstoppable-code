import type {
  ExternalAgentAccess,
  ExternalAgentConfirmationChange,
  ExternalAgentServer,
} from '@canopy/protocol/external-agents';
import {
  SERVER_TOOL_GROUPS,
  TOOL_ACCESS,
  TOOL_GROUPS,
  CONFIRMATION_CLASSES,
  type ConnectionPolicy,
  type PolicyToolCatalog,
  type ToolAccess,
  type ToolGroup,
} from '@/lib/oauth-server/contract';
import { expandPolicyTools } from '@/lib/oauth-server/connection-policy';
import { catalogForServer } from '@/lib/mcp-server/catalog';
import { CONFIRMATION_CLASSES_BY_SERVER } from './confirmation-classes';

function accessRank(access: ToolAccess | undefined): number {
  return access === undefined ? 0 : TOOL_ACCESS.indexOf(access) + 1;
}

function contains<T>(values: readonly T[], value: T): boolean {
  return values.some((candidate) => candidate === value);
}

function accountHosts(): ConnectionPolicy['hosts'] {
  return {
    managed: false,
    connected: { mode: 'selected', remoteIds: [] },
    exposeNames: false,
  };
}

function widensConnectedHosts(
  next: ConnectionPolicy['hosts']['connected'],
  current: ConnectionPolicy['hosts']['connected'],
): boolean {
  if (current.mode === 'all') return false;
  if (next.mode === 'all') return true;
  return next.remoteIds.some(
    (remoteId) => !current.remoteIds.includes(remoteId),
  );
}

/**
 * Project only the editable phase-07 fields onto the revision-matched policy.
 * Non-editor settings remain owned by the server, not by the browser payload.
 */
export function replaceExternalAgentPolicy(input: {
  current: ConnectionPolicy;
  server: ExternalAgentServer;
  access: ExternalAgentAccess;
  confirmation?: ExternalAgentConfirmationChange;
  expiresAt: string | null;
  remoteControlEnabled: boolean;
}): ConnectionPolicy | null {
  const { current, server, access } = input;
  // Without Remote Control a person can't add devices, but a selection made
  // earlier must stay editable: the page always sends it back unchanged.
  if (
    server === 'tasks' &&
    !input.remoteControlEnabled &&
    widensConnectedHosts(access.hosts.connected, current.hosts.connected)
  ) {
    return null;
  }

  const groups: ConnectionPolicy['groups'] = { account: 'read' };
  const destructiveGroups = new Set(
    catalogForServer(server)
      .filter((entry) => entry.access === 'destructive')
      .map((entry) => entry.group),
  );

  for (const group of TOOL_GROUPS) {
    if (
      Object.hasOwn(access.groups, group) &&
      !SERVER_TOOL_GROUPS[server].includes(group)
    ) {
      return null;
    }
  }

  for (const group of SERVER_TOOL_GROUPS[server]) {
    const chosen = access.groups[group];
    if (chosen === undefined) continue;
    if (chosen === 'destructive' && !destructiveGroups.has(group)) return null;
    groups[group] = chosen;
  }

  const confirmation = { ...current.confirmation };
  const offeredConfirmationClasses = CONFIRMATION_CLASSES_BY_SERVER[server];
  for (const confirmationClass of Object.keys(input.confirmation ?? {})) {
    if (
      !offeredConfirmationClasses.some(
        (offered) => offered === confirmationClass,
      )
    ) {
      return null;
    }
  }
  confirmation.destructive = 'ask_first';
  for (const confirmationClass of offeredConfirmationClasses) {
    const chosen = input.confirmation?.[confirmationClass];
    if (chosen !== undefined) confirmation[confirmationClass] = chosen;
  }

  if (server === 'tasks' && groups.account !== 'read') return null;

  const organizationGroup = server === 'account' ? 'org' : 'tasks';
  const organizationGroupAccess = groups[organizationGroup];
  const reachableOverrides = current.organizations.overrides.flatMap(
    (override) => {
      const reachable =
        input.access.organizations.mode === 'all' ||
        input.access.organizations.organizationIds.includes(
          override.organizationId,
        );
      if (!reachable || organizationGroupAccess === undefined) return [];
      // A retained override may never exceed its newly lowered group grant.
      return [
        {
          organizationId: override.organizationId,
          access:
            accessRank(override.access) > accessRank(organizationGroupAccess)
              ? organizationGroupAccess
              : override.access,
        },
      ];
    },
  );

  return {
    ...current,
    groups,
    tools: {
      disabled: [...access.disabledTools],
      enabledDefaultOff: [...access.enabledDefaultOff],
    },
    organizations: {
      mode: input.access.organizations.mode,
      organizationIds:
        input.access.organizations.mode === 'all'
          ? []
          : [...input.access.organizations.organizationIds],
      overrides: reachableOverrides,
    },
    hosts:
      server === 'tasks'
        ? {
            managed: access.hosts.managed,
            connected: {
              mode: access.hosts.connected.mode,
              remoteIds:
                access.hosts.connected.mode === 'all'
                  ? []
                  : [...access.hosts.connected.remoteIds],
            },
            exposeNames: access.hosts.exposeNames,
          }
        : accountHosts(),
    confirmation,
    limits: { ...current.limits },
    projects: {
      mode: current.projects.mode,
      targets: current.projects.targets.map((target) => ({ ...target })),
    },
    duration: { expiresAt: input.expiresAt },
  };
}

/**
 * Project the stored editable fields to the access wire shape. Destructive
 * group values are passed through only when this server's catalog contains
 * destructive tools in that group.
 */
export function externalAgentAccessFromPolicy(
  policy: ConnectionPolicy,
  server: ExternalAgentServer,
): ExternalAgentAccess | null {
  const groups: ExternalAgentAccess['groups'] = {};
  const destructiveGroups = new Set(
    catalogForServer(server)
      .filter((entry) => entry.access === 'destructive')
      .map((entry) => entry.group),
  );
  for (const group of TOOL_GROUPS) {
    const access = policy.groups[group];
    if (access === undefined) continue;
    if (
      access !== 'read' &&
      access !== 'write' &&
      (access !== 'destructive' || !destructiveGroups.has(group))
    ) {
      return null;
    }
    groups[group] = access;
  }

  return {
    groups,
    disabledTools: [...policy.tools.disabled],
    enabledDefaultOff: [...policy.tools.enabledDefaultOff],
    organizations: {
      mode: policy.organizations.mode,
      organizationIds: [...policy.organizations.organizationIds],
    },
    hosts: {
      managed: policy.hosts.managed,
      connected: {
        mode: policy.hosts.connected.mode,
        remoteIds: [...policy.hosts.connected.remoteIds],
      },
      exposeNames: policy.hosts.exposeNames,
    },
  };
}

/** Groups whose tools act within the selected organizations. */
const ORGANIZATION_SCOPED_GROUPS: readonly ToolGroup[] = [
  'digests',
  'usage',
  'billing',
  'org',
  'library',
  'work',
  'memory',
  'tasks',
];

function selectionWidens<T>(input: {
  beforeMode: 'all' | 'selected';
  before: readonly T[];
  afterMode: 'all' | 'selected';
  after: readonly T[];
}): boolean {
  if (input.afterMode === 'all') return input.beforeMode === 'selected';
  if (input.beforeMode === 'all') return false;
  return input.after.some((value) => !contains(input.before, value));
}

function organizationAccess(policy: ConnectionPolicy): ToolAccess | undefined {
  return policy.groups.org ?? policy.groups.tasks;
}

function organizationEffectiveRank(
  policy: ConnectionPolicy,
  organizationId: string,
): number {
  const groupAccess = organizationAccess(policy);
  if (groupAccess === undefined) return 0;
  const inScope =
    policy.organizations.mode === 'all' ||
    policy.organizations.organizationIds.includes(organizationId);
  if (!inScope) return 0;
  const override = policy.organizations.overrides.find(
    (candidate) => candidate.organizationId === organizationId,
  );
  return Math.min(
    accessRank(groupAccess),
    accessRank(override?.access ?? groupAccess),
  );
}

function projectKey(
  target: ConnectionPolicy['projects']['targets'][number],
): string {
  return `${target.host}:${target.projectId}`;
}

function decimalGreaterThan(after: string, before: string): boolean {
  const [afterWhole = '0', afterFraction = ''] = after.split('.');
  const [beforeWhole = '0', beforeFraction = ''] = before.split('.');
  if (afterWhole.length !== beforeWhole.length) {
    return afterWhole.length > beforeWhole.length;
  }
  if (afterWhole !== beforeWhole) return afterWhole > beforeWhole;
  const places = Math.max(afterFraction.length, beforeFraction.length);
  return afterFraction.padEnd(places, '0') > beforeFraction.padEnd(places, '0');
}

/** True when the candidate policy grants a broader capability than before. */
export function isExternalAgentAccessWidened(
  before: ConnectionPolicy,
  after: ConnectionPolicy,
  scope: { server: ExternalAgentServer; catalog: PolicyToolCatalog },
): boolean {
  for (const group of TOOL_GROUPS) {
    const beforeAccess = before.groups[group];
    const afterAccess = after.groups[group];
    if (accessRank(afterAccess) > accessRank(beforeAccess)) return true;
  }

  // Compare the tools each policy exposes, not the exception lists: a preset
  // clears the disabled list even when the lower group hides those tools.
  const beforeTools = new Set(
    expandPolicyTools(before, scope.server, scope.catalog),
  );
  if (
    expandPolicyTools(after, scope.server, scope.catalog).some(
      (tool) => !beforeTools.has(tool),
    )
  ) {
    return true;
  }

  // A scope matters only while a group that uses it is granted; changing an
  // unused scope (for example after turning those groups off) widens nothing.
  if (
    ORGANIZATION_SCOPED_GROUPS.some(
      (group) => after.groups[group] !== undefined,
    ) &&
    selectionWidens({
      beforeMode: before.organizations.mode,
      before: before.organizations.organizationIds,
      afterMode: after.organizations.mode,
      after: after.organizations.organizationIds,
    })
  ) {
    return true;
  }
  const organizationIds = new Set([
    ...before.organizations.organizationIds,
    ...after.organizations.organizationIds,
    ...before.organizations.overrides.map(
      (override) => override.organizationId,
    ),
    ...after.organizations.overrides.map((override) => override.organizationId),
  ]);
  for (const organizationId of organizationIds) {
    if (
      organizationEffectiveRank(after, organizationId) >
      organizationEffectiveRank(before, organizationId)
    ) {
      return true;
    }
  }

  if (scope.server === 'tasks' && after.groups.tasks !== undefined) {
    if (!before.hosts.managed && after.hosts.managed) return true;
    if (!before.hosts.exposeNames && after.hosts.exposeNames) return true;
    if (
      selectionWidens({
        beforeMode: before.hosts.connected.mode,
        before: before.hosts.connected.remoteIds,
        afterMode: after.hosts.connected.mode,
        after: after.hosts.connected.remoteIds,
      })
    ) {
      return true;
    }
  }

  if (
    selectionWidens({
      beforeMode: before.projects.mode,
      before: before.projects.targets.map(projectKey),
      afterMode: after.projects.mode,
      after: after.projects.targets.map(projectKey),
    })
  ) {
    return true;
  }

  for (const key of CONFIRMATION_CLASSES) {
    if (
      before.confirmation[key] === 'ask_first' &&
      after.confirmation[key] === 'act'
    ) {
      return true;
    }
  }

  if (
    after.limits.callsPerMinute > before.limits.callsPerMinute ||
    after.limits.tasksPerHour > before.limits.tasksPerHour ||
    after.limits.emailPerHour > before.limits.emailPerHour ||
    after.limits.liveReadsPerMinute > before.limits.liveReadsPerMinute
  ) {
    return true;
  }
  if (
    after.limits.aiCreditCeiling === null &&
    before.limits.aiCreditCeiling !== null
  ) {
    return true;
  }
  if (
    after.limits.aiCreditCeiling !== null &&
    before.limits.aiCreditCeiling !== null &&
    decimalGreaterThan(
      after.limits.aiCreditCeiling,
      before.limits.aiCreditCeiling,
    )
  ) {
    return true;
  }

  const beforeExpiresAt = before.duration.expiresAt;
  const afterExpiresAt = after.duration.expiresAt;
  if (beforeExpiresAt !== null && afterExpiresAt === null) return true;
  if (
    beforeExpiresAt !== null &&
    afterExpiresAt !== null &&
    Date.parse(afterExpiresAt) > Date.parse(beforeExpiresAt)
  ) {
    return true;
  }
  return false;
}
