import { z } from 'zod';
import { COWORK_HOME_WORKTREE_ID } from '../../../chat-targets';
import {
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../../errors';
import { CORE_WORK_ENTRY_READ_GRANT } from '../workEntry/lifecycle';

const id = z.string().min(1).max(512);

export const CoreWorkspaceTaskGetParamsSchema = z.strictObject({
  workspaceId: id,
  taskId: id,
});
export type CoreWorkspaceTaskGetParams = z.output<
  typeof CoreWorkspaceTaskGetParamsSchema
>;

export const CoreWorkspaceHomeTaskSchema = z.strictObject({
  kind: z.literal('home'),
  workspaceId: id,
  taskId: z.literal(COWORK_HOME_WORKTREE_ID),
  storageKey: z.literal(COWORK_HOME_WORKTREE_ID),
  ready: z.literal(true),
});

export const CoreWorkspaceSharedFolderTaskSchema = z.strictObject({
  kind: z.literal('shared_folder'),
  workspaceId: id,
  taskId: id,
  createdAt: z.string(),
  storageKey: id,
  ready: z.literal(true),
});

export const CoreWorkspaceWorktreeTaskSchema = z.strictObject({
  kind: z.literal('worktree'),
  workspaceId: id,
  taskId: id,
  createdAt: z.string(),
  storageKey: id,
  checkoutName: id,
  repositoryIds: z.array(id).nullable(),
  ready: z.boolean(),
});
export type CoreWorkspaceWorktreeTask = z.output<
  typeof CoreWorkspaceWorktreeTaskSchema
>;

export const CoreWorkspaceTaskRevisionsSchema = z.strictObject({
  manifest: z.string(),
  worktrees: z.string().nullable(),
  workEntries: z.string().nullable(),
});
export type CoreWorkspaceTaskRevisions = z.output<
  typeof CoreWorkspaceTaskRevisionsSchema
>;

export const CORE_WORKSPACE_TASK_UNAVAILABLE_REASONS = [
  'not_a_project',
  'project_missing',
  'project_unreadable',
  'worktrees_missing',
  'worktrees_unreadable',
  'work_entries_unreadable',
  'kind_not_allowed',
  'repositories_unknown',
] as const;
export type CoreWorkspaceTaskUnavailableReason =
  (typeof CORE_WORKSPACE_TASK_UNAVAILABLE_REASONS)[number];

export const CoreWorkspaceTaskGetResultSchema = z.discriminatedUnion('answer', [
  z.strictObject({
    answer: z.literal('found'),
    task: z.discriminatedUnion('kind', [
      CoreWorkspaceHomeTaskSchema,
      CoreWorkspaceSharedFolderTaskSchema,
      CoreWorkspaceWorktreeTaskSchema,
    ]),
    revisions: CoreWorkspaceTaskRevisionsSchema,
  }),
  z.strictObject({
    answer: z.literal('pending'),
    phase: z.enum(['creating', 'needs_repair']),
    task: CoreWorkspaceWorktreeTaskSchema,
    revisions: CoreWorkspaceTaskRevisionsSchema,
  }),
  z.strictObject({
    answer: z.literal('missing'),
    listsNotFound: z.array(z.enum(['worktrees', 'work_entries'])),
    revisions: CoreWorkspaceTaskRevisionsSchema,
  }),
  z.strictObject({
    answer: z.literal('ambiguous'),
    revisions: CoreWorkspaceTaskRevisionsSchema,
  }),
  z.strictObject({
    answer: z.literal('unavailable'),
    reason: z.enum(CORE_WORKSPACE_TASK_UNAVAILABLE_REASONS),
  }),
]);
export type CoreWorkspaceTaskGetResult = z.output<
  typeof CoreWorkspaceTaskGetResultSchema
>;

export const CORE_WORKSPACE_TASK_QUERY_DEFINITIONS = defineCanopyQueryRegistry(
  'core',
  {
    'core.workspace.task.get': defineCanopyQuery({
      plane: 'core',
      domain: 'workspace',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [
        'core.workspace.read',
        'core.worktree.read',
        CORE_WORK_ENTRY_READ_GRANT,
      ],
      params: CoreWorkspaceTaskGetParamsSchema,
      result: CoreWorkspaceTaskGetResultSchema,
      error: CanopyErrorPayloadSchema.extend({
        retry: CanopyQueryRetryDirectiveSchema,
      }),
    }),
  },
);
