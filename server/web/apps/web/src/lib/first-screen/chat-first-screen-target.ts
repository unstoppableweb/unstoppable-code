import type {
  FirstScreenRead,
  FirstScreenSelection,
} from './first-screen-payload';
import { firstScreenBody } from './first-screen-payload';

/**
 * Which cloud project the chat surface opens on, worked out from the
 * workspace listing alone so the server (deciding what to read) and the
 * browser (deciding what it hydrates with) agree. Browser- and server-safe.
 */

interface ListedChat {
  readonly externalId: string;
  readonly taskChatExternalId: string | null;
}

export interface ListedCloudWorkspace {
  readonly externalId: string;
  readonly chats: readonly ListedChat[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** The workspaces a `/cloud/workspaces` read lists, in its order. */
export function listedCloudWorkspaces(
  read: FirstScreenRead | undefined,
): readonly ListedCloudWorkspace[] {
  const body = firstScreenBody(read);
  if (!isRecord(body) || !Array.isArray(body.workspaces)) return [];
  return body.workspaces.flatMap((workspace: unknown) => {
    if (!isRecord(workspace) || typeof workspace.externalId !== 'string') {
      return [];
    }
    const chats = Array.isArray(workspace.chats)
      ? workspace.chats.flatMap((chat: unknown): ListedChat[] =>
          isRecord(chat) && typeof chat.externalId === 'string'
            ? [
                {
                  externalId: chat.externalId,
                  taskChatExternalId:
                    typeof chat.taskChatExternalId === 'string'
                      ? chat.taskChatExternalId
                      : null,
                },
              ]
            : [],
        )
      : [];
    return [{ externalId: workspace.externalId, chats }];
  });
}

/**
 * The task `/chat/<chatId>` opens: the chat's own task, or the task it is a
 * tab of when that task is listed beside it.
 */
export function chatRouteSelection(
  workspaces: readonly ListedCloudWorkspace[],
  chatId: string,
): FirstScreenSelection | null {
  for (const workspace of workspaces) {
    const chat = workspace.chats.find((row) => row.externalId === chatId);
    if (chat === undefined) continue;
    const taskId =
      chat.taskChatExternalId !== null &&
      workspace.chats.some((row) => row.externalId === chat.taskChatExternalId)
        ? chat.taskChatExternalId
        : chat.externalId;
    return {
      workspaceLocalId: `cloud:ws:${workspace.externalId}`,
      worktreeLocalId: `cloud:task:${taskId}`,
    };
  }
  return null;
}

/**
 * The project of `selection`, or with none the project the chat surface's
 * default target lands in: the first listed project with a task, else the
 * first listed project.
 */
export function chatFirstScreenProject(
  workspaces: readonly ListedCloudWorkspace[],
  selection: FirstScreenSelection | null,
): string | undefined {
  if (selection !== null) {
    return workspaces.find(
      (workspace) =>
        `cloud:ws:${workspace.externalId}` === selection.workspaceLocalId,
    )?.externalId;
  }
  return (
    workspaces.find((workspace) => workspace.chats.length > 0) ?? workspaces[0]
  )?.externalId;
}
