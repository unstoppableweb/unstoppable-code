import 'server-only';

import { cookies } from 'next/headers';
import { cache } from 'react';
import type { CurrentSessionUser } from '@/lib/account/auth-gate-service';
import { getRequestSession } from '@/lib/account/request-session';
import { resolveCloudChatRoute } from '@/lib/cloud/cloud-chat-route';
import { respondCloudWorkspaces } from '@/lib/cloud/read-responses/workspaces';
import { respondPersonalCatalog } from '@/lib/tracked-workspaces/read-responses/personal-catalog';
import {
  SELECTION_COOKIE,
  decodeSelectionCookie,
} from './first-screen-cookies';
import type {
  FirstScreenPayload,
  FirstScreenRead,
  FirstScreenSelection,
} from './first-screen-payload';
import { listedCloudWorkspaces } from './chat-first-screen-target';
import {
  CLOUD_WORKSPACES_PATH,
  PERSONAL_CATALOG_PATH,
} from './first-screen-paths';
import {
  type FirstScreenLoad,
  firstScreenUser,
  readFirstScreenAll,
  settleFirstScreen,
  trackFirstScreenLoad,
} from './first-screen-read.server';

/**
 * The selection cookie's target, kept only while the account may still open
 * it: the project must be one this account lists, and the task must pass the
 * chat route's own access rule (`resolveCloudChatRoute`) and be a task of that
 * project. A task that fails leaves the project selected.
 */
export async function resolveFirstScreenSelection(
  user: CurrentSessionUser,
  workspacesRead: FirstScreenRead | undefined,
  raw: string | undefined,
): Promise<FirstScreenSelection | null> {
  const cookie = decodeSelectionCookie(raw, user.accountKey);
  if (cookie === null) return null;
  const workspace = listedCloudWorkspaces(workspacesRead).find(
    (candidate) =>
      candidate.externalId.toLowerCase() === cookie.workspaceExternalId,
  );
  if (workspace === undefined) return null;
  const project: FirstScreenSelection = {
    workspaceLocalId: `cloud:ws:${workspace.externalId}`,
  };
  const chatId = cookie.taskChatExternalId;
  const taskOfProject =
    chatId !== undefined &&
    workspace.chats.some(
      (chat) =>
        chat.externalId.toLowerCase() === chatId &&
        chat.taskChatExternalId === null,
    );
  if (chatId === undefined || !taskOfProject) return project;
  const route = await settleFirstScreen('chat-selection', () =>
    resolveCloudChatRoute(user, chatId),
  );
  return route?.kind === 'chat'
    ? { ...project, worktreeLocalId: `cloud:task:${route.chatId}` }
    : project;
}

/**
 * The app-wide first-screen data every signed-in route paints from: the
 * rail's cloud rows, the personal catalog, the Remote Control session, and
 * the chat selection the browser mirrored into a cookie. One per request; never rejects, and an unanswered read is left to
 * the browser.
 */
const readAppFirstScreen = cache(
  async (): Promise<FirstScreenPayload | null> => {
    try {
      // A browser guest has no first screen to read: its rail lists its own
      // task chats in the browser. The layout starts this before it knows who
      // is signed in, so nothing is read for an anonymous or missing session.
      const session = await getRequestSession();
      if (session === null || session.user.isAnonymous === true) return null;
      // The reads authenticate themselves, sharing one session read with the
      // account lookup, so neither waits for the other.
      const pendingReads = readFirstScreenAll([
        {
          name: 'cloud-workspaces',
          path: CLOUD_WORKSPACES_PATH,
          family: 'cloud',
          respond: respondCloudWorkspaces,
        },
        {
          name: 'personal-catalog',
          path: PERSONAL_CATALOG_PATH,
          family: 'account',
          respond: respondPersonalCatalog,
        },
      ]);
      const [user, cookieStore, reads] = await Promise.all([
        firstScreenUser(),
        cookies(),
        pendingReads,
      ]);
      if (user === null) return null;
      const selection = await resolveFirstScreenSelection(
        user,
        reads[CLOUD_WORKSPACES_PATH],
        cookieStore.get(SELECTION_COOKIE)?.value,
      );
      return {
        accountKey: user.accountKey,
        authGeneration: user.authGeneration,
        reads,
        selection,
      };
    } catch {
      return null;
    }
  },
);

export const loadAppFirstScreen = cache(
  (): FirstScreenLoad => trackFirstScreenLoad(readAppFirstScreen()),
);
