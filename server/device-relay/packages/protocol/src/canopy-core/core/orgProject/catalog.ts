import { z } from 'zod';

import {
  ORG_PROJECT_PREFERENCES,
  isOrgProjectSummary,
  type OrgProjectSummary,
} from '../../../org-projects';
import {
  CANOPY_JSON_VALUE_SCHEMA_MARKER,
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../../errors';
import {
  CanopyStreamCursorSchema,
  CanopyStreamEndSchema,
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
  defineCanopyStream,
  defineCanopyStreamRegistry,
} from '../../definitions';
import { CoreWorkspaceContextSelectionSchema } from '../workspace/context';

/*
 * `core.orgProject.catalog.*` (CAN-9912 L6 A1): the organization project
 * catalog owner on the core daemon. The daemon fetches the catalog through its
 * Cloud account request port, keeps the one disk cache, polls, purges on
 * account change, and broadcasts every changed snapshot. Main keeps a mirror
 * for its synchronous readers and the W5 private-memory reconcile.
 */

export const CORE_ORG_PROJECT_CATALOG_GRANTS = {
  read: 'core.orgProject.catalog.read',
  write: 'core.orgProject.catalog.write',
} as const;

/**
 * Proven-peer-only grant for `core.orgProject.folder.inspect` (CAN-9912):
 * params carry a host folder path, so only the launching desktop's proven peer
 * holds it; windows and attached peers never do.
 */
export const CORE_ORG_PROJECT_FOLDER_INSPECTION_GRANTS = {
  read: 'core.orgProject.folderInspection.read',
} as const;

export const CORE_ORG_PROJECT_CATALOG_MAX_PROJECTS = 10_000;

const installId = z.string().min(1).max(256);

/**
 * A catalog project as the Cloud serves it, checked by `isOrgProjectSummary`.
 * The catalog pages render it as a JSON value (its shape is the Cloud's).
 */
const OrgProjectSummarySchema = z.custom<OrgProjectSummary>(
  (value) => isOrgProjectSummary(value),
  'Expected an organization project summary.',
);
Object.defineProperty(
  OrgProjectSummarySchema,
  CANOPY_JSON_VALUE_SCHEMA_MARKER,
  {
    value: true,
  },
);

export const CoreOrgProjectCatalogSnapshotSchema = z.strictObject({
  context: z.string().min(1).max(512),
  revision: z.string().max(512),
  projects: z
    .array(OrgProjectSummarySchema)
    .max(CORE_ORG_PROJECT_CATALOG_MAX_PROJECTS),
  fetchedAt: z.string().max(64),
  stale: z.boolean(),
  error: z.enum(['unavailable', 'offline', 'access-changed']).nullable(),
  repositoriesRefresh: z.enum(['failed', 'not-connected']).optional(),
});
export type CoreOrgProjectCatalogSnapshot = z.output<
  typeof CoreOrgProjectCatalogSnapshotSchema
>;

export const CoreOrgProjectCatalogListParamsSchema = z.strictObject({
  context: CoreWorkspaceContextSelectionSchema,
});

export const CoreOrgProjectCatalogRefreshParamsSchema = z.strictObject({
  context: CoreWorkspaceContextSelectionSchema,
  force: z.boolean().optional(),
  repositories: z.boolean().optional(),
});

export const CoreOrgProjectCatalogSetPreferenceParamsSchema = z.strictObject({
  context: CoreWorkspaceContextSelectionSchema,
  projectId: z.string().min(1).max(512),
  preference: z.enum(ORG_PROJECT_PREFERENCES),
});

/** Main passes its install id once here; the daemon never reads its file. */
export const CoreOrgProjectCatalogEventsParamsSchema = z.strictObject({
  cursor: CanopyStreamCursorSchema.nullable().optional(),
  installId: installId.nullable().optional(),
});

/** A changed snapshot, or `null` when the account changed and mirrors reset. */
export const CoreOrgProjectCatalogEventSchema = z.strictObject({
  snapshot: CoreOrgProjectCatalogSnapshotSchema.nullable(),
});
export type CoreOrgProjectCatalogEvent = z.output<
  typeof CoreOrgProjectCatalogEventSchema
>;

const CoreOrgProjectCatalogErrorSchema = CanopyErrorPayloadSchema.extend({
  /** Catalog outcomes ride the snapshot's `error`; refusals carry no code. */
  code: z.never().optional(),
  retry: CanopyQueryRetryDirectiveSchema,
});

const common = {
  plane: 'core',
  domain: 'orgProject',
  version: 1,
  placement: 'core-only',
  error: CoreOrgProjectCatalogErrorSchema,
} as const;

export const CORE_ORG_PROJECT_CATALOG_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.orgProject.catalog.list': defineCanopyQuery({
      ...common,
      idempotency: 'inherent',
      requiredGrants: [CORE_ORG_PROJECT_CATALOG_GRANTS.read],
      params: CoreOrgProjectCatalogListParamsSchema,
      result: CoreOrgProjectCatalogSnapshotSchema,
    }),
  });

export const CORE_ORG_PROJECT_CATALOG_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.orgProject.catalog.refresh': defineCanopyInstruction({
      ...common,
      idempotency: 'inherent',
      requiredGrants: [CORE_ORG_PROJECT_CATALOG_GRANTS.read],
      params: CoreOrgProjectCatalogRefreshParamsSchema,
      result: CoreOrgProjectCatalogSnapshotSchema,
    }),
    'core.orgProject.catalog.setPreference': defineCanopyInstruction({
      ...common,
      idempotency: 'inherent',
      requiredGrants: [CORE_ORG_PROJECT_CATALOG_GRANTS.write],
      params: CoreOrgProjectCatalogSetPreferenceParamsSchema,
      result: CoreOrgProjectCatalogSnapshotSchema,
    }),
  });

export const CORE_ORG_PROJECT_CATALOG_STREAM_DEFINITIONS =
  defineCanopyStreamRegistry('core', {
    'core.orgProject.catalog.events': defineCanopyStream({
      ...common,
      idempotency: 'inherent',
      requiredGrants: [CORE_ORG_PROJECT_CATALOG_GRANTS.read],
      params: CoreOrgProjectCatalogEventsParamsSchema,
      openResult: z.strictObject({
        subscriptionId: z.string().min(1).max(512),
        acceptedCursor: CanopyStreamCursorSchema.nullable(),
      }),
      item: CoreOrgProjectCatalogEventSchema,
      end: CanopyStreamEndSchema.extend({
        error: CoreOrgProjectCatalogErrorSchema.nullable(),
      }),
    }),
  });

/** Wire repository label: no path separators, drive prefixes, or control characters. */
export const CORE_ORG_PROJECT_FOLDER_REPOSITORY_LABEL_PATTERN =
  /^(?![A-Za-z]:)[^/\\\p{Cc}]+$/u;
export const CORE_ORG_PROJECT_FOLDER_MAX_REFUSED_REPOSITORIES = 1000;
export const CORE_ORG_PROJECT_FOLDER_MAX_REPOSITORY_LABEL_LENGTH = 1024;

export const CoreOrgProjectFolderInspectParamsSchema = z.strictObject({
  organizationId: z.string().min(1).max(512),
  path: z.string().min(1).max(32768),
});
export type CoreOrgProjectFolderInspectParams = z.output<
  typeof CoreOrgProjectFolderInspectParamsSchema
>;

/** Path-free classification of a folder chosen for an organization project. */
export const CoreOrgProjectFolderInspectResultSchema = z.discriminatedUnion(
  'kind',
  [
    z.strictObject({ kind: z.literal('cowork') }),
    z.strictObject({
      kind: z.literal('code'),
      target: z.union([
        z.literal('new'),
        z.strictObject({
          projectId: z.string().min(1).max(512),
          projectName: z.string().max(1024),
        }),
      ]),
      repository: z
        .strictObject({
          host: z.literal('github.com'),
          owner: z.string().min(1).max(512),
          name: z.string().min(1).max(512),
        })
        .nullable(),
      personalWorkspaceId: z.string().min(1).max(512).optional(),
    }),
    z.strictObject({
      kind: z.literal('multi-repo'),
      repositoryCount: z.number().int().min(1).max(10_000),
      personalWorkspaceId: z.string().min(1).max(512).optional(),
    }),
    z.strictObject({
      kind: z.literal('refused'),
      reason: z.enum([
        'inside-repo',
        'linked-worktree',
        'multi-repo',
        'already-org-project',
        'overlaps-project',
        'app-data-folder',
        'no-access',
        'ambiguous',
        'unreadable',
        'outside-organization',
      ]),
      repositories: z
        .array(
          z
            .string()
            .min(1)
            .max(CORE_ORG_PROJECT_FOLDER_MAX_REPOSITORY_LABEL_LENGTH)
            .regex(CORE_ORG_PROJECT_FOLDER_REPOSITORY_LABEL_PATTERN),
        )
        .max(CORE_ORG_PROJECT_FOLDER_MAX_REFUSED_REPOSITORIES)
        .optional(),
    }),
  ],
);
export type CoreOrgProjectFolderInspectResult = z.output<
  typeof CoreOrgProjectFolderInspectResultSchema
>;

/**
 * Filters `refused.repositories` at the wire boundary so labels containing
 * path separators, control characters, or disallowed length are omitted
 * (dropping `repositories` when none remain) rather than failing wire
 * validation and masking an `outside-organization` refusal as `internal`.
 */
export function toWireOrgProjectFolderInspectResult(
  result: CoreOrgProjectFolderInspectResult,
): CoreOrgProjectFolderInspectResult {
  if (result.kind !== 'refused' || result.repositories === undefined) {
    return result;
  }
  const repositories = result.repositories
    .filter(
      (label): boolean =>
        label.length > 0 &&
        label.length <= CORE_ORG_PROJECT_FOLDER_MAX_REPOSITORY_LABEL_LENGTH &&
        CORE_ORG_PROJECT_FOLDER_REPOSITORY_LABEL_PATTERN.test(label),
    )
    .slice(0, CORE_ORG_PROJECT_FOLDER_MAX_REFUSED_REPOSITORIES);
  if (repositories.length === 0) {
    return { kind: 'refused', reason: result.reason };
  }
  return { kind: 'refused', reason: result.reason, repositories };
}

export const CORE_ORG_PROJECT_FOLDER_INSPECTION_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.orgProject.folder.inspect': defineCanopyQuery({
      ...common,
      idempotency: 'inherent',
      requiredGrants: [CORE_ORG_PROJECT_FOLDER_INSPECTION_GRANTS.read],
      params: CoreOrgProjectFolderInspectParamsSchema,
      result: CoreOrgProjectFolderInspectResultSchema,
    }),
  });
