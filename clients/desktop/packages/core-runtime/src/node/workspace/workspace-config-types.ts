import type { AgentModelConfig } from '@canopy/protocol/agent-model-config';
import type { ApprovalMode } from '@canopy/protocol/approval-policy';
import type { ChatModel } from '@canopy/protocol/chat-models';
import type { ConfiguredPromptReference } from '@canopy/protocol/configured-prompt-references';
import type { McpScopeFillsByAccount } from '@canopy/protocol/canopy-core';
import type { CloudProjectBinding } from '@canopy/protocol/memory-sync';
import type { WorkspacePlanDetectionConfig } from '@canopy/protocol/plan-detection';
import type { ShareablePluginRef } from '@canopy/protocol/plugins';
import type {
  ChatTabPluginSelections,
  PluginSelectionTombstones,
} from '@canopy/protocol/plugins/selections';
import type { SidebarSortMode } from '@canopy/protocol/preferences';
import type {
  CommandShellDefinition,
  ScriptOverrides,
} from '@canopy/protocol/scripts';
import type { ProjectStartPage } from '@canopy/protocol/start-page';
import type { ThinkingLevel } from '@canopy/protocol/thinking';
import type { WorkspaceTemplateStarterPrompt } from '@canopy/protocol/workspace-templates';
import type { WorkspaceType } from '@canopy/protocol/workspace-type';
export type { WorkspaceType } from '@canopy/protocol/workspace-type';

/*
 * CAN-8809: a workspace's stored config and the hook actions it carries, as
 * Electron main and the core daemon both normalize them. Moved here from
 * desktop-shared and execution-engine, which re-export them.
 */

/**
 * Local ownership binding of a workspace to an organization project
 * (CAN-2954, plan chapter 03). Absent means Personal. Written by the
 * materialization coordinator when a catalog project is set up on this
 * device; readers only ever stamp it onto sidebar and snapshot rows.
 */
export interface WorkspaceOwnerBinding {
  type: 'organization';
  /** Organization external id (lower-case UUID). */
  organizationId: string;
  /** Tracked workspace (project definition) external id. */
  projectId: string;
  /** Workspace instance external id claimed for this checkout. */
  instanceId: string;
  bindingGeneration: number;
}

/**
 * Durable record of an existing workspace converted between owners
 * (CAN-3415). Written only by the organization-project conversion and its
 * move back in Electron main; absent means the workspace was never converted.
 * `movedBackAt` marks a workspace that was moved back to its previous owner,
 * which automatic conversion (CAN-3416) must never convert again.
 */
export interface WorkspaceOwnershipTransfer {
  version: 1;
  /** The owner before the conversion. Only Personal workspaces convert. */
  previousOwner: { type: 'personal' };
  /** Organization external id (lower-case UUID) the workspace moved to. */
  organizationId: string;
  /** Organization project (tracked workspace) external id. */
  projectId: string;
  convertedAt: string;
  /** Set when the workspace was moved back to `previousOwner`. */
  movedBackAt?: string;
}

export interface CommandHookAction {
  type: 'command';
  command: string;
  shell?: CommandShellDefinition;
  /** Back this command with a writable workspace terminal. */
  interactive?: true;
}

export interface ChatHookAction {
  type: 'chat';
  prompt: string;
  /** Machine-local owner binding captured when the hook is enabled. */
  executionContext?: string;
  /** Machine-local binding stub; never executable or written to canopy.json. */
  localExecutionContextOverlay?: boolean;
  promptReferences?: ConfiguredPromptReference[];
  planMode?: boolean;
  /**
   * Marks the compact, machine-local copy retained during source-control
   * conversion solely to overlay runtime plugin selections onto a matching
   * source-controlled action. Never written to canopy.json.
   */
  localPluginSelectionOverlay?: boolean;
  /**
   * Stable identity for the source-controlled chat action that this local
   * selection overlay augments. Never written to canopy.json.
   */
  localPluginSelectionOverlayKey?: string;
  model?: ChatModel;
  /**
   * Chat model tuning. `speed` supports all three Codex speeds; an absent
   * speed (and absent legacy boolean) inherits the resolved default.
   */
  modelConfig?: AgentModelConfig;
  /** @deprecated Read only; normalized to modelConfig.thinkingLevel. */
  thinking?: ThinkingLevel;
  /** @deprecated Read only; legacy alias read after modelConfig.speed/fastMode. */
  codexFastMode?: boolean;
  /**
   * Approval mode for the chat launched by this hook. Absent falls back to
   * the worktree's resolved default approval mode.
   */
  approvalMode?: ApprovalMode;
  'if-command'?: string;
  /**
   * Optional list of portable plugin refs to inject into the chat created
   * by this hook. Only shareable skill and plugin refs are allowed; bundle
   * refs are rejected by the strict `canopy.json` parser because
   * `canopy.json` is source-controlled and portable.
   */
  plugins?: ShareablePluginRef[];
  /**
   * Full runtime selections for locally persisted hooks. Source-controlled
   * `canopy.json` rejects this field because Collections, installed sources,
   * and MCP configs may resolve machine-local credentials. Use the portable
   * `plugins` list in `canopy.json` instead.
   */
  pluginSelections?: ChatTabPluginSelections;
  /**
   * When `true`, this chat hook may run concurrently with other active chats
   * in the same worktree. When absent or `false`, the hook chat defers
   * (queues) until existing chat turns for that worktree finish. Only the
   * literal `true` value is persisted; absent and `false` values are omitted
   * from normalized JSON so unchecked UI saves do not churn `canopy.json`.
   */
  allowChatConcurrency?: boolean;
  /**
   * When `true`, the chat created by this hook is automatically archived as
   * soon as its agent turn finishes (it may be archived in an unread state).
   * When absent or `false`, the hook chat behaves like any other chat. Only the
   * literal `true` value is persisted; absent and `false` values are omitted
   * from normalized JSON so unchecked UI saves do not churn `canopy.json`.
   */
  autoArchive?: boolean;
}

export type PipelineHookSource = 'bundled' | 'local' | 'project' | 'curated';

export interface PipelineHookAction {
  executionContext?: string;
  /** Machine-local binding stub; never executable or written to canopy.json. */
  localExecutionContextOverlay?: boolean;
  type: 'pipeline';
  /**
   * Identifies which pipeline registry to look the action up against.
   * - `bundled`: `id` references a bundled or stored pipeline id.
   * - `curated`: `id` is the canonical `curated:<key>` catalog identity.
   * - `local`: `id` references a user-created local pipeline id (maps to
   *   `PipelineInfo.source === "user"` internally).
   * - `project`: `id` is a relative YAML path under the target repo's
   *   `.canopy/pipelines/` directory (e.g. `"review.yaml"` or
   *   `"ci/review.yaml"`). At execution time the relative path is converted
   *   to a `pipelineId` via `getProjectPipelineId(relativePath)`.
   */
  source: PipelineHookSource;
  id: string;
  /**
   * Optional pipeline inputs. Keys must be non-empty strings; values must be
   * strings and support `{{CANOPY_...}}` interpolation with the same set of
   * supported variables as chat prompts (see `interpolateHookTemplate`).
   */
  inputs?: Record<string, string>;
  /**
   * Pipeline hooks keep the legacy boolean authoring surface. `speed` is only
   * ever retained for an `ultrafast` request read from shared/persisted data,
   * so it is never dropped or downgraded: {@link pipelineHookUnsupportedSpeedError}
   * rejects it before any pipeline side effect.
   */
  modelConfig?: Pick<AgentModelConfig, 'speed' | 'fastMode'>;
  /** @deprecated Read only; normalized to modelConfig.fastMode. */
  codexFastMode?: boolean;
  /**
   * When `true`, this pipeline hook may run concurrently with other active
   * pipeline executions. When absent or `false`, the hook pipeline defers
   * (queues) until all active pipeline executions finish. Only the literal
   * `true` value is persisted; absent and `false` values are omitted from
   * normalized JSON so unchecked UI saves do not churn `canopy.json`.
   */
  allowPipelineConcurrency?: boolean;
}

export type HookAction =
  | CommandHookAction
  | ChatHookAction
  | PipelineHookAction;

export type HookValue = HookAction[] | null;

export type HookOverrides = Record<string, HookValue>;

export type HookInputMap = Record<string, HookAction[] | null | undefined>;

export interface WorkspaceRepoData {
  id: string;
  name: string;
  repoPath: string;
  source?: 'local' | 'manifest';
  manifestUrl?: string;
  scripts?: ScriptOverrides;
  effectiveScripts?: ScriptOverrides;
  hooks?: HookOverrides;
  effectiveHooks?: HookOverrides;
}

/** Most recent detached organization binding; history never grants access. */
export interface WorkspaceDetachedOwner {
  version: 1;
  owner: WorkspaceOwnerBinding;
  reason: 'organization-access-lost';
  detachedAt: string;
}

export interface WorkspaceConfigFile {
  privateMemory?: boolean;
  privateMemoryManagedBy?: 'organization';
  personalCatalogId?: string;
  /**
   * The workspace's cloud project identity (CAN-5190): one record for
   * Personal and organization projects, valid only under its account. Main
   * owns it: only the cloud project binding writes it, and every other config
   * write keeps what is on disk.
   */
  cloudBinding?: CloudProjectBinding;
  version: 1;
  type: WorkspaceType;
  /** Organization ownership; absent means Personal. */
  owner?: WorkspaceOwnerBinding;
  /**
   * Conversion record (CAN-3415). Like `owner`, only the ownership writer
   * changes it; ordinary config writes keep what is on disk.
   */
  ownershipTransfer?: WorkspaceOwnershipTransfer;
  /** Historical binding only; ordinary config writes preserve it. */
  detachedOwner?: WorkspaceDetachedOwner;
  repoPath?: string;
  repos: WorkspaceRepoData[];
  /** Ordering mode for the workspace's child rows. Missing means recency. */
  itemSortMode?: SidebarSortMode;
  /**
   * General external-directory bridge: absolute path of a user-provided
   * external directory. For cowork workspaces this is the working folder and
   * `.{brand}/` root — absent means the managed home at
   * `workspaces/{id}/home/`. Reserved for single-repo/multi-repo workspaces
   * as a future default chat working directory; not consumed by code-workspace
   * runtime flows today. Normalized/persisted for all workspace types.
   */
  externalPath?: string;
  /**
   * Code workspaces only: the directory holding every worktree checkout.
   * Absent means `worktrees/`. Written once, with the first manifest, and
   * kept by every later write (it is outside `WORKSPACE_MANIFEST_KEYS`); see
   * `@canopy/core-runtime/node/workspace/worktree-checkout-location`.
   */
  worktreeCheckoutRoot?: 'worktrees.noindex';
  /** Cowork only: cowork feature settings. */
  cowork?: CoworkWorkspaceSettings;
  /**
   * Project defaults: inherited live by every chat in the workspace (existing
   * and new) from its next turn, never copied into chats. A chat can turn one
   * off through its own `disabledGlobalPluginSelections` tombstones.
   */
  defaultPluginSelections?: ChatTabPluginSelections;
  /** Client-held identity of this workspace's public template share. */
  sharedTemplateExternalId?: string;
  /** Durable idempotency key for the first public-template publication. */
  sharedTemplatePublicationKey?: string;
  /** Opaque server hash stored verbatim after publish or republish. */
  sharedTemplateContentHash?: string;
  /** Source share identity for a workspace installed from a public template. */
  installedFromTemplateExternalId?: string;
  /** Content hash stamped only after the source template is fully applied. */
  installedFromTemplateContentHash?: string;
  seededFromBlueprintExternalId?: string;
  /**
   * Global default plugins suppressed for every chat in this workspace. See
   * {@link PluginSelectionTombstones}.
   */
  disabledGlobalPluginSelections?: PluginSelectionTombstones;
  /**
   * What "All projects" gave this project (CAN-7661). Only the fill changes
   * it; ordinary config writes keep what is on disk.
   */
  mcpScopeFills?: McpScopeFillsByAccount;
  sourceRepoPath?: string;
  scripts?: ScriptOverrides;
  hooks?: HookOverrides;
  suppressedRepoIds?: string[];
  alwaysShow?: boolean;
  /**
   * Canonical {@link getShareablePluginRefKey} strings the user has dismissed
   * from the source-controlled `canopy.json.plugins` recommendation prompt.
   * Recommendations whose key appears here are silenced for this workspace
   * (the inspector still surfaces them as `optedOut`, but the prompt does not
   * resurface them automatically).
   */
  recommendedPluginOptOutKeys?: string[];
  /**
   * Mirrors {@link MultiRepoWorkspaceData.temporary} on the persisted config
   * file. Only valid on multi-repo workspaces — single-repo configs must
   * never persist this flag. Missing means `false`; the persistence layer
   * is responsible for normalizing on read/write.
   */
  temporary?: boolean;
  temporarySourceWorkspaceIds?: string[];
  temporaryRepoIdentityKeys?: string[];
  planDetection?: WorkspacePlanDetectionConfig;
  /** Deletion retention for future container deletions; legacy null uses the default. */
  archiveRetentionDays?: number | null;
  /** Inactivity window for Auto Delete; null/absent disables it. */
  autoArchiveDays?: number | null;
  /** Code workspaces only: delete local branches during Auto Delete. */
  autoArchiveDeleteBranch?: boolean;
  /** Code projects only. Undefined inherits source; null explicitly disables it. */
  startPage?: ProjectStartPage | null;
}

export interface StandaloneProjectPreset {
  id: string;
  name: string;
  pluginSelections: ChatTabPluginSelections;
}

/**
 * Cowork-specific settings persisted on `workspace.json` for
 * `type: 'cowork'` workspaces. Mirrors the legacy `StandaloneProjectFile`
 * fields that survive the cowork→workspace migration; `name`/`color` live on
 * the workspace index entry instead. Reads stay lenient: legacy keys such as
 * `projectPinnedContext`, `ui`, and `searchIndexingEnabled` may still exist
 * in persisted files and are ignored.
 */
export interface CoworkWorkspaceSettings {
  createdAt?: string;
  description?: string;
  defaultModel?: string;
  defaultPresetId?: string;
  presets?: StandaloneProjectPreset[];
  archiveRetentionDays?: number | null;
  autoArchiveDays?: number | null;
  /** Composer suggestion chips. Absent uses the generic pool; [] disables it. */
  starterPrompts?: WorkspaceTemplateStarterPrompt[];
  startPage?: ProjectStartPage;
}
