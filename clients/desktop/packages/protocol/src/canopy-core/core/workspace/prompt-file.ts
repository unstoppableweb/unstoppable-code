import { z } from 'zod';
import {
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../../errors';

export const CORE_WORKSPACE_PROMPT_FILE_GRANTS = {
  read: 'core.workspace.promptFile.read',
} as const;

export const CORE_WORKSPACE_PROMPT_FILE_MAX_CONTENT_LENGTH = 2_000_000;

const MAX_PATH_LENGTH = 32_767;

export const CORE_WORKSPACE_PROMPT_FILE_ERROR_CODES = {
  outsideFolder: 'core.workspace.promptFile.outsideFolder',
  notFound: 'core.workspace.promptFile.notFound',
  notMarkdown: 'core.workspace.promptFile.notMarkdown',
  tooLarge: 'core.workspace.promptFile.tooLarge',
  unreadable: 'core.workspace.promptFile.unreadable',
  changed: 'core.workspace.promptFile.changed',
  ownerUnavailable: 'core.workspace.promptFile.ownerUnavailable',
} as const;

export const CoreWorkspacePromptFileReadParamsSchema = z.strictObject({
  workspaceId: z.string().min(1).max(512),
  path: z.string().min(1).max(MAX_PATH_LENGTH),
});
export type CoreWorkspacePromptFileReadParams = z.output<
  typeof CoreWorkspacePromptFileReadParamsSchema
>;

export const CoreWorkspacePromptFileReadResultSchema = z.strictObject({
  content: z.string().max(CORE_WORKSPACE_PROMPT_FILE_MAX_CONTENT_LENGTH),
});
export type CoreWorkspacePromptFileReadResult = z.output<
  typeof CoreWorkspacePromptFileReadResultSchema
>;

export const CoreWorkspacePromptFileReadErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z.enum(CORE_WORKSPACE_PROMPT_FILE_ERROR_CODES).optional(),
    retry: CanopyQueryRetryDirectiveSchema,
  });

export const CORE_WORKSPACE_PROMPT_FILE_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.workspace.promptFile.read': defineCanopyQuery({
      plane: 'core',
      domain: 'workspace',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_WORKSPACE_PROMPT_FILE_GRANTS.read],
      params: CoreWorkspacePromptFileReadParamsSchema,
      result: CoreWorkspacePromptFileReadResultSchema,
      error: CoreWorkspacePromptFileReadErrorSchema,
    }),
  });
