import { z } from 'zod';
import { CanopyJsonValueSchema } from '../../errors';

export const CORE_WORKSPACE_EVENT_FAMILY = 'core.workspace';
export const CORE_WORKSPACE_COMMITTED_EVENT = 'core.workspace.committed';
export const CORE_WORKSPACE_INVALIDATED_EVENT = 'core.workspace.invalidated';
export const CORE_WORKSPACE_CHANGED_EVENT = 'core.workspace.changed';

export const CORE_WORKSPACE_EVENT_NAMES = [
  CORE_WORKSPACE_COMMITTED_EVENT,
  CORE_WORKSPACE_INVALIDATED_EVENT,
  CORE_WORKSPACE_CHANGED_EVENT,
] as const;

const id = z.string().min(1).max(512);
const commit = z.string().min(1).max(128);

export const CORE_WORKSPACE_CHANGE_KINDS = [
  'index',
  'workspace',
  'worktreeList',
  'worktree',
] as const;

export const CoreWorkspaceCommittedChangeSchema = z
  .object({
    workspaceId: id.optional(),
    worktreeId: id.optional(),
    kind: z.enum(CORE_WORKSPACE_CHANGE_KINDS),
    revision: z.number().int().nonnegative(),
  })
  .catchall(CanopyJsonValueSchema);

export const CORE_WORKSPACE_COMMITTED_FILE_KINDS = [
  'index',
  'index-backup',
  'manifest',
  'worktrees',
] as const;

export const CoreWorkspaceCommittedFileSchema = z
  .object({
    kind: z.enum(CORE_WORKSPACE_COMMITTED_FILE_KINDS),
    workspaceId: id.optional(),
  })
  .catchall(CanopyJsonValueSchema);

export const CoreWorkspaceCommittedPayloadSchema = z
  .object({
    commit,
    changes: z.array(CoreWorkspaceCommittedChangeSchema).max(4096),
    files: z.array(CoreWorkspaceCommittedFileSchema).max(1024).optional(),
    publishedBy: id.optional(),
  })
  .catchall(CanopyJsonValueSchema);
export type CoreWorkspaceCommittedPayload = z.output<
  typeof CoreWorkspaceCommittedPayloadSchema
>;

export const CORE_WORKSPACE_INVALIDATION_REASONS = [
  'uncertain',
  'recovered',
] as const;

export const CoreWorkspaceInvalidatedPayloadSchema = z
  .object({
    reason: z.enum(CORE_WORKSPACE_INVALIDATION_REASONS),
    commits: z.array(commit).max(1024).optional(),
  })
  .catchall(CanopyJsonValueSchema);
export type CoreWorkspaceInvalidatedPayload = z.output<
  typeof CoreWorkspaceInvalidatedPayloadSchema
>;

export const CoreWorkspaceChangedPayloadSchema = z
  .object({
    chatId: id.optional(),
  })
  .catchall(CanopyJsonValueSchema);
export type CoreWorkspaceChangedPayload = z.output<
  typeof CoreWorkspaceChangedPayloadSchema
>;
