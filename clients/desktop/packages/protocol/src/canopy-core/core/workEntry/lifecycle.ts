import { z } from 'zod';
import {
  APP_ADVISOR_PROJECT_ID,
  BOT_PRIMARY_SCOPE_ID,
  BOT_PROJECT_ID_PREFIX,
} from '../../../chat-targets';
import { CanopyQueryRequestMetadataSchema } from '../../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyRetryDirectiveSchema,
} from '../../errors';
import { keyedOperationErrorSchema } from '../shared';

/*
 * Work Entry lifecycle writes use the shared registry repository.
 * The desktop peer sends creation and archived removal to core-daemon.
 * Desktop retains its teardown and layout effects.
 */

// The workspace, worktree and repository id charset (`validateId`), with the
// catalog's 512-character identifier bound.
const WorkEntryIdSchema = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[a-z0-9][a-z0-9-]*$/);

/** A Cowork project, a custom Bot's project (`bot--…`) or `app-advisor`. */
const WorkEntryWorkspaceIdSchema = WorkEntryIdSchema;

/** The Default Bot's legacy global slot (desktop's `APP_ADVISOR_WORKTREE_ID`). */
const APP_ADVISOR_LEGACY_GLOBAL_ENTRY_ID = 'global';

/** `readWithRevision`'s opaque value: membership, row identity and order. */
export const WorkEntryRegistryRevisionSchema = z.string().min(1).max(128);

const SidebarItemGroupIdSchema = z
  .string()
  .min(5)
  .max(512)
  .regex(/^grp-[a-z0-9][a-z0-9-]*$/);

/*
 * The catalog publishes these schemas as JSON Schema, which drops zod
 * refinements, so every rule here is a pattern, literal or union branch.
 * Reserved ids are a lookahead over the id charset: the literal ids carry no
 * regex metacharacters, and the custom Bot project id is itself a pattern.
 */
const ID_CHARSET = '[a-z0-9][a-z0-9-]*';
const idExcept = (...reserved: readonly string[]): z.ZodString =>
  z
    .string()
    .min(1)
    .max(512)
    .regex(new RegExp(`^(?!(?:${reserved.join('|')})$)${ID_CHARSET}$`));
// `isBotProjectId`'s custom Bot shape: `bot--` and a lowercase ULID.
const CUSTOM_BOT_PROJECT_ID = `${BOT_PROJECT_ID_PREFIX}[0-9a-hjkmnp-tv-z]{26}`;

// Titles and order lists carry no length bound: today's writer accepts any,
// and a new bound would refuse a working call.
const createFields = {
  // Desktop inspects live summaries, unopened history and layout. The daemon
  // only reuses an inspected row while the registry still matches that read.
  reuseInspection: z
    .strictObject({
      fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
      emptyEntryId: WorkEntryIdSchema.optional(),
      customizedEntryIds: z.array(WorkEntryIdSchema).max(10_000),
    })
    .optional(),
  title: z.string().optional(),
  sidebarItemGroupId: SidebarItemGroupIdSchema.optional(),
};
/*
 * The scopes delete and archive never remove are refused as `entryId`: a
 * custom Bot's Primary chat scope and the Default Bot's legacy global slot.
 * Neither is ever a Work Entry, no caller sends either today, and such a row
 * could never be removed. One closed branch per workspace kind, disjoint.
 */
export const CoreWorkEntryCreateParamsSchema = z.union([
  z.strictObject({
    workspaceId: z.literal(APP_ADVISOR_PROJECT_ID),
    entryId: idExcept(APP_ADVISOR_LEGACY_GLOBAL_ENTRY_ID).optional(),
    ...createFields,
  }),
  z.strictObject({
    workspaceId: z.string().regex(new RegExp(`^${CUSTOM_BOT_PROJECT_ID}$`)),
    entryId: idExcept(BOT_PRIMARY_SCOPE_ID).optional(),
    ...createFields,
  }),
  z.strictObject({
    workspaceId: idExcept(APP_ADVISOR_PROJECT_ID, CUSTOM_BOT_PROJECT_ID),
    entryId: WorkEntryIdSchema.optional(),
    ...createFields,
  }),
]);
export const CoreWorkEntryCreateResultSchema = z.strictObject({
  entryId: WorkEntryIdSchema,
  createdAt: z.string().min(1),
  reusedExistingEmpty: z.boolean(),
  revision: WorkEntryRegistryRevisionSchema,
});

export const CoreWorkEntryUpdateParamsSchema = z.strictObject({
  workspaceId: WorkEntryWorkspaceIdSchema,
  entryId: WorkEntryIdSchema,
  title: z.string().nullable().optional(),
  status: z.enum(['active', 'done']).optional(),
  pinned: z.boolean().optional(),
});
export const CoreWorkEntryUpdateResultSchema = z.strictObject({
  updated: z.boolean(),
});

/**
 * The most ids one reorder may name. Hosts refuse a longer or sparse list
 * before validating its items.
 */
export const CORE_WORK_ENTRY_REORDER_MAX_ENTRY_IDS = 10_000;

export const CoreWorkEntryReorderParamsSchema = z.strictObject({
  workspaceId: WorkEntryWorkspaceIdSchema,
  entryIds: z
    .array(WorkEntryIdSchema)
    .max(CORE_WORK_ENTRY_REORDER_MAX_ENTRY_IDS),
  expectedRevision: WorkEntryRegistryRevisionSchema.optional(),
});
// A write answers the revision of the rows it installed, which the sidebar
// reconciler may have reordered; only a call that leaves a Bot registry absent
// answers `written: false`, with no revision.
export const CoreWorkEntryReorderResultSchema = z.discriminatedUnion(
  'written',
  [
    z.strictObject({
      written: z.literal(true),
      revision: WorkEntryRegistryRevisionSchema,
    }),
    z.strictObject({ written: z.literal(false), revision: z.null() }),
  ],
);

export const CoreWorkEntryDeleteParamsSchema = z.strictObject({
  // Only the trusted retirement host supplies the archived incarnation.
  expectedCreatedAt: z.string().min(1).max(128).optional(),
  workspaceId: WorkEntryWorkspaceIdSchema,
  entryId: WorkEntryIdSchema,
  lockAfterArchive: z.boolean().optional(),
});
export const CoreWorkEntryDeleteResultSchema = z.strictObject({
  browserCleanupPending: z.boolean(),
});

export const CoreWorkEntryArchiveParamsSchema = z.strictObject({
  workspaceId: WorkEntryWorkspaceIdSchema,
  entryId: WorkEntryIdSchema,
  lockAfterArchive: z.boolean().optional(),
  expectedCreatedAt: z.string().min(1).max(64).optional(),
  expectedLastTouchedAt: z.string().min(1).max(64).optional(),
});
export const CoreWorkEntryArchiveResultSchema = z.strictObject({
  retained: z.boolean(),
  warnings: z.array(z.string()),
});

/**
 * `core.workEntry.list` (CAN-9912 L6 W5): the registry's rows and revision,
 * read only. A row is what the registry codec keeps, so its display fields
 * and derived summary pass through unchanged for the caller's projection.
 */
export const CORE_WORK_ENTRY_READ_GRANT = 'core.workEntry.read';
export const CoreWorkEntryListParamsSchema = z.strictObject({
  workspaceId: WorkEntryWorkspaceIdSchema,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
// As loose as the registry codec: the caller's own codec checks each row.
export const CoreWorkEntryListRowSchema = z.looseObject({
  id: z.string(),
  createdAt: z.string(),
});
export const CoreWorkEntryListResultSchema = z.strictObject({
  entries: z.array(CoreWorkEntryListRowSchema),
  firstTaskCommitted: z.literal(true).optional(),
  revision: WorkEntryRegistryRevisionSchema,
});
export type CoreWorkEntryListParams = z.output<
  typeof CoreWorkEntryListParamsSchema
>;
export type CoreWorkEntryListResult = z.output<
  typeof CoreWorkEntryListResultSchema
>;

export type CoreWorkEntryCreateParams = z.output<
  typeof CoreWorkEntryCreateParamsSchema
>;
export type CoreWorkEntryCreateResult = z.output<
  typeof CoreWorkEntryCreateResultSchema
>;
export type CoreWorkEntryUpdateParams = z.output<
  typeof CoreWorkEntryUpdateParamsSchema
>;
export type CoreWorkEntryUpdateResult = z.output<
  typeof CoreWorkEntryUpdateResultSchema
>;
export type CoreWorkEntryReorderParams = z.output<
  typeof CoreWorkEntryReorderParamsSchema
>;
export type CoreWorkEntryReorderResult = z.output<
  typeof CoreWorkEntryReorderResultSchema
>;
export type CoreWorkEntryDeleteParams = z.output<
  typeof CoreWorkEntryDeleteParamsSchema
>;
export type CoreWorkEntryDeleteResult = z.output<
  typeof CoreWorkEntryDeleteResultSchema
>;
export type CoreWorkEntryArchiveParams = z.output<
  typeof CoreWorkEntryArchiveParamsSchema
>;
export type CoreWorkEntryArchiveResult = z.output<
  typeof CoreWorkEntryArchiveResultSchema
>;

// Every write: the target workspace and the keyed replay contract.
const STORE_CODES = [
  'core.workEntry.idempotencyKeyReused',
  'core.workEntry.requestInProgress',
  'core.workEntry.workspaceNotFound',
] as const;
// The IPC writes resolve the workspace through the index. Auto Delete's
// archive takes its workspace from the scheduler and, as today, checks neither.
const WORKSPACE_CODES = [
  ...STORE_CODES,
  'core.workEntry.notWorkEntryWorkspace',
  'core.workEntry.workspaceUnavailable',
] as const;
const REMOVAL_CODES = [
  'core.workEntry.notFound',
  'core.workEntry.protected',
  'core.workEntry.activeWork',
  'core.workEntry.incarnationChanged',
  'core.workEntry.removalInProgress',
] as const;

const REVISION_CONFLICT = 'core.workEntry.revisionConflict';
const FOLDER_MISSING = 'core.workEntry.folderMissing';
const CREATE_CODES = [
  ...WORKSPACE_CODES,
  'core.workEntry.botUnavailable',
  'core.workEntry.groupUnavailable',
] as const;
const REORDER_CODES = [
  ...WORKSPACE_CODES,
  'core.workEntry.reorderMismatch',
] as const;

export const CORE_WORK_ENTRY_ERROR_CODES = {
  'core.workEntry.create': [...CREATE_CODES, FOLDER_MISSING],
  'core.workEntry.update': [
    ...WORKSPACE_CODES,
    'core.workEntry.removalInProgress',
  ],
  'core.workEntry.reorder': [...REORDER_CODES, REVISION_CONFLICT],
  'core.workEntry.delete': [
    ...WORKSPACE_CODES,
    ...REMOVAL_CODES,
    'core.workEntry.readOnlyScope',
  ],
  'core.workEntry.archive': [
    ...STORE_CODES,
    ...REMOVAL_CODES,
    'core.workEntry.retentionUnavailable',
    'core.workEntry.eligibilityChanged',
  ],
} as const;

/*
 * The two codes whose pages promise `details` and a fixed kind and retry get
 * their own closed branch, so the published schema requires those fields: a
 * caller recovers from them through those fields. The other branch never
 * admits either code, so the branches are disjoint.
 */
const RevisionConflictErrorSchema = CanopyErrorPayloadSchema.extend({
  kind: z.literal('conflict'),
  code: z.literal(REVISION_CONFLICT),
  retry: CanopyRetryDirectiveSchema.options[3].extend({
    resource: z.literal('core.workEntry'),
  }),
  details: z.strictObject({
    currentRevision: WorkEntryRegistryRevisionSchema,
  }),
});
const FolderMissingErrorSchema = CanopyErrorPayloadSchema.extend({
  kind: z.literal('failed_precondition'),
  code: z.literal(FOLDER_MISSING),
  retry: CanopyRetryDirectiveSchema.options[0],
  // Unbounded, as `CoworkFolderMissingSchema.folderName` is.
  details: z.strictObject({ folderName: z.string().min(1) }),
});

const LIST_CODES = [
  'core.workEntry.notWorkEntryWorkspace',
  'core.workEntry.workspaceUnavailable',
  'core.workEntry.registryUnreadable',
] as const;

/** The registry read core-daemon serves Electron main (CAN-9912 L6 W5). */
export const CORE_WORK_ENTRY_QUERY_DEFINITIONS = defineCanopyQueryRegistry(
  'core',
  {
    'core.workEntry.list': defineCanopyQuery({
      plane: 'core',
      domain: 'workEntry',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_WORK_ENTRY_READ_GRANT],
      params: CoreWorkEntryListParamsSchema,
      result: CoreWorkEntryListResultSchema,
      error: CanopyErrorPayloadSchema.extend({
        code: z.enum(LIST_CODES).optional(),
      }),
    }),
  },
);

/** Work Entry operations shared by desktop and the daemon. */
export const CORE_WORK_ENTRY_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.workEntry.create': defineCanopyInstruction({
      plane: 'core',
      domain: 'workEntry',
      version: 2,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: ['core.workEntry.write'],
      params: CoreWorkEntryCreateParamsSchema,
      result: CoreWorkEntryCreateResultSchema,
      error: z.union([
        keyedOperationErrorSchema(CREATE_CODES),
        FolderMissingErrorSchema,
      ]),
    }),
    'core.workEntry.update': defineCanopyInstruction({
      plane: 'core',
      domain: 'workEntry',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: ['core.workEntry.write'],
      params: CoreWorkEntryUpdateParamsSchema,
      result: CoreWorkEntryUpdateResultSchema,
      error: keyedOperationErrorSchema(
        CORE_WORK_ENTRY_ERROR_CODES['core.workEntry.update'],
      ),
    }),
    'core.workEntry.reorder': defineCanopyInstruction({
      plane: 'core',
      domain: 'workEntry',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: ['core.workEntry.write'],
      params: CoreWorkEntryReorderParamsSchema,
      result: CoreWorkEntryReorderResultSchema,
      error: z.union([
        keyedOperationErrorSchema(REORDER_CODES),
        RevisionConflictErrorSchema,
      ]),
    }),
    'core.workEntry.delete': defineCanopyInstruction({
      plane: 'core',
      domain: 'workEntry',
      version: 2,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: ['core.workEntry.write'],
      params: CoreWorkEntryDeleteParamsSchema,
      result: CoreWorkEntryDeleteResultSchema,
      error: keyedOperationErrorSchema(
        CORE_WORK_ENTRY_ERROR_CODES['core.workEntry.delete'],
      ),
    }),
    'core.workEntry.archive': defineCanopyInstruction({
      plane: 'core',
      domain: 'workEntry',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: ['core.workEntry.write'],
      params: CoreWorkEntryArchiveParamsSchema,
      result: CoreWorkEntryArchiveResultSchema,
      error: keyedOperationErrorSchema(
        CORE_WORK_ENTRY_ERROR_CODES['core.workEntry.archive'],
      ),
    }),
  });
