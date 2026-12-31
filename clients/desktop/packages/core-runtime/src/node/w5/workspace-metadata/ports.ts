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

/** A `repos[]` entry as the metadata commands read and write it. */
export interface W5ManifestRepositoryView {
  id: string;
  name: string;
  repoPath: string;
  source?: 'local' | 'manifest';
  manifestUrl?: string;
  scripts?: ScriptOverrides;
  hooks?: HookOverrides;
}

/**
 * The manifest fields the metadata commands decide from. A host may pass a
 * richer object; commands never mutate it.
 */
export interface W5WorkspaceManifestView {
  type: 'single-repo' | 'multi-repo' | 'cowork';
  repos: readonly W5ManifestRepositoryView[];
  scripts?: ScriptOverrides;
  hooks?: HookOverrides;
  privateMemoryManagedBy?: 'organization';
  /** Organization ownership; absent means Personal. */
  owner?: { readonly type?: string; readonly organizationId?: string };
  repoPath?: string;
  sourceRepoPath?: string;
  /** A multi-repo's only. */
  temporary?: boolean;
  /** The stored Auto Delete window: a number or `null` as stored, else absent. */
  autoArchiveDays?: number | null;
  /** Cowork only: normalized Cowork settings block. */
  cowork?: CoworkWorkspaceSettings;
  /** Cowork only: raw `cowork` object as stored, so unknown nested keys survive writes. */
  rawCowork?: Readonly<Record<string, unknown>>;
}

/**
 * The fields one edit replaces. A field present with `undefined` is removed;
 * no command clears `privateMemory` or `repos`. A repository the edit keeps
 * carries the view's other fields, so the host keeps them.
 */
export interface W5WorkspaceManifestChange {
  itemSortMode?: W5SidebarSortMode;
  alwaysShow?: boolean;
  startPage?: ProjectStartPage | null;
  scripts?: ScriptOverrides;
  hooks?: HookOverrides;
  planDetection?: WorkspacePlanDetectionConfig;
  privateMemory?: boolean;
  repos?: W5ManifestRepositoryView[];
  /** Retention (#11); `null` is stored as the explicit clear. */
  archiveRetentionDays?: number | null;
  autoArchiveDays?: number | null;
  autoArchiveDeleteBranch?: boolean;
  /** Cowork settings (#12): replaces `cowork`, preserving unknown nested keys. */
  cowork?: CoworkWorkspaceSettings;
  /** Preset-derived project plugin defaults (#12). */
  defaultPluginSelections?: ChatTabPluginSelections;
}

/** What an edit read inside the manifest write queue. */
export interface W5ManifestEditRead {
  /** `absent`: the view is the default configuration of no stored file. */
  authority: 'ok' | 'absent';
  memoryMalformed: boolean;
}

export interface W5ManifestEdit<T> {
  result: T;
  /** Omitted: nothing is written. */
  change?: W5WorkspaceManifestChange;
}

export type W5ManifestEditOutcome<T> =
  | { status: 'edited'; result: T }
  /** The manifest could not be read, so it was left as it is. */
  | { status: 'unreadable'; message: string };

/**
 * The host's `workspace.json` writer. Plugin-default fields are never part of
 * a change, so a host's chat normalization never runs for these commands.
 */
export interface W5WorkspaceManifestEditor {
  /** The stored manifest's authority, read outside the write queue. */
  readAuthority(workspaceId: string): Promise<'ok' | 'absent' | 'unreadable'>;
  /**
   * One read-modify-write in the workspace's manifest write queue: `apply`
   * decides from that read, and a refusal it throws rejects the edit with
   * nothing written.
   */
  edit<T>(
    workspaceId: string,
    apply: (
      view: W5WorkspaceManifestView,
      read: W5ManifestEditRead,
    ) => W5ManifestEdit<T> | Promise<W5ManifestEdit<T>>,
  ): Promise<W5ManifestEditOutcome<T>>;
}

/** What every metadata command family takes from its host. */
export interface W5WorkspaceCommandHost<Source extends string> {
  decision: W5SingleDecisionBindings<Source>;
  checkExpectedRevision: W5ExpectedRevisionCheck;
  withCommit: W5CommitRunner;
  paths: W5CompositionPaths;
  /** Throws the host's identifier refusal. */
  validateId: (value: unknown, label: string) => asserts value is string;
}

/**
 * Legacy `account:<connectionId>` MCP refs mapped with one read of an
 * account's MCP connection list (CAN-10590): a ref the account still has
 * becomes `{ serverId: serverKey, configId }`, a ref to a deleted connection
 * is dropped, and selections without one are returned as they are.
 */
export interface W5AccountMcpRefMapper {
  mapRefs(refs: readonly McpAccountSelectionRef[]): McpAccountSelectionRef[];
}

/** The host's account MCP list, as a mapper per call (CAN-10590). */
export interface W5AccountMcpRefs {
  /**
   * Null when the list can't be read in time, the account isn't the host's,
   * or the host has no account connections: every ref is then kept. Never
   * throws, and never runs under a commit or manifest lock.
   */
  load(accountId: string): Promise<W5AccountMcpRefMapper | null>;
}

interface WithMcpServerRefs {
  readonly mcpServerRefs?: readonly McpAccountSelectionRef[];
}

/** Whether `selections` holds an unowned legacy `account:` MCP ref. */
export function hasLegacyAccountMcpRef(
  selections: WithMcpServerRefs | undefined,
): boolean {
  return (selections?.mcpServerRefs ?? []).some(
    (ref) => ref.owner === undefined && ref.serverId.startsWith('account:'),
  );
}

/** `selections` with its legacy account refs mapped; unchanged without one. */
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

/**
 * The mapper for one call: none without the account the caller names or a
 * host list, or when nothing holds a legacy ref (no list read).
 */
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

/** The host's writer principals for the files the commands write. */
export interface W5WorkspaceCommandStorage {
  index: W5StorageTarget;
  manifest: W5StorageTarget;
}
