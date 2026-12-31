import type { PanelKind } from '@canopy/protocol';
import { PANEL_KINDS, isPanelKind } from '@canopy/protocol';
import type {
  CanopyCapabilities,
  FileSystemAccessLevel,
  PipelineCapability,
} from '../client/capabilities';

export interface CapabilityRequirement {
  readonly localExecution?: true;
  readonly terminalPty?: true;
  readonly voice?: true;
  readonly fileSystemAccess?: Exclude<FileSystemAccessLevel, 'none'>;
  readonly pipelines?: Exclude<PipelineCapability, 'read-only'>;
  readonly settingsScope?: 'full';
  readonly panelLayoutControls?: true;
  readonly nativeWorktreeOpen?: true;
  readonly marketplaceOwnedAutomationShares?: true;
  readonly marketplaceOwnedShares?: true;
  readonly marketplaceSharedCollectionEdit?: true;
  readonly customSkillEdit?: true;
  readonly automations?: true;
  readonly watchers?: true;
  readonly workflowManagement?: true;
  readonly orgProjects?: true;
  readonly ledger?: true;
  readonly itemGrouping?: true;
  readonly costInsights?: true;
  readonly sessionBreakdown?: true;
  readonly claudeModSurface?: true;
}

const FILE_SYSTEM_ACCESS_RANK: Readonly<Record<FileSystemAccessLevel, number>> =
  {
    none: 0,
    read: 1,
    'read-write': 2,
  };

const PIPELINE_CAPABILITY_RANK: Readonly<Record<PipelineCapability, number>> = {
  'read-only': 0,
  'crud-only': 1,
  execute: 2,
};

export function meetsCapabilityRequirement(
  capabilities: CanopyCapabilities,
  requirement: CapabilityRequirement,
): boolean {
  if (requirement.localExecution === true && !capabilities.localExecution) {
    return false;
  }
  if (requirement.terminalPty === true && !capabilities.terminalPty) {
    return false;
  }
  if (requirement.voice === true && !capabilities.voice) {
    return false;
  }
  if (
    requirement.fileSystemAccess !== undefined &&
    FILE_SYSTEM_ACCESS_RANK[capabilities.fileSystemAccess] <
      FILE_SYSTEM_ACCESS_RANK[requirement.fileSystemAccess]
  ) {
    return false;
  }
  if (
    requirement.pipelines !== undefined &&
    PIPELINE_CAPABILITY_RANK[capabilities.pipelines] <
      PIPELINE_CAPABILITY_RANK[requirement.pipelines]
  ) {
    return false;
  }
  if (
    requirement.settingsScope === 'full' &&
    capabilities.settingsScope !== 'full'
  ) {
    return false;
  }
  if (
    requirement.panelLayoutControls === true &&
    capabilities.panelLayoutControls !== true
  ) {
    return false;
  }
  if (
    requirement.nativeWorktreeOpen === true &&
    capabilities.nativeWorktreeOpen !== true
  ) {
    return false;
  }
  if (
    requirement.marketplaceOwnedAutomationShares === true &&
    capabilities.marketplaceOwnedAutomationShares !== true
  ) {
    return false;
  }
  if (
    requirement.marketplaceOwnedShares === true &&
    capabilities.marketplaceOwnedShares !== true
  ) {
    return false;
  }
  if (
    requirement.marketplaceSharedCollectionEdit === true &&
    capabilities.marketplaceSharedCollectionEdit !== true
  ) {
    return false;
  }
  if (
    requirement.customSkillEdit === true &&
    capabilities.customSkillEdit !== true
  ) {
    return false;
  }
  if (requirement.automations === true && capabilities.automations !== true) {
    return false;
  }
  if (requirement.watchers === true && capabilities.watchers !== true) {
    return false;
  }
  if (
    requirement.workflowManagement === true &&
    capabilities.workflowManagement !== true
  ) {
    return false;
  }
  if (requirement.orgProjects === true && capabilities.orgProjects !== true) {
    return false;
  }
  if (requirement.ledger === true && capabilities.ledger !== true) {
    return false;
  }
  if (requirement.itemGrouping === true && capabilities.itemGrouping !== true) {
    return false;
  }
  if (requirement.costInsights === true && capabilities.costInsights !== true) {
    return false;
  }
  if (
    requirement.sessionBreakdown === true &&
    capabilities.sessionBreakdown !== true
  ) {
    return false;
  }
  if (
    requirement.claudeModSurface === true &&
    capabilities.claudeModSurface !== true
  ) {
    return false;
  }
  return true;
}

export const PANEL_CAPABILITY_REQUIREMENTS: Readonly<
  Record<PanelKind, CapabilityRequirement>
> = {
  chat: {},
  'file-diff': { fileSystemAccess: 'read' },
  terminal: { terminalPty: true },
  'activity-section': {},
  'activity-card': {},
  browser: { localExecution: true },
  'change-diagram': { localExecution: true },
  'file-explorer': { fileSystemAccess: 'read' },
  usage: {},
  automations: {},
  'pipeline-execution': { localExecution: true },
  plan: { localExecution: true },
  'plan-diagram': { localExecution: true },
  'chat-visuals': {},
  subagents: {},
  'subagent-chat': {},
  ledger: { ledger: true },
  cost: { costInsights: true },
  'session-breakdown': { costInsights: true, sessionBreakdown: true },
  'new-tab': { localExecution: true },
  'mod-pane': { claudeModSurface: true },
  'bot-work': {},
};

export function isPanelAvailable(
  capabilities: CanopyCapabilities,
  panelKind: string,
): boolean {
  if (!isPanelKind(panelKind)) {
    return false;
  }
  return meetsCapabilityRequirement(
    capabilities,
    PANEL_CAPABILITY_REQUIREMENTS[panelKind],
  );
}

export function getAvailablePanelKinds(
  capabilities: CanopyCapabilities,
): readonly PanelKind[] {
  return PANEL_KINDS.filter((kind): boolean =>
    meetsCapabilityRequirement(
      capabilities,
      PANEL_CAPABILITY_REQUIREMENTS[kind],
    ),
  );
}

export const FEATURE_SURFACES = [
  'voice-dictation',
  'file-editing',
  'pipeline-execution',
  'pipeline-editing',
  'full-settings',
  'panel-layout-controls',
  'native-worktree-open',
  'marketplace-owned-automation-shares',
  'marketplace-owned-shares',
  'marketplace-shared-collection-edit',
  'custom-skill-edit',
  'workflow-schedule',
  'workflow-automations',
  'workflow-watchers',
  'workflow-management',
] as const;

export type FeatureSurface = (typeof FEATURE_SURFACES)[number];

export function isFeatureSurface(value: unknown): value is FeatureSurface {
  return (
    typeof value === 'string' &&
    FEATURE_SURFACES.some((surface) => surface === value)
  );
}

export const FEATURE_CAPABILITY_REQUIREMENTS: Readonly<
  Record<FeatureSurface, CapabilityRequirement>
> = {
  'voice-dictation': { voice: true },
  'file-editing': { fileSystemAccess: 'read-write' },
  'pipeline-execution': { pipelines: 'execute' },
  'pipeline-editing': { pipelines: 'crud-only' },
  'full-settings': { settingsScope: 'full' },
  'panel-layout-controls': { panelLayoutControls: true },
  'native-worktree-open': { nativeWorktreeOpen: true },
  'marketplace-owned-automation-shares': {
    marketplaceOwnedAutomationShares: true,
  },
  'marketplace-owned-shares': { marketplaceOwnedShares: true },
  'marketplace-shared-collection-edit': {
    marketplaceSharedCollectionEdit: true,
  },
  'custom-skill-edit': { customSkillEdit: true },
  'workflow-schedule': { automations: true },
  'workflow-automations': { automations: true },
  'workflow-watchers': { watchers: true },
  'workflow-management': { workflowManagement: true },
};

export function isFeatureSurfaceAvailable(
  capabilities: CanopyCapabilities,
  surface: string,
): boolean {
  if (!isFeatureSurface(surface)) {
    return false;
  }
  return meetsCapabilityRequirement(
    capabilities,
    FEATURE_CAPABILITY_REQUIREMENTS[surface],
  );
}

export function getAvailableFeatureSurfaces(
  capabilities: CanopyCapabilities,
): readonly FeatureSurface[] {
  return FEATURE_SURFACES.filter((surface): boolean =>
    meetsCapabilityRequirement(
      capabilities,
      FEATURE_CAPABILITY_REQUIREMENTS[surface],
    ),
  );
}
