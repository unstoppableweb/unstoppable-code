import { z } from 'zod';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../../definitions';
import { inherentOperationErrorSchema } from '../shared';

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

const HostPathSchema = z.string().min(1).max(4096);

const BoundOwnerSchema = z.strictObject({
  type: z.literal('organization'),
  organizationId: LowerUuidSchema,
  projectId: LowerUuidSchema,
  instanceId: LowerUuidSchema,
  bindingGeneration: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
});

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

export const CoreWorkspaceBoundCreateResultSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  created: z.boolean(),
  owner: BoundOwnerSchema,
});
export type CoreWorkspaceBoundCreateResult = z.output<
  typeof CoreWorkspaceBoundCreateResultSchema
>;

export const CORE_WORKSPACE_BOUND_CREATE_ERROR_CODES = [
  'core.workspace.boundCreate.identityInUse',
  'core.workspace.boundCreate.invalidRequest',
  'core.workspace.boundCreate.storageUnavailable',
] as const;
export type CoreWorkspaceBoundCreateErrorCode =
  (typeof CORE_WORKSPACE_BOUND_CREATE_ERROR_CODES)[number];

export const CoreWorkspaceBoundCreateErrorSchema = inherentOperationErrorSchema(
  CORE_WORKSPACE_BOUND_CREATE_ERROR_CODES,
);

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
