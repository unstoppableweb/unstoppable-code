import { z } from 'zod';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../../definitions';
import { inherentOperationErrorSchema } from '../shared';

/**
 * Launching desktop proven peer only (CAN-9907 L0 D1): the organization
 * project setup's bound workspace creates, decided by core-daemon. Each
 * indexes a checkout the setup already has (an adopted or cloned single
 * repository, or a cloned multi-repo root) as a workspace bound to its claim
 * instance from the start, under the caller's explicit workspace id. Nothing
 * Personal ever exists, and no `canopy.json` is written.
 */
export const CORE_WORKSPACE_BOUND_CREATE_GRANTS = {
  write: 'core.workspace.boundCreate.write',
} as const;

const WorkspaceIdSchema = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/);

const LowerUuidSchema = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

/** A host-local absolute path the trusted desktop peer projected. */
const HostPathSchema = z.string().min(1).max(4096);

const BoundOwnerSchema = z.strictObject({
  type: z.literal('organization'),
  organizationId: LowerUuidSchema,
  projectId: LowerUuidSchema,
  instanceId: LowerUuidSchema,
  bindingGeneration: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
});

/** One validated clone under a multi-repo root, `repos/<id>`. */
export const CoreWorkspaceBoundRepositorySchema = z.strictObject({
  relativePath: z
    .string()
    .regex(/^repos\/[a-zA-Z0-9][a-zA-Z0-9._-]*$/)
    .max(300),
  repository: z.strictObject({
    host: z.string().min(1).max(256),
    owner: z.string().min(1).max(256),
    name: z.string().min(1).max(256),
  }),
});
export type CoreWorkspaceBoundRepository = z.output<
  typeof CoreWorkspaceBoundRepositorySchema
>;

export const CoreWorkspaceBoundCreateParamsSchema = z.strictObject({
  /** The id the claim carried; a different workspace holding it refuses. */
  localWorkspaceId: WorkspaceIdSchema,
  owner: BoundOwnerSchema,
  variant: z.discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('single_repo'),
      repoPath: HostPathSchema,
      preferredName: z.string().max(512).optional(),
    }),
    z.strictObject({
      kind: z.literal('multi_repo'),
      path: HostPathSchema,
      name: z.string().min(1).max(512),
      repositories: z.array(CoreWorkspaceBoundRepositorySchema).min(1).max(200),
    }),
  ]),
});
export type CoreWorkspaceBoundCreateParams = z.output<
  typeof CoreWorkspaceBoundCreateParamsSchema
>;

/**
 * `created: false` is the workspace this binding already indexed (a re-claim
 * of the same instance), with `owner` the binding it holds after the fence
 * moved forward.
 */
export const CoreWorkspaceBoundCreateResultSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  created: z.boolean(),
  owner: BoundOwnerSchema,
});
export type CoreWorkspaceBoundCreateResult = z.output<
  typeof CoreWorkspaceBoundCreateResultSchema
>;

export const CORE_WORKSPACE_BOUND_CREATE_ERROR_CODES = [
  /** The id or the checkout belongs to another workspace or binding; nothing was written. */
  'core.workspace.boundCreate.identityInUse',
  /** The request is not a valid bound setup; nothing was written. */
  'core.workspace.boundCreate.invalidRequest',
  /** The workspace records could not be read or written. */
  'core.workspace.boundCreate.storageUnavailable',
] as const;
export type CoreWorkspaceBoundCreateErrorCode =
  (typeof CORE_WORKSPACE_BOUND_CREATE_ERROR_CODES)[number];

export const CoreWorkspaceBoundCreateErrorSchema = inherentOperationErrorSchema(
  CORE_WORKSPACE_BOUND_CREATE_ERROR_CODES,
);

/**
 * Served by core-daemon to the launching desktop's proven peer (CAN-9907 L0
 * D1). Inherently idempotent: a retry under the same id and binding finds
 * the workspace it created and only advances the fence.
 */
export const CORE_WORKSPACE_BOUND_CREATE_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.workspace.bound.create': defineCanopyInstruction({
      plane: 'core',
      domain: 'workspace',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_WORKSPACE_BOUND_CREATE_GRANTS.write],
      params: CoreWorkspaceBoundCreateParamsSchema,
      result: CoreWorkspaceBoundCreateResultSchema,
      error: CoreWorkspaceBoundCreateErrorSchema,
    }),
  });
