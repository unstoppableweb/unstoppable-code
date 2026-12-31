import type {
  CoworkWorkEntryData,
  WorkspaceType,
  WorktreeData,
} from '../types';
import type { ProjectType } from './project-discovery';

export type ProjectTask =
  | {
      readonly id: string;
      readonly createdAt: string;
      readonly runsIn: 'shared_folder';
      readonly record: CoworkWorkEntryData;
    }
  | {
      readonly id: string;
      readonly createdAt: string;
      readonly runsIn: 'worktree';
      readonly record: WorktreeData;
    };

export interface ProjectTaskOwner {
  readonly projectId: string;
  readonly type: ProjectType | WorkspaceType;
}

export interface ProjectTaskLookupReader {
  readWorkEntries(projectId: string): Promise<readonly CoworkWorkEntryData[]>;
  readWorktree(
    projectId: string,
    taskId: string,
  ): Promise<WorktreeData | undefined>;
}

export interface ProjectTaskListReader {
  readWorkEntries(projectId: string): Promise<readonly CoworkWorkEntryData[]>;
  readWorktrees(projectId: string): Promise<readonly WorktreeData[]>;
}

function sharedFolderTask(record: CoworkWorkEntryData): ProjectTask {
  return {
    id: record.id,
    createdAt: record.createdAt,
    runsIn: 'shared_folder',
    record,
  };
}

function worktreeTask(record: WorktreeData): ProjectTask {
  return {
    id: record.uuid,
    createdAt: record.createdAt,
    runsIn: 'worktree',
    record,
  };
}

export async function findProjectTask(
  { projectId, type }: ProjectTaskOwner,
  taskId: string,
  reader: ProjectTaskLookupReader,
): Promise<ProjectTask | undefined> {
  if (type === 'cowork') {
    const entry = (await reader.readWorkEntries(projectId)).find(
      (candidate) => candidate.id === taskId,
    );
    return entry && sharedFolderTask(entry);
  }
  const worktree = await reader.readWorktree(projectId, taskId);
  return worktree && worktreeTask(worktree);
}

export async function listProjectTasks(
  { projectId, type }: ProjectTaskOwner,
  reader: ProjectTaskListReader,
): Promise<ProjectTask[]> {
  return type === 'cowork'
    ? (await reader.readWorkEntries(projectId)).map(sharedFolderTask)
    : (await reader.readWorktrees(projectId)).map(worktreeTask);
}
