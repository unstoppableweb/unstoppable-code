import { z } from 'zod';

import { CanopyWorkspaceScopeSchema } from '../common';
import { defineCanopyQuery, defineCanopyQueryRegistry } from '../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../errors';
import { WORKER_GIT_GRANTS } from './git';

export const WORKER_GIT_EXECUTABLE_SOURCES = [
  'cache',
  'auto-detected',
  'browse',
  'user-selected',
  'login-path',
  'system',
  'winget-install',
  'not-found',
] as const;

export type WorkerGitExecutableSource =
  (typeof WORKER_GIT_EXECUTABLE_SOURCES)[number];

export const WORKER_GIT_EXECUTABLE_ISSUES = [
  'not-found',
  'selected-unusable',
  'candidate-unusable',
] as const;

export type WorkerGitExecutableIssue =
  (typeof WORKER_GIT_EXECUTABLE_ISSUES)[number];

export const WORKER_GIT_EXECUTABLE_ERROR_CODES = [
  'worker.git.executable.detectionFailed',
] as const;

export const WorkerGitExecutableScopeSchema = CanopyWorkspaceScopeSchema.pick({
  authorityId: true,
  targetId: true,
});

export const WORKER_GIT_EXECUTABLE_SCHEMA_REVISION = 2;

export const WORKER_GIT_EXECUTABLE_PATH_MAX_LENGTH = 4096;
export const WORKER_GIT_EXECUTABLE_MESSAGE_MAX_LENGTH = 2048;

export const WorkerGitExecutableGetParamsSchema = z.strictObject({
  scope: WorkerGitExecutableScopeSchema,
  recheck: z.boolean(),
  revision: z.literal(WORKER_GIT_EXECUTABLE_SCHEMA_REVISION).optional(),
});

export type WorkerGitExecutableGetParams = z.output<
  typeof WorkerGitExecutableGetParamsSchema
>;

export const WorkerGitExecutableGetResultSchema = z.strictObject({
  platform: z.string().min(1).max(64),
  required: z.boolean(),
  ready: z.boolean(),
  version: z.string().nullable(),
  source: z.enum(WORKER_GIT_EXECUTABLE_SOURCES),
  wingetAvailable: z.boolean(),
  checkedAt: z.iso.datetime({ offset: true }),
  issue: z.enum(WORKER_GIT_EXECUTABLE_ISSUES).nullable(),
  path: z
    .string()
    .min(1)
    .max(WORKER_GIT_EXECUTABLE_PATH_MAX_LENGTH)
    .nullable()
    .optional(),
  message: z
    .string()
    .min(1)
    .max(WORKER_GIT_EXECUTABLE_MESSAGE_MAX_LENGTH)
    .nullable()
    .optional(),
});

export type WorkerGitExecutableGetResult = z.output<
  typeof WorkerGitExecutableGetResultSchema
>;

export const WorkerGitExecutableGetErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z.enum(WORKER_GIT_EXECUTABLE_ERROR_CODES).optional(),
    retry: CanopyQueryRetryDirectiveSchema,
  });

export const WORKER_GIT_EXECUTABLE_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('worker', {
    'worker.git.executable.get': defineCanopyQuery({
      plane: 'worker',
      domain: 'git',
      version: 1,
      placement: 'target-selectable',
      params: WorkerGitExecutableGetParamsSchema,
      result: WorkerGitExecutableGetResultSchema,
      error: WorkerGitExecutableGetErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [WORKER_GIT_GRANTS.read],
    }),
  });
