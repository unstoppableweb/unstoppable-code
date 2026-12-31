/** CAN-2960 organization projects boundary inventory, desktop only. Paths are
 * repository-relative. Organization projects need the hosted service, so a
 * local-only build keeps them off: main gates on
 * `organizationProjectsAvailable()` (main/local-only/hosted-features.ts) and
 * the renderer on the `orgProjects` client capability. Hosted and self-host
 * builds always have them; the web serves them to every signed-in non-guest
 * account, so it has no entries here.
 */
export type OrgProjectsFlagGateKind =
  /** The module itself evaluates `gate` at runtime. */
  | 'direct'
  /** The module is reachable only through `host`, which evaluates `gate`. */
  | 'host'
  /** Intentionally outside the gate; `reason` records the decision. */
  | 'exception';

export interface OrgProjectsFlagGate {
  readonly ticket: string;
  readonly file: string;
  readonly entryPoint: string;
  readonly gate: string;
  readonly kind: OrgProjectsFlagGateKind;
  /** Repository-relative host module for `kind: 'host'`. */
  readonly host?: string;
  /** Accepted-exception rationale for `kind: 'exception'`. */
  readonly reason?: string;
}

export const ORG_PROJECTS_FLAG_GATES: readonly OrgProjectsFlagGate[] = [
  {
    ticket: 'CAN-2955/2956',
    file: 'apps/desktop-app/src/main/lib/org-project-materialization-deps.ts',
    entryPoint: 'createProductionDeps',
    gate: 'organizationProjectsAvailable',
    kind: 'direct',
  },
  {
    ticket: 'CAN-2955/2956',
    file: 'apps/desktop-app/src/main/deep-link/org-project-deep-link-host.ts',
    entryPoint: 'handleOrgProjectDeepLink',
    gate: 'organizationProjectsAvailable',
    kind: 'direct',
  },
  {
    ticket: 'CAN-2955/2956',
    file: 'apps/desktop-app/src/main/services/org-project-relationship-service.ts',
    entryPoint: 'listOrgProjectRelationships',
    gate: 'organizationProjectsAvailable',
    kind: 'direct',
  },
  {
    ticket: 'CAN-2957',
    file: 'apps/desktop-app/src/main/services/desktop-session-snapshot-service.ts',
    entryPoint: 'buildDesktopSessionSnapshot',
    gate: 'organizationProjectsAvailable',
    kind: 'direct',
  },
  {
    ticket: 'CAN-2959 A',
    file: 'apps/desktop-app/src/main/services/foreign-activity-carryover-service.ts',
    entryPoint: 'ForeignActivityCarryoverService',
    gate: 'organizationProjectsAvailable',
    kind: 'direct',
  },
  {
    ticket: 'CAN-2962 slice 1',
    file: 'apps/desktop-app/src/main/services/resource-context-policy-service.ts',
    entryPoint: 'getResourceContextPolicyService',
    gate: 'organizationProjectsAvailable',
    kind: 'direct',
  },
  {
    ticket: 'CAN-3416',
    file: 'apps/desktop-app/src/main/services/org-project-auto-conversion-host.ts',
    entryPoint: 'startOrgProjectAutoConversion',
    gate: 'organizationProjectsAvailable',
    kind: 'direct',
  },
  {
    ticket: 'CAN-2958',
    file: 'apps/desktop-app/src/main/lib/workspace-context-service.ts',
    entryPoint: 'createWorkspaceContextService',
    gate: 'organizationProjectsAvailable',
    kind: 'direct',
  },
  {
    ticket: 'CAN-2957',
    file: 'apps/desktop-app/src/main/services/org-project-catalog-service.ts',
    entryPoint: 'createOrgProjectCatalogService',
    gate: 'organizationProjectsAvailable',
    kind: 'direct',
  },
  {
    ticket: 'CAN-2960',
    file: 'apps/desktop-app/src/main/ipc/org-projects.ts',
    entryPoint: 'registerOrgProjectsHandlers',
    gate: 'disabledCatalog',
    kind: 'direct',
  },
  {
    ticket: 'CAN-3278/3296',
    file: 'apps/desktop-app/src/main/services/telemetry-sync-service.ts',
    entryPoint: 'TelemetrySyncService',
    gate: 'organizationProjectsAvailable',
    kind: 'host',
    host: 'apps/desktop-app/src/main/lib/workspace-context-service.ts',
  },
  {
    ticket: 'CAN-2958',
    file: 'apps/desktop-app/src/renderer/src/hooks/useCanopyOrgProjectsEnabled.ts',
    entryPoint: 'useCanopyOrgProjectsEnabled',
    gate: 'orgProjects',
    kind: 'direct',
  },
  {
    ticket: 'CAN-2958',
    file: 'apps/desktop-app/src/renderer/src/components/sidebar/useSidebarScopingContext.ts',
    entryPoint: 'getSidebarScopingContext',
    gate: 'orgProjects',
    kind: 'direct',
  },
  {
    ticket: 'CAN-2958',
    file: 'apps/desktop-app/src/renderer/src/hooks/useDesktopWorkspaceContextSwitcher.ts',
    entryPoint: 'useDesktopWorkspaceContextAvailability',
    gate: 'useCanopyOrgProjectsEnabled',
    kind: 'direct',
  },
  {
    ticket: 'CAN-4053',
    file: 'apps/desktop-app/src/renderer/src/components/sidebar/DesktopSidebarContextSwitcher.tsx',
    entryPoint: 'DesktopSidebarContextSwitcher',
    gate: 'useCanopyOrgProjectsEnabled',
    kind: 'host',
    host: 'apps/desktop-app/src/renderer/src/hooks/useDesktopWorkspaceContextSwitcher.ts',
  },
  {
    ticket: 'CAN-2958',
    file: 'apps/desktop-app/src/renderer/src/components/command-palette/CommandPalette.tsx',
    entryPoint: 'CommandPalette',
    gate: 'orgProjects',
    kind: 'direct',
  },
  {
    ticket: 'CAN-2958 / CAN-3155',
    file: 'apps/desktop-app/src/renderer/src/lib/app-actions/dispatcher.ts',
    entryPoint: 'dispatchAppAction',
    gate: 'orgProjects',
    kind: 'direct',
  },
  {
    ticket: 'CAN-3534',
    file: 'apps/desktop-app/src/main/lib/org-member-folder-inspection.ts',
    entryPoint: 'getOrgMemberFolderInspector',
    gate: 'isOrgMemberCodeOperationEligible',
    kind: 'exception',
    reason:
      'Folder inspection classifies both code and cowork folders; the code creation operation checks member eligibility separately.',
  },
  {
    ticket: 'CAN-3534',
    file: 'apps/desktop-app/src/main/lib/org-member-code-create-deps.ts',
    entryPoint: 'getOrgMemberCodeCreator',
    gate: 'isOrgMemberCodeOperationEligible',
    kind: 'direct',
  },
  {
    ticket: 'CAN-3534',
    file: 'apps/desktop-app/src/main/ipc/org-projects.ts',
    entryPoint: 'registerOrgProjectsHandlers',
    gate: 'getOrgMemberCodeEligibility',
    kind: 'direct',
  },
  {
    ticket: 'CAN-3453',
    file: 'apps/desktop-app/src/main/lib/org-cowork-binding-deps.ts',
    entryPoint: 'isOrgCoworkOperationEligible',
    gate: 'organizationProjectsAvailable',
    kind: 'direct',
  },
  {
    ticket: 'CAN-3986',
    file: 'apps/desktop-app/src/main/lib/org-project-move-deps.ts',
    entryPoint: 'getOrgProjectMover',
    gate: 'isOrgCoworkOperationEligible',
    kind: 'host',
    host: 'apps/desktop-app/src/main/lib/org-cowork-binding-deps.ts',
  },
  {
    ticket: 'CAN-3453',
    file: 'apps/desktop-app/src/main/ipc/chat-projects.ts',
    entryPoint: 'registerChatProjectHandlers',
    gate: 'isOrgCoworkOperationEligible',
    kind: 'host',
    host: 'apps/desktop-app/src/main/lib/org-cowork-binding-deps.ts',
  },
  {
    ticket: 'CAN-2958',
    file: 'packages/ui-app/src/code/shell/sidebar-context-actions.ts',
    entryPoint: 'sidebarContextSwitcherAvailable',
    gate: 'orgProjectsEnabled',
    kind: 'direct',
  },
  {
    ticket: 'CAN-3155',
    file: 'apps/desktop-app/src/renderer/src/components/worktree/AddRepoModal.tsx',
    entryPoint: 'AddRepoModal',
    gate: 'useSidebarScopingContext',
    kind: 'direct',
  },
];
