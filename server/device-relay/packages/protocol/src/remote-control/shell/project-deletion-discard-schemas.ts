import { z } from 'zod';
import {
  MANAGED_FOLDER_PATH_MAX_LENGTH,
  MANAGED_FOLDER_REPOSITORIES_MAX,
  type ConfirmedRepositories,
  type ProjectDeletionDiscardDescription,
} from './project-deletion-discard';
import { WorktreeDiscardDescriptionSchema } from './worktree-discard-schemas';

const repositoryPath = z.string().min(1).max(MANAGED_FOLDER_PATH_MAX_LENGTH);

export const ConfirmedRepositoriesSchema: z.ZodType<ConfirmedRepositories> =
  z.strictObject({
    paths: z.array(repositoryPath).max(MANAGED_FOLDER_REPOSITORIES_MAX),
    searchIncomplete: z.literal(true).optional(),
  });

export const ProjectDeletionDiscardDescriptionSchema: z.ZodType<ProjectDeletionDiscardDescription> =
  z.object({
    version: z.literal(1),
    workspaceId: z.string(),
    status: z.enum(['discardable', 'refused']),
    items: z
      .array(
        z.object({
          worktreeName: z.string().max(1024).optional(),
          description: WorktreeDiscardDescriptionSchema,
        }),
      )
      .max(500),
    pendingRecovery: z
      .array(
        z.object({
          operationId: z.string().uuid(),
          confirmation: z.string().regex(/^[a-f0-9]{64}$/),
        }),
      )
      .max(500)
      .optional(),
    managedFolder: z
      .object({
        repositories: z
          .array(z.object({ path: repositoryPath }))
          .max(MANAGED_FOLDER_REPOSITORIES_MAX),
        search: z.enum(['complete', 'unreadable', 'limit']),
      })
      .optional(),
    interruptedDeletion: z
      .object({ operationId: z.string().uuid() })
      .optional(),
  });
