import type { IssueTrackerConnection } from '@canopy/protocol/canopy-core';
import type { McpAccountSelectionRef } from '@canopy/protocol/mcp-servers';
import type { ChatTabPluginSelections } from '@canopy/protocol/plugins/selections';
import type { WorkspacePlanDetectionConfig } from '@canopy/protocol/plan-detection';
import type { ScriptOverrides } from '@canopy/protocol/scripts';
import type { ProjectStartPage } from '@canopy/protocol/start-page';
import type {
  CoworkWorkspaceSettings,
  HookOverrides,
} from '../../workspace/workspace-config-types';
import type { W5ExpectedRevisionCheck } from '../boundary-operation';
import type {
  W5CommitRunner,
  W5CompositionPaths,
} from '../composition-operation';
import type { W5SingleDecisionBindings } from '../single-decision-operation';
import type { W5StorageTarget } from '../storage-target';

export type W5SidebarSortMode = 'last-updated' | 'manual';

export interface W5ManifestRepositoryView {
  id: string;
  name: string;
  repoPath: string;
  source?: 'local' | 'manifest';
  manifestUrl?: string;
  scripts?: ScriptOverrides;
  hooks?: HookOverrides;
}

export interface W5WorkspaceManifestView {
  type: 'single-repo' | 'multi-repo' | 'cowork';
  repos: readonly W5ManifestRepositoryView[];
  scripts?: ScriptOverrides;
  hooks?: HookOverrides;
  privateMemoryManagedBy?: 'organization';
  owner?: { readonly type?: string; readonly organizationId?: string };
  repoPath?: string;
  sourceRepoPath?: string;
  temporary?: boolean;
  autoArchiveDays?: number | null;
  cowork?: CoworkWorkspaceSettings;
  rawCowork?: Readonly<Record<string, unknown>>;
}

export interface W5WorkspaceManifestChange {
  itemSortMode?: W5SidebarSortMode;
  alwaysShow?: boolean;
  startPage?: ProjectStartPage | null;
  issueTracker?: IssueTrackerConnection;
  scripts?: ScriptOverrides;
  hooks?: HookOverrides;
  planDetection?: WorkspacePlanDetectionConfig;
  privateMemory?: boolean;
  repos?: W5ManifestRepositoryView[];
  archiveRetentionDays?: number | null;
  autoArchiveDays?: number | null;
  autoArchiveDeleteBranch?: boolean;
  cowork?: CoworkWorkspaceSettings;
  defaultPluginSelections?: ChatTabPluginSelections;
}

export interface W5ManifestEditRead {
  authority: 'ok' | 'absent';
  memoryMalformed: boolean;
}

export interface W5ManifestEdit<T> {
  result: T;
  change?: W5WorkspaceManifestChange;
}

export type W5ManifestEditOutcome<T> =
  | { status: 'edited'; result: T }
  | { status: 'unreadable'; message: string };

export interface W5WorkspaceManifestEditor {
  readAuthority(workspaceId: string): Promise<'ok' | 'absent' | 'unreadable'>;
  edit<T>(
    workspaceId: string,
    apply: (
      view: W5WorkspaceManifestView,
      read: W5ManifestEditRead,
    ) => W5ManifestEdit<T> | Promise<W5ManifestEdit<T>>,
  ): Promise<W5ManifestEditOutcome<T>>;
}

export interface W5WorkspaceCommandHost<Source extends string> {
  decision: W5SingleDecisionBindings<Source>;
  checkExpectedRevision: W5ExpectedRevisionCheck;
  withCommit: W5CommitRunner;
  paths: W5CompositionPaths;
  validateId: (value: unknown, label: string) => asserts value is string;
}

export interface W5AccountMcpRefMapper {
  mapRefs(refs: readonly McpAccountSelectionRef[]): McpAccountSelectionRef[];
}

export interface W5AccountMcpRefs {
  load(accountId: string): Promise<W5AccountMcpRefMapper | null>;
}

interface WithMcpServerRefs {
  readonly mcpServerRefs?: readonly McpAccountSelectionRef[];
}

export function hasLegacyAccountMcpRef(
  selections: WithMcpServerRefs | undefined,
): boolean {
  return (selections?.mcpServerRefs ?? []).some(
    (ref) => ref.owner === undefined && ref.serverId.startsWith('account:'),
  );
}

export function withMappedAccountMcpRefs<T extends WithMcpServerRefs>(
  selections: T,
  mapper: W5AccountMcpRefMapper | null,
): T {
  if (mapper === null || !hasLegacyAccountMcpRef(selections)) return selections;
  return {
    ...selections,
    mcpServerRefs: mapper.mapRefs(selections.mcpServerRefs ?? []),
  };
}

export async function loadAccountMcpRefMapper(
  refs: W5AccountMcpRefs | undefined,
  accountId: string | undefined,
  involved: boolean,
): Promise<W5AccountMcpRefMapper | null> {
  const account = accountId?.trim();
  if (!refs || !account || !involved) return null;
  try {
    return await refs.load(account);
  } catch {
    return null;
  }
}

export interface W5WorkspaceCommandStorage {
  index: W5StorageTarget;
  manifest: W5StorageTarget;
}
