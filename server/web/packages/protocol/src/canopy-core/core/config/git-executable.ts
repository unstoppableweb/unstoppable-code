import { z } from 'zod';

import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../../definitions';
import {
  WORKER_GIT_EXECUTABLE_PATH_MAX_LENGTH,
  type WorkerGitExecutableSource,
} from '../../worker/git-executable';
import { inherentOperationErrorSchema } from '../shared';
import { CONFIG_GRANTS } from './operations';

export const CONFIG_GIT_EXECUTABLE_REJECTIONS = [
  'not-absolute',
  'not-git-exe',
  'shim',
  'missing',
  'not-a-file',
  'not-executable',
  'inaccessible',
  'no-version',
  'smoke-failed',
] as const;

export type ConfigGitExecutableRejection =
  (typeof CONFIG_GIT_EXECUTABLE_REJECTIONS)[number];

export const CONFIG_GIT_EXECUTABLE_SELECT_ERROR_CODES = [
  'core.config.gitExecutable.rejected',
  'core.config.gitExecutable.unavailable',
] as const;

export const ConfigGitExecutableSelectParamsSchema = z.strictObject({
  candidate: z.string().min(1).max(WORKER_GIT_EXECUTABLE_PATH_MAX_LENGTH),
});

export type ConfigGitExecutableSelectParams = z.output<
  typeof ConfigGitExecutableSelectParamsSchema
>;

export const ConfigGitExecutableSelectResultSchema = z.strictObject({
  path: z.string().min(1).max(WORKER_GIT_EXECUTABLE_PATH_MAX_LENGTH),
  version: z.string().min(1).max(256),
  source: z.literal('browse' satisfies WorkerGitExecutableSource),
});

export type ConfigGitExecutableSelectResult = z.output<
  typeof ConfigGitExecutableSelectResultSchema
>;

export const CORE_CONFIG_GIT_EXECUTABLE_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.config.gitExecutable.select': defineCanopyInstruction({
      plane: 'core',
      domain: 'config',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CONFIG_GRANTS.write],
      params: ConfigGitExecutableSelectParamsSchema,
      result: ConfigGitExecutableSelectResultSchema,
      error: inherentOperationErrorSchema(
        CONFIG_GIT_EXECUTABLE_SELECT_ERROR_CODES,
      ),
    }),
  });
