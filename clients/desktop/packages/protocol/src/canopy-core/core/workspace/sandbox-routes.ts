import { z } from 'zod';

import {
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { CoreWorkspaceErrorSchema } from './reads';

const id = z.string().min(1).max(512);
const port = z.number().int().min(1).max(65535);

const SANDBOX_FIELDS = {
  sandboxStatus: z.string().nullable(),
  declaredPorts: z.array(port),
  routes: z.array(z.object({ port, url: z.string().min(1) })),
  expiresAt: z.iso.datetime({ offset: true }).nullable(),
  warnings: z.array(z.string()).optional(),
};

export const CoreWorkspaceSandboxRoutesGetParamsSchema = z.strictObject({
  workspaceId: id,
});

export const CoreWorkspaceSandboxRoutesGetResultSchema = z.object({
  hostModeEnabled: z.boolean(),
  ...SANDBOX_FIELDS,
  worktrees: z
    .array(
      z.object({
        worktreeId: id,
        label: z.string().nullable(),
        state: z.string().min(1),
        ...SANDBOX_FIELDS,
      }),
    )
    .optional(),
});

export const CORE_WORKSPACE_SANDBOX_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.workspace.sandboxRoutes.get': defineCanopyQuery({
      plane: 'core',
      domain: 'workspace',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.workspace.read'],
      params: CoreWorkspaceSandboxRoutesGetParamsSchema,
      result: CoreWorkspaceSandboxRoutesGetResultSchema,
      error: CoreWorkspaceErrorSchema,
    }),
  });
