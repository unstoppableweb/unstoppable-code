import { z } from 'zod';
import { SelectionRefOwnerSchema } from '../../../plugins/selection-ref-owner';
import { isSafePortableRelativePath } from '../../../safe-relative-path';
import { CanopyRequestMetadataSchema } from '../../common';
import { isHostAbsolutePath } from './host-paths';
import { CoreWorkspaceCloudSettingsSchema } from './reads';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyJsonValueSchema,
  CanopyKeyedRetryDirectiveSchema,
} from '../../errors';
import { boundedRecord } from '../../bounded-record';

/*
 * The guarded W5 settings commands (CAN-5524, W7b-1a): the Zod of the
 * cataloged `core.workspace.hooks.update` and `core.worktree.hooks.setPaused`
 * pages, of `core.workspace.plugins.update`, `.retention.update` and
 * `.cowork.update`, and of CAN-5527's `core.worktree.reorder` page. Their typed
 * in-process boundaries stay in Electron main (W5d2); only the desktop's
 * in-process dispatcher serves these definitions (W7b-1b, W7b-1c), so, like
 * the web-only registries, they stay out of CORE_INSTRUCTION_DEFINITIONS,
 * whose daemon dispatcher requires a handler for every definition. The web
 * core never serves them: they edit host-local W5 files.
 */

/** The workspace, worktree and repository id charset (`validateId`). */
const slug = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[a-z0-9][a-z0-9-]*$/);
const revision = z.number().int().nonnegative();
const keyedMeta = CanopyRequestMetadataSchema.extend({
  idempotencyKey: z.string().min(1).max(512),
});
/** A closed, additive success result: clients ignore unknown fields. */
const openResult = <Shape extends z.ZodRawShape>(
  shape: Shape,
): z.ZodObject<Shape, z.core.$catchall<typeof CanopyJsonValueSchema>> =>
  z.object(shape).catchall(CanopyJsonValueSchema);

// Every keyed operation's retry codes (the scripts page's vocabulary).
const WORKSPACE_KEYED_CODES = [
  'core.workspace.idempotencyKeyReused',
  'core.workspace.requestInProgress',
  'core.workspace.recoveryRequired',
  'core.workspace.outcomeExpired',
] as const;
const WORKTREE_KEYED_CODES = [
  'core.worktree.idempotencyKeyReused',
  'core.worktree.requestInProgress',
  'core.worktree.recoveryRequired',
  'core.worktree.outcomeExpired',
] as const;

// --- core.workspace.hooks.update (#7) --------------------------------------

const hookAction = z.union([
  z.strictObject({
    type: z.literal('command'),
    command: z.string(),
    shell: z
      .strictObject({
        windows: z.enum(['cmd', 'powershell', 'bash']).optional(),
        mac: z.enum(['zsh', 'bash']).optional(),
        linux: z.enum(['bash', 'zsh']).optional(),
      })
      .optional(),
    interactive: z.literal(true).optional(),
  }),
  // Chat and pipeline actions keep their persisted fields open (CAN-4413).
  z
    .object({ type: z.literal('chat'), prompt: z.string() })
    .catchall(CanopyJsonValueSchema),
  z
    .object({
      type: z.literal('pipeline'),
      source: z.enum(['bundled', 'local', 'project', 'curated']),
      id: z.string().min(1),
    })
    .catchall(CanopyJsonValueSchema),
]);
/** The most repositories, hook keys or repository changes one request may name (CAN-9223). */
export const CORE_WORKSPACE_REPOSITORY_LIST_MAX_ITEMS = 256;
/** The most actions one hook event may hold (CAN-9223). */
export const CORE_WORKSPACE_HOOK_ACTIONS_MAX_ITEMS = 64;
/** The most dev server patterns one script may hold (CAN-9223). */
export const CORE_WORKSPACE_DEV_SERVER_PATTERNS_MAX_ITEMS = 8;
/** The most destructive items one composition split may approve (CAN-9223). */
export const CORE_WORKSPACE_DESTRUCTIVE_APPROVALS_MAX_ITEMS = 1_000;
/** The most hooks one hook map may set (CAN-9223). */
export const CORE_WORKSPACE_HOOK_MAP_MAX_ENTRIES = 256;
/** The most scripts or commands one script map may set (CAN-9223). */
export const CORE_WORKSPACE_SCRIPT_MAP_MAX_ENTRIES = 256;

const hookMap = boundedRecord(
  z.record(
    // The catalog's propertyNames carries bounds and no type.
    z.string().min(1).max(512).meta({ type: undefined }),
    z.array(hookAction).max(CORE_WORKSPACE_HOOK_ACTIONS_MAX_ITEMS).nullable(),
  ),
  CORE_WORKSPACE_HOOK_MAP_MAX_ENTRIES,
);

export const CoreWorkspaceHooksUpdateParamsSchema = z.strictObject({
  workspaceId: slug,
  expectedRevision: revision.optional(),
  change: z.union([
    z.strictObject({ kind: z.literal('replace'), hooks: hookMap.optional() }),
    z.strictObject({
      kind: z.literal('repositories'),
      repos: z
        .array(z.strictObject({ repoId: slug, hooks: hookMap.optional() }))
        .max(CORE_WORKSPACE_REPOSITORY_LIST_MAX_ITEMS),
    }),
  ]),
  _meta: keyedMeta,
});
export type CoreWorkspaceHooksUpdateParams = z.output<
  typeof CoreWorkspaceHooksUpdateParamsSchema
>;

/** Version 1 returns no fields; the keyed outcome is null. */
export const CoreWorkspaceHooksUpdateResultSchema = openResult({});
export type CoreWorkspaceHooksUpdateResult = z.output<
  typeof CoreWorkspaceHooksUpdateResultSchema
>;

export const CoreWorkspaceHooksUpdateErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z
      .enum([
        'core.workspace.readOnly',
        'core.workspace.configurationUnavailable',
        'core.workspace.repositoryNotFound',
        'core.workspace.revisionConflict',
        ...WORKSPACE_KEYED_CODES,
      ])
      .optional(),
    retry: CanopyKeyedRetryDirectiveSchema,
  });

// --- core.workspace.plugins.update (#9) ------------------------------------

/** The most entries one plugin selection list may hold (CAN-9223). */
export const CORE_WORKSPACE_PLUGIN_SELECTION_MAX_ITEMS = 1_000;

const ref = <Shape extends z.ZodRawShape>(
  shape: Shape,
): z.ZodArray<z.ZodObject<Shape, z.core.$strict>> =>
  z.array(z.strictObject(shape)).max(CORE_WORKSPACE_PLUGIN_SELECTION_MAX_ITEMS);

/**
 * Plugin selections in their persisted shape (`ChatTabPluginSelections`)
 * without the legacy `bundleIds` alias. The host normalizes entries as it does
 * in process (`normalizePluginSelections`).
 */
export const CoreWorkspacePluginSelectionsSchema = z.strictObject({
  collectionIds: z
    .array(z.string())
    .max(CORE_WORKSPACE_PLUGIN_SELECTION_MAX_ITEMS),
  skillRefs: ref({
    sourceId: z.string(),
    skillName: z.string(),
    owner: SelectionRefOwnerSchema.optional(),
  }),
  pluginRefs: ref({
    marketplaceId: z.string(),
    pluginName: z.string(),
    owner: SelectionRefOwnerSchema.optional(),
  }),
  mcpServerRefs: ref({
    serverId: z.string(),
    configId: z.string(),
    owner: SelectionRefOwnerSchema.optional(),
  }).optional(),
  mcpHttpAuthPreferences: z
    .array(
      z.strictObject({
        target: z.union([
          z.strictObject({
            kind: z.literal('standalone'),
            serverId: z.string(),
            configId: z.string(),
          }),
          z.strictObject({
            kind: z.literal('plugin'),
            marketplaceId: z.string(),
            pluginName: z.string(),
            serverName: z.string(),
          }),
        ]),
        handler: z.enum(['canopy', 'provider', 'account']),
      }),
    )
    .max(CORE_WORKSPACE_PLUGIN_SELECTION_MAX_ITEMS)
    .optional(),
  unresolvedCapabilities: z
    .array(
      z.strictObject({
        kind: z.enum(['plugin', 'mcp', 'skill']),
        sourceId: z.string().min(1).max(256),
        catalogId: z.string().min(1).max(256),
        name: z.string().min(1).max(256),
      }),
    )
    .max(200)
    .optional(),
});
export type CoreWorkspacePluginSelections = z.output<
  typeof CoreWorkspacePluginSelectionsSchema
>;

// A connector id as saved selections keep it: they trim ids, so one with
// outer whitespace would miss the stored ref it names.
export const CoreWorkspaceMcpRefIdSchema = z
  .string()
  .min(1)
  .max(256)
  .regex(/^\S(?:[\s\S]*\S)?$/);

export const CoreWorkspaceMcpAccountRefSchema = z.strictObject({
  // Saved selections drop a server id that is a path segment, and resolve
  // a legacy `account:` alias to another id the guard wouldn't match.
  serverId: CoreWorkspaceMcpRefIdSchema.regex(/^[^/\\\0]*$/)
    .refine((id) => id !== '.' && id !== '..')
    .refine((id) => !id.startsWith('account:')),
  configId: CoreWorkspaceMcpRefIdSchema,
});

/**
 * The schema revision a core advertises for `core.workspace.plugins.update`
 * when it serves the guarded `addMcpAccount` change for its workspaces
 * (CAN-8460). The request and result are unchanged; a client offers Use here
 * only where the core advertises it, so an older core keeps the account
 * opening instead of refusing the add.
 */
export const CORE_WORKSPACE_PLUGINS_UPDATE_ADD_MCP_ACCOUNT_REVISION = 2;

/**
 * Schema revision 3 of `core.workspace.plugins.update` (CAN-10590): no wire
 * change. A core advertising it resolves legacy `account:<connectionId>` MCP
 * refs itself, from its own account MCP list, for a call whose
 * `_meta.expectedCloudAccountId` names the account: a `setDefaults` selection
 * and the stored defaults an `addMcpAccount` decides on. A ref the account
 * still has is mapped, a ref to a deleted connection is dropped, and every
 * ref is kept when the list is unavailable. A call without the key is
 * decided as before. Only the desktop daemon advertises it, and it serves
 * `addMcpAccount` only through its own recommended connector use-here, not
 * on this wire: the number follows the web core's revision 2 without
 * implying that add, so a client must not offer Use here on it.
 */
export const CORE_WORKSPACE_PLUGINS_UPDATE_ACCOUNT_MCP_REFS_REVISION = 3;

export const CoreWorkspacePluginsUpdateParamsSchema = z.strictObject({
  workspaceId: slug,
  expectedRevision: revision.optional(),
  change: z.union([
    z.strictObject({
      kind: z.literal('setDefaults'),
      // Null clears the defaults, and the defaults revision guards the write
      // as REST's PATCH does (CAN-6114); desktop refuses both.
      defaultPluginSelections: CoreWorkspacePluginSelectionsSchema.nullable(),
      expectedDefaultPluginSelectionsRevision: z
        .number()
        .int()
        .min(0)
        .optional(),
    }),
    z.strictObject({
      kind: z.literal('selectRecommended'),
      selections: z
        .array(
          z.union([
            z.strictObject({
              kind: z.literal('skill'),
              sourceId: z.string(),
              skillName: z.string(),
            }),
            z.strictObject({
              kind: z.literal('plugin'),
              marketplaceId: z.string(),
              pluginName: z.string(),
            }),
          ]),
        )
        .max(CORE_WORKSPACE_PLUGIN_SELECTION_MAX_ITEMS),
      optOutKeys: z
        .array(z.string())
        .max(CORE_WORKSPACE_PLUGIN_SELECTION_MAX_ITEMS),
      clearOptOutKeys: z
        .array(z.string())
        .max(CORE_WORKSPACE_PLUGIN_SELECTION_MAX_ITEMS),
    }),
    // Adds one of the person's own accounts of a connector to the defaults
    // and drops their other accounts of it (CAN-6229), never an
    // organization's connection. With `onlyIfNoneSelected`, a workspace whose
    // defaults already pick one of their accounts of the server is skipped,
    // checked inside the write (CAN-8460). Desktop serves it; the web core
    // answers it as unsupported until cloud workspaces take it.
    z.strictObject({
      kind: z.literal('addMcpAccount'),
      ref: CoreWorkspaceMcpAccountRefSchema,
      replaceConfigIds: z.array(CoreWorkspaceMcpRefIdSchema).max(64),
      onlyIfNoneSelected: z.boolean(),
      // The owner the caller read the recommendation for: a workspace bound
      // to another owner since is skipped, checked inside the write. A
      // tracked organization project names its project; a cloud workspace,
      // owned by the organization without being one of its projects, names
      // the organization only.
      expectedOwner: z
        .strictObject({
          organizationId: z.string().min(1).max(256).regex(/\S/),
          projectId: z.string().min(1).max(256).regex(/\S/).optional(),
        })
        .optional(),
    }),
  ]),
  _meta: keyedMeta,
});
export type CoreWorkspacePluginsUpdateParams = z.output<
  typeof CoreWorkspacePluginsUpdateParamsSchema
>;

export const CoreWorkspacePluginsUpdateResultSchema = openResult({
  workspaceId: slug,
  written: z.boolean(),
  defaultPluginSelections: CoreWorkspacePluginSelectionsSchema.optional(),
  recommendedPluginOptOutKeys: z.array(z.string()).optional(),
  // An `addMcpAccount` found an account of the server already selected
  // (with `onlyIfNoneSelected`)
  // or a workspace no longer bound to `expectedOwner`, and wrote nothing.
  // or an older account choice it couldn't resolve (`unresolvedSelection`).
  skipped: z
    .enum(['alreadySelected', 'ownerChanged', 'unresolvedSelection'])
    .optional(),
  // A cloud save's retried host-port sync failed (CAN-6114); desktop never sets it.
  warnings: z.array(z.string()).optional(),
});
export type CoreWorkspacePluginsUpdateResult = z.output<
  typeof CoreWorkspacePluginsUpdateResultSchema
>;

export const CoreWorkspacePluginsUpdateErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z
      .enum([
        'core.workspace.notFound',
        'core.workspace.configurationUnavailable',
        'core.workspace.revisionConflict',
        ...WORKSPACE_KEYED_CODES,
      ])
      .optional(),
    retry: CanopyKeyedRetryDirectiveSchema,
  });

// --- core.workspace.retention.update (#11) ---------------------------------

/** `MAX_ARCHIVE_RETENTION_DAYS` in `@canopy/protocol/archive-retention`. */
const MAX_RETENTION_DAYS = 36_500;
const days = (minimum: number): z.ZodNullable<z.ZodNumber> =>
  z.number().int().min(minimum).max(MAX_RETENTION_DAYS).nullable();

export const CoreWorkspaceRetentionUpdateParamsSchema = z.strictObject({
  workspaceId: slug,
  expectedRevision: revision.optional(),
  patch: z.strictObject({
    archiveRetentionDays: days(0),
    autoArchiveDays: days(1).optional(),
    autoArchiveDeleteBranch: z.boolean().optional(),
  }),
  _meta: keyedMeta,
});
export type CoreWorkspaceRetentionUpdateParams = z.output<
  typeof CoreWorkspaceRetentionUpdateParamsSchema
>;

export const CoreWorkspaceRetentionUpdateResultSchema = openResult({
  workspaceId: slug,
  activityBaselineRecorded: z.boolean(),
});
export type CoreWorkspaceRetentionUpdateResult = z.output<
  typeof CoreWorkspaceRetentionUpdateResultSchema
>;

export const CoreWorkspaceRetentionUpdateErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z
      .enum([
        'core.workspace.notFound',
        'core.workspace.configurationUnavailable',
        'core.workspace.invalidState',
        'core.workspace.revisionConflict',
        ...WORKSPACE_KEYED_CODES,
      ])
      .optional(),
    retry: CanopyKeyedRetryDirectiveSchema,
  });

// --- core.workspace.cowork.update (#12, A28′(a)) ---------------------------

/** `MAX_WORKSPACE_TEMPLATE_STARTER_PROMPTS` and its id and text bounds. */
const starterPrompts = z
  .array(
    z.strictObject({
      id: z.string().min(1).max(128).regex(/\S/),
      text: z.string().min(1).max(2_000).regex(/\S/),
    }),
  )
  .max(15)
  .refine(
    (prompts) => new Set(prompts.map(({ id }) => id)).size === prompts.length,
    'Duplicate starter prompt id',
  );

/**
 * `isProjectStartPage`'s file path rule, which takes a blank name
 * (`blank`, CAN-9913) or not. The pattern publishes the rule in the page's
 * JSON Schema; the refinement keeps the host's validator authoritative.
 */
const startPagePath = (blank: boolean): z.ZodString =>
  z
    .string()
    .min(1)
    .max(4096)
    .regex(
      new RegExp(
        `^${blank ? '' : String.raw`(?=[\s\S]*\S)`}${String.raw`(?![A-Za-z]:)(?!\.\.?(?:\/|$))(?![\s\S]*\/\.\.?(?:\/|$))[^/\\]+(?:\/[^/\\]+)*$`}`,
      ),
    )
    .refine(isSafePortableRelativePath, 'Not a safe relative path');

type WireStartPage =
  | { kind: 'file'; repoId?: string; path: string }
  | { kind: 'url'; url: string }
  | null;
/** A start page; a null clears it. Cowork's takes what the desktop admits. */
const startPageSchema = (
  cowork: boolean,
): z.ZodType<WireStartPage, WireStartPage> => {
  const url = z.url({ protocol: /^https?$/ });
  return z.union([
    z.strictObject({
      kind: z.literal('file'),
      repoId: z
        .string()
        .regex(/^[A-Za-z0-9_-]+$/)
        .optional(),
      path: startPagePath(cowork),
    }),
    z.strictObject({
      kind: z.literal('url'),
      // The catalog's unescaped pattern, enforced by the protocol check.
      url: (cowork ? url : url.max(4096)).meta({ pattern: '^https?://' }),
    }),
    z.null(),
  ]);
};
/** `core.workspace.sourceChanges.apply`'s start page (unchanged by CAN-9913). */
export const CoreWorkspaceSourceStartPageSchema = startPageSchema(false);

/**
 * `core.workspace.cowork.update`'s minor schema revision (CAN-6093): a caller
 * that sends it may save a cloud project's Trash retention
 * (`settings.deletionRetentionDays`) and gets the stored settings back as
 * `cloudSettings`. The web core advertises it; revision 3 includes it.
 */
export const CORE_WORKSPACE_COWORK_UPDATE_SCHEMA_REVISION = 2;

/**
 * Schema revision 3 of `core.workspace.cowork.update` (CAN-10387): no wire
 * change. A core advertising it stamps every Work Entry's recency itself
 * when a save turns Auto Delete on, before deciding, so its client skips its
 * own stamp. It builds on revision 2 (protocol rule 5): such a core accepts
 * `revision: 2` and serves the cloud Trash retention for a project that has
 * one. Only the desktop daemon advertises it; its Cowork projects have no
 * cloud Trash, so it refuses `deletionRetentionDays` as `unserved` and
 * answers no `cloudSettings`.
 */
export const CORE_WORKSPACE_COWORK_UPDATE_WORK_ENTRY_BASELINE_REVISION = 3;

/**
 * Schema revision 4 of `core.workspace.cowork.update` (CAN-10590): no wire
 * change. A core advertising it resolves legacy `account:<connectionId>` MCP
 * refs in the incoming presets itself, from its own account MCP list, for a
 * call whose `_meta.expectedCloudAccountId` names the account, so its client
 * skips its own canonicalization. A call without the key is decided as
 * before. It builds on revision 3; only the desktop daemon advertises it.
 */
export const CORE_WORKSPACE_COWORK_UPDATE_ACCOUNT_MCP_REFS_REVISION = 4;

/**
 * The cap on Cowork presets and on each of their selection lists: the values
 * one request may hold at the desktop's IPC boundary (CAN-9223's walk limit).
 * The window's own save admission sets no other, so the wire takes every
 * preset save the window does (CAN-9913).
 */
export const CORE_WORKSPACE_COWORK_LIST_MAX_ITEMS = 1_000_000;
const coworkList = <T extends z.ZodType>(item: T): z.ZodArray<T> =>
  z.array(item).max(CORE_WORKSPACE_COWORK_LIST_MAX_ITEMS);
const presetSelections = CoreWorkspacePluginSelectionsSchema.shape;
const CoworkPresetPluginSelectionsSchema =
  CoreWorkspacePluginSelectionsSchema.extend({
    collectionIds: coworkList(z.string()),
    skillRefs: coworkList(presetSelections.skillRefs.element),
    pluginRefs: coworkList(presetSelections.pluginRefs.element),
    mcpServerRefs: coworkList(
      presetSelections.mcpServerRefs.unwrap().element,
    ).optional(),
    mcpHttpAuthPreferences: coworkList(
      presetSelections.mcpHttpAuthPreferences.unwrap().element,
    ).optional(),
  });

export const CoreWorkspaceCoworkUpdateParamsSchema = z.strictObject({
  workspaceId: slug,
  expectedRevision: revision.optional(),
  revision: z.literal(CORE_WORKSPACE_COWORK_UPDATE_SCHEMA_REVISION).optional(),
  // A28′(a): name, color and Always show are core.workspace.update fields;
  // explicit default plugins are core.workspace.plugins.update's.
  settings: z.strictObject({
    description: z.string().optional(),
    // Null clears the default (CAN-6114); desktop refuses it.
    defaultModel: z.string().nullable().optional(),
    defaultPresetId: z.string().optional(),
    presets: coworkList(
      // Strips a preset key it does not carry, as App Advisor may send one;
      // no reader uses any other key (Ruling 21:49 (b), CAN-9913).
      z.object({
        id: z.string(),
        name: z.string(),
        // App Advisor's preset text, kept as saved (CAN-9913).
        description: z.string().optional(),
        pluginSelections: CoworkPresetPluginSelectionsSchema,
      }),
    ).optional(),
    archiveRetentionDays: days(0).optional(),
    autoArchiveDays: days(1).optional(),
    /**
     * Revision 2, the web core: how long a cloud project's deleted (Trash)
     * items are kept, REST's `deletionRetentionDays`. Not `archiveRetentionDays`,
     * the desktop's archive expiry.
     */
    deletionRetentionDays: z
      .number()
      .int()
      .min(1)
      .max(MAX_RETENTION_DAYS)
      .optional(),
    starterPrompts: starterPrompts.optional(),
    startPage: startPageSchema(true).optional(),
  }),
  _meta: keyedMeta,
});
export type CoreWorkspaceCoworkUpdateParams = z.output<
  typeof CoreWorkspaceCoworkUpdateParamsSchema
>;

export const CoreWorkspaceCoworkUpdateResultSchema = openResult({
  workspaceId: slug,
  // The save landed but a best-effort side effect did not, such as the
  // web core retrying a failed host-port sync (CAN-6114). Absent otherwise.
  warnings: z.array(z.string()).optional(),
  /**
   * Only on revision 2, from the web core: the stored settings, what the
   * REST PATCH answers as its `workspace`.
   */
  cloudSettings: CoreWorkspaceCloudSettingsSchema.optional(),
});
export type CoreWorkspaceCoworkUpdateResult = z.output<
  typeof CoreWorkspaceCoworkUpdateResultSchema
>;

export const CoreWorkspaceCoworkUpdateErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z
      .enum([
        'core.workspace.notFound',
        'core.workspace.configurationUnavailable',
        'core.workspace.invalidState',
        'core.workspace.revisionConflict',
        ...WORKSPACE_KEYED_CODES,
      ])
      .optional(),
    retry: CanopyKeyedRetryDirectiveSchema,
  });

// --- core.worktree.hooks.setPaused (#26) -----------------------------------

export const CoreWorktreeHooksSetPausedParamsSchema = z.strictObject({
  workspaceId: slug,
  worktreeId: slug,
  expectedRevision: revision.optional(),
  change: z.union([
    z.strictObject({
      kind: z.literal('replace'),
      pausedHookKeys: z
        .array(z.string())
        .max(CORE_WORKSPACE_REPOSITORY_LIST_MAX_ITEMS),
    }),
    z.strictObject({
      kind: z.enum(['pause', 'resume']),
      hookKeys: z
        .array(z.string())
        .max(CORE_WORKSPACE_REPOSITORY_LIST_MAX_ITEMS),
    }),
  ]),
  _meta: keyedMeta,
});
export type CoreWorktreeHooksSetPausedParams = z.output<
  typeof CoreWorktreeHooksSetPausedParamsSchema
>;

export const CoreWorktreeHooksSetPausedResultSchema = openResult({
  worktree: openResult({
    id: z.string().min(1).max(512),
    branchName: z.string(),
    createdAt: z.string(),
    label: z.string().optional(),
    hidden: z.boolean().optional(),
    pinned: z.boolean().optional(),
    branchGroupingOverride: z.enum(['group', 'ungroup']).optional(),
    branchGroupingParentWorktreeId: z.string().optional(),
    trackedBaseBranch: z.string().nullable().optional(),
    // The catalog leaves the repository-id keys unconstrained.
    trackedRepoBaseBranches: z
      .record(z.string(), z.string())
      .meta({ propertyNames: undefined })
      .optional(),
    includedRepoIds: z.array(z.string()).optional(),
    setupPhase: z.enum(['git-pending', 'git-ready']).optional(),
    pausedHookKeys: z.array(z.string()).optional(),
  }),
  pausedHookKeys: z.array(z.string()),
  changed: z.boolean(),
});
export type CoreWorktreeHooksSetPausedResult = z.output<
  typeof CoreWorktreeHooksSetPausedResultSchema
>;

export const CoreWorktreeHooksSetPausedErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z
      .enum([
        'core.worktree.readOnly',
        'core.worktree.notFound',
        'core.worktree.listUnavailable',
        'core.worktree.revisionConflict',
        ...WORKTREE_KEYED_CODES,
      ])
      .optional(),
    retry: CanopyKeyedRetryDirectiveSchema,
  });

// --- core.worktree.reorder (#23, CAN-5527's move-only page) ----------------

/** The page's opaque ids carry bounds only, not the `validateId` charset. */
const opaqueId = z.string().min(1).max(512);

// A22(a): group membership is not a field, so it fails as unknown.
export const CoreWorktreeReorderParamsSchema = z.strictObject({
  workspaceId: opaqueId,
  activeWorktreeId: opaqueId,
  overWorktreeId: opaqueId,
  // Of the `worktrees:{workspaceId}` collection, not of a row.
  expectedRevision: revision.optional(),
  _meta: keyedMeta,
});
export type CoreWorktreeReorderParams = z.output<
  typeof CoreWorktreeReorderParamsSchema
>;

/**
 * Empty and, as the page publishes it, closed. Clients read the new order from
 * `core.worktree.list`.
 */
export const CoreWorktreeReorderResultSchema = z.strictObject({});
export type CoreWorktreeReorderResult = z.output<
  typeof CoreWorktreeReorderResultSchema
>;

export const CoreWorktreeReorderErrorSchema = CanopyErrorPayloadSchema.extend({
  code: z
    .enum([
      'core.worktree.revisionConflict',
      'core.worktree.notFound',
      'core.worktree.readOnly',
      ...WORKTREE_KEYED_CODES,
    ])
    .optional(),
  retry: CanopyKeyedRetryDirectiveSchema,
});

// --- core.worktree.pipelineResults.markSeen (CAN-9912) ---------------------

/** The most pipeline execution ids one seen/unseen delta may name (CAN-9223). */
export const CORE_WORKTREE_PIPELINE_RESULTS_SEEN_MAX_ITEMS = 1_000;

const nonHostPathString = z
  .string()
  .min(1)
  .max(512)
  .refine((value) => !isHostAbsolutePath(value), 'Unexpected host path.');

export const CoreWorktreePipelineResultsMarkSeenParamsSchema = z.strictObject({
  workspaceId: slug,
  worktreeId: slug,
  /** The worktree row's `createdAt`; a recreated id is refused as not found. */
  expectedCreatedAt: nonHostPathString,
  seen: z
    .array(nonHostPathString)
    .max(CORE_WORKTREE_PIPELINE_RESULTS_SEEN_MAX_ITEMS),
  unseen: z
    .array(nonHostPathString)
    .max(CORE_WORKTREE_PIPELINE_RESULTS_SEEN_MAX_ITEMS),
  _meta: keyedMeta,
});
export type CoreWorktreePipelineResultsMarkSeenParams = z.output<
  typeof CoreWorktreePipelineResultsMarkSeenParamsSchema
>;

export const CoreWorktreePipelineResultsMarkSeenResultSchema = openResult({
  newlySeen: z.array(nonHostPathString),
});
export type CoreWorktreePipelineResultsMarkSeenResult = z.output<
  typeof CoreWorktreePipelineResultsMarkSeenResultSchema
>;

export const CoreWorktreePipelineResultsMarkSeenErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z
      .enum([
        'core.worktree.readOnly',
        'core.worktree.notFound',
        'core.worktree.listUnavailable',
        'core.worktree.revisionConflict',
        ...WORKTREE_KEYED_CODES,
      ])
      .optional(),
    retry: CanopyKeyedRetryDirectiveSchema,
  });

const guarded = {
  plane: 'core',
  version: 1,
  placement: 'core-only',
  idempotency: 'keyed',
} as const;

export const CORE_GUARDED_SETTINGS_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.workspace.hooks.update': defineCanopyInstruction({
      ...guarded,
      domain: 'workspace',
      requiredGrants: ['core.workspace.write'],
      params: CoreWorkspaceHooksUpdateParamsSchema,
      result: CoreWorkspaceHooksUpdateResultSchema,
      error: CoreWorkspaceHooksUpdateErrorSchema,
    }),
    'core.workspace.plugins.update': defineCanopyInstruction({
      ...guarded,
      // An update aborted after it was sent may still commit.
      abandonedRetry: 'same_idempotency_key',
      domain: 'workspace',
      requiredGrants: ['core.workspace.write'],
      params: CoreWorkspacePluginsUpdateParamsSchema,
      result: CoreWorkspacePluginsUpdateResultSchema,
      error: CoreWorkspacePluginsUpdateErrorSchema,
    }),
    'core.workspace.retention.update': defineCanopyInstruction({
      ...guarded,
      domain: 'workspace',
      requiredGrants: ['core.workspace.write'],
      params: CoreWorkspaceRetentionUpdateParamsSchema,
      result: CoreWorkspaceRetentionUpdateResultSchema,
      error: CoreWorkspaceRetentionUpdateErrorSchema,
    }),
    'core.workspace.cowork.update': defineCanopyInstruction({
      ...guarded,
      domain: 'workspace',
      requiredGrants: ['core.workspace.write'],
      params: CoreWorkspaceCoworkUpdateParamsSchema,
      result: CoreWorkspaceCoworkUpdateResultSchema,
      error: CoreWorkspaceCoworkUpdateErrorSchema,
    }),
    'core.worktree.hooks.setPaused': defineCanopyInstruction({
      ...guarded,
      domain: 'worktree',
      requiredGrants: ['core.worktree.write'],
      params: CoreWorktreeHooksSetPausedParamsSchema,
      result: CoreWorktreeHooksSetPausedResultSchema,
      error: CoreWorktreeHooksSetPausedErrorSchema,
    }),
    'core.worktree.reorder': defineCanopyInstruction({
      ...guarded,
      domain: 'worktree',
      requiredGrants: ['core.worktree.write'],
      params: CoreWorktreeReorderParamsSchema,
      result: CoreWorktreeReorderResultSchema,
      error: CoreWorktreeReorderErrorSchema,
    }),
    'core.worktree.pipelineResults.markSeen': defineCanopyInstruction({
      ...guarded,
      domain: 'worktree',
      requiredGrants: ['core.worktree.write'],
      params: CoreWorktreePipelineResultsMarkSeenParamsSchema,
      result: CoreWorktreePipelineResultsMarkSeenResultSchema,
      error: CoreWorktreePipelineResultsMarkSeenErrorSchema,
    }),
  });
