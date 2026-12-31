import { z } from 'zod';

import {
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../../errors';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';

export const CORE_WORKSPACE_INSTRUCTIONS_GRANTS = {
  read: 'core.workspace.read',
  write: 'core.workspace.write',
} as const;

export const CORE_WORKSPACE_INSTRUCTIONS_ERROR_CODES = [
  'core.workspace.instructions.invalidWorkspaceId',
  'core.workspace.instructions.unsupportedLayout',
  'core.workspace.instructions.workspaceNotFound',
  'core.workspace.instructions.preconditionFailed',
] as const;

export const CoreWorkspaceInstructionsGetParamsSchema = z.strictObject({
  workspaceId: z.string(),
});

export const CORE_WORKSPACE_INSTRUCTIONS_UPDATE_SCHEMA_REVISION = 2;

export const CoreWorkspaceInstructionsUpdateParamsSchema = z.strictObject({
  workspaceId: z.string(),
  content: z.string(),
  revision: z
    .literal(CORE_WORKSPACE_INSTRUCTIONS_UPDATE_SCHEMA_REVISION)
    .optional(),
});

export const CoreWorkspaceInstructionsGetResultSchema = z.strictObject({
  content: z.string(),
});

export const CoreWorkspaceInstructionsUpdateResultSchema = z.strictObject({
  warnings: z.array(z.string()).optional(),
});

export const CoreWorkspaceInstructionsErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z.enum(CORE_WORKSPACE_INSTRUCTIONS_ERROR_CODES).optional(),
    retry: CanopyQueryRetryDirectiveSchema,
  });

export type CoreWorkspaceInstructionsGetParams = z.output<
  typeof CoreWorkspaceInstructionsGetParamsSchema
>;
export type CoreWorkspaceInstructionsUpdateParams = z.output<
  typeof CoreWorkspaceInstructionsUpdateParamsSchema
>;
export type CoreWorkspaceInstructionsGetResult = z.output<
  typeof CoreWorkspaceInstructionsGetResultSchema
>;
export type CoreWorkspaceInstructionsUpdateResult = z.output<
  typeof CoreWorkspaceInstructionsUpdateResultSchema
>;

export const CORE_WORKSPACE_INSTRUCTIONS_QUERIES = defineCanopyQueryRegistry(
  'core',
  {
    'core.workspace.instructions.get': defineCanopyQuery({
      plane: 'core',
      domain: 'workspace',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_WORKSPACE_INSTRUCTIONS_GRANTS.read],
      params: CoreWorkspaceInstructionsGetParamsSchema,
      result: CoreWorkspaceInstructionsGetResultSchema,
      error: CoreWorkspaceInstructionsErrorSchema,
    }),
  },
);

export const CORE_WORKSPACE_INSTRUCTIONS_INSTRUCTIONS =
  defineCanopyInstructionRegistry('core', {
    'core.workspace.instructions.update': defineCanopyInstruction({
      plane: 'core',
      domain: 'workspace',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_WORKSPACE_INSTRUCTIONS_GRANTS.write],
      params: CoreWorkspaceInstructionsUpdateParamsSchema,
      result: CoreWorkspaceInstructionsUpdateResultSchema,
      error: CoreWorkspaceInstructionsErrorSchema,
    }),
  });
