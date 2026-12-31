import type {
  BotChatAddress,
  BotChatRow,
} from '@canopy/desktop-shared/lib/bot-discovery';
import type {
  ProjectChatAddress,
  ProjectChatRow,
  ProjectType,
} from '@canopy/desktop-shared/lib/project-discovery';
import { resolveCoworkWorkspaceId } from '../lib/cowork-migration-map';
import type { ProjectDiscoveryCaller } from './index';
import { DiscoveryError } from './errors';
import {
  requireAuthorizedProject,
  type AuthorizedProject,
  type AuthorizedProjectIdentity,
} from './owner-policy';
import type { CoreChatTabFacts } from '@canopy/protocol/canopy-core';
import { listDiscoverableTaskIds, readTaskChatRow } from './chats-list';
import {
  readTaskChatTargets,
  readTaskWatcherChats,
  type WatcherChat,
} from './runtime-state';

export class AuthorizedChatNotFoundError extends DiscoveryError {
  constructor(message: string) {
    super('not_found', message);
    this.name = 'AuthorizedChatNotFoundError';
  }
}

export interface ChatReadScope {
  workspaceId: string;
  worktreeId: string;
  chatId: string;
}

export type ChatTurnOutcomes = NonNullable<CoreChatTabFacts['turnOutcomes']>;

export interface AuthorizedChatRead {
  address: ProjectChatAddress;
  projectType: ProjectType;
  scope: ChatReadScope;
  row: ProjectChatRow;
  turnOutcomes: ChatTurnOutcomes;
}

export interface BotChatReadContext {
  kind: 'bot';
  address: BotChatAddress;
  projectType: 'cowork';
  scope: ChatReadScope;
  row: BotChatRow;
  turnOutcomes: ChatTurnOutcomes;
}

export type ChatReadAddress = ProjectChatAddress | BotChatAddress;

export type ChatReadContext = AuthorizedChatRead | BotChatReadContext;

export interface AuthorizedWatcherChatIdentity {
  scope: ChatReadScope;
  createdAt: string;
  inputs: WatcherChat['inputs'];
  queuedInputs: WatcherChat['queuedInputs'];
}

export function watcherChatIdentity(
  workspaceId: string,
  taskId: string,
  chats: readonly WatcherChat[],
  chatId: string,
): AuthorizedWatcherChatIdentity | undefined {
  const chat = chats.find((candidate) => candidate.chatId === chatId);
  if (!chat) return undefined;
  return {
    scope: { workspaceId, worktreeId: taskId, chatId: chat.chatId },
    createdAt: chat.createdAt,
    inputs: chat.inputs,
    queuedInputs: chat.queuedInputs,
  };
}

export async function resolveAuthorizedWatcherChat(
  address: ProjectChatAddress,
  project: AuthorizedProjectIdentity,
  task: { id: string },
): Promise<AuthorizedWatcherChatIdentity> {
  if (task.id !== address.taskId)
    throw new DiscoveryError('not_found', 'Task was not found.');
  const identity = watcherChatIdentity(
    resolveCoworkWorkspaceId(project.projectId),
    address.taskId,
    await readTaskWatcherChats(project.projectId, address.taskId, {
      askOnce: true,
    }),
    address.chatId,
  );
  if (!identity) throw new DiscoveryError('not_found', 'Chat was not found.');
  return identity;
}

export async function resolveAuthorizedChatRead(
  address: ProjectChatAddress,
  caller: ProjectDiscoveryCaller,
): Promise<AuthorizedChatRead> {
  const project = await authorizeChatTask(address, caller);
  const read = await readTaskChatRow(
    project.projectId,
    address.taskId,
    address.chatId,
  );
  if (!read) throw new AuthorizedChatNotFoundError('Chat was not found.');
  return {
    address: {
      projectId: project.projectId,
      taskId: address.taskId,
      chatId: read.row.chatId,
    },
    projectType: project.type,
    scope: {
      workspaceId: resolveCoworkWorkspaceId(project.projectId),
      worktreeId: address.taskId,
      chatId: read.row.chatId,
    },
    row: read.row,
    turnOutcomes: read.turnOutcomes,
  };
}

async function authorizeChatTask(
  address: ProjectChatAddress,
  caller: ProjectDiscoveryCaller,
): Promise<AuthorizedProject> {
  const project = await requireAuthorizedProject(address.projectId, caller);
  if (project.readiness === 'unavailable')
    throw new DiscoveryError(
      'execution_failed',
      'Project inventory could not be read.',
    );
  const taskIds = await listDiscoverableTaskIds(
    project.projectId,
    project.type,
  );
  if (!taskIds.includes(address.taskId))
    throw new AuthorizedChatNotFoundError('Task was not found.');
  return project;
}

export interface AuthorizedChatTarget {
  address: ProjectChatAddress;
  projectType: ProjectType;
  scope: ChatReadScope;
  title: string;
  acceptsInput: boolean;
}

export async function resolveAuthorizedChatTarget(
  address: ProjectChatAddress,
  caller: ProjectDiscoveryCaller,
): Promise<AuthorizedChatTarget> {
  const project = await authorizeChatTask(address, caller);
  const { targets } = await readTaskChatTargets(
    project.projectId,
    address.taskId,
  );
  const target = targets.find(({ chatId }) => chatId === address.chatId);
  if (!target) throw new AuthorizedChatNotFoundError('Chat was not found.');
  return {
    address: {
      projectId: project.projectId,
      taskId: address.taskId,
      chatId: target.chatId,
    },
    projectType: project.type,
    scope: {
      workspaceId: resolveCoworkWorkspaceId(project.projectId),
      worktreeId: address.taskId,
      chatId: target.chatId,
    },
    title: target.title,
    acceptsInput: target.acceptsInput,
  };
}
