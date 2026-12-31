import type {
  BotChatAddress,
  BotChatRow,
} from '@canopy/desktop-shared/lib/bot-discovery';
import type {
  ProjectChatAddress,
  ProjectChatRow,
  ProjectType,
} from '@canopy/desktop-shared/lib/project-discovery';
import type {
  ChatStateSnapshot,
  PersistedChatTab,
} from '@canopy/desktop-shared/types';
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

/** A task or chat miss under a target whose project or Bot was authorized. */
export class AuthorizedChatNotFoundError extends DiscoveryError {
  constructor(message: string) {
    super('not_found', message);
    this.name = 'AuthorizedChatNotFoundError';
  }
}

/** The canonical transcript scope of one retained chat. */
export interface ChatReadScope {
  workspaceId: string;
  worktreeId: string;
  chatId: string;
}

/** CAN-10128: how a chat's newest turns ended, newest first (capped). */
export type ChatTurnOutcomes = NonNullable<CoreChatTabFacts['turnOutcomes']>;

/**
 * CAN-10128: one authorized project chat as transcript readers read it, from
 * the route-following row read. No tab or snapshot: every reader decides
 * from these fields only.
 */
export interface AuthorizedChatRead {
  address: ProjectChatAddress;
  projectType: ProjectType;
  scope: ChatReadScope;
  row: ProjectChatRow;
  turnOutcomes: ChatTurnOutcomes;
}

/**
 * A bot read target keeps its public bot address while projecting the same
 * main-only chat state used by project transcript readers.
 */
export interface BotChatReadContext {
  kind: 'bot';
  address: BotChatAddress;
  projectType: 'cowork';
  scope: ChatReadScope;
  tab: PersistedChatTab;
  snapshot: ChatStateSnapshot;
  row: BotChatRow;
  /** From the legacy tab, through the same reduction as the core facts. */
  turnOutcomes: ChatTurnOutcomes;
}

/** The address union is discriminated by its projectId or botId property. */
export type ChatReadAddress = ProjectChatAddress | BotChatAddress;

/**
 * A fully resolved transcript context for either a project or a bot chat.
 * Readers never see a Bot's main-only tab or snapshot.
 */
export type ChatReadContext =
  | AuthorizedChatRead
  | Omit<BotChatReadContext, 'tab' | 'snapshot'>;

/**
 * CAN-10128: one authorized chat as App Advisor chat watchers read it: the
 * transcript scope, the chat's creation time and the watcher facts of
 * {@link WatcherChat}, the same shape on every route and target kind.
 */
export interface AuthorizedWatcherChatIdentity {
  scope: ChatReadScope;
  createdAt: string;
  inputs: WatcherChat['inputs'];
  queuedInputs: WatcherChat['queuedInputs'];
}

/** A watched chat in a read task, or undefined when it is not a chat tab there. */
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

/**
 * A trusted watcher already authorized the project; read only committed chat
 * state, through the daemon route when it serves the scope (CAN-10128).
 */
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
    await readTaskWatcherChats(project.projectId, address.taskId),
    address.chatId,
  );
  if (!identity) throw new DiscoveryError('not_found', 'Chat was not found.');
  return identity;
}

/**
 * CAN-10128: resolve an explicit project chat address for a transcript read,
 * through the same authorization as the other resolvers here (the
 * project's owner policy, a discoverable task, a chat tab of it), reading
 * the chat's row through `core.chat.snapshot.get` so it follows the
 * dispatcher's route (the daemon agent host or the in-process service).
 */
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

/**
 * The project of an explicit chat address, through the same owner policy as
 * discovery, with the task a discoverable task of that project. One check for
 * every project chat target.
 */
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

/** CAN-10128: one authorized project chat, as an agent send targets it. */
export interface AuthorizedChatTarget {
  address: ProjectChatAddress;
  projectType: ProjectType;
  scope: ChatReadScope;
  /** The stored title, not the custom title. */
  title: string;
  /** Not a file tab, not read-only and its session current. */
  acceptsInput: boolean;
}

/**
 * CAN-10128: resolve an explicit project chat address for an agent send,
 * steer or schedule, through the same authorization as
 * {@link resolveAuthorizedChatRead}, reading
 * the chat through `core.chat.snapshot.get` so it follows the dispatcher's
 * route (the daemon agent host or the in-process service). Only stored facts
 * are read; the send commit re-checks the tab.
 */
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
