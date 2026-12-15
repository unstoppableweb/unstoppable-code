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
