import { useCallback, useRef } from 'react';
import type { BotsClient } from '@canopy/app-core';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type { BotRecord } from '@canopy/protocol/canopy-core/core';
import {
  isSameWorkspaceContext,
  serializeWorkspaceContext,
  type WorkspaceContext,
} from '@canopy/protocol/workspace-context';
import { organizationProjectsAvailable } from '@/hooks/useCanopyOrgProjectsEnabled';
import {
  isWorkspaceContextSelectionRestoring,
  subscribeWorkspaceContextSelectionRestoration,
} from '@/lib/workspaceContextSelection';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';

function selectionRestored(): Promise<void> {
  if (!isWorkspaceContextSelectionRestoring()) return Promise.resolve();
  return new Promise((resolve) => {
    const stop = subscribeWorkspaceContextSelectionRestoration((): void => {
      if (isWorkspaceContextSelectionRestoring()) return;
      stop();
      resolve();
    });
  });
}

async function followBotScope(target: WorkspaceContext): Promise<void> {
  if (!organizationProjectsAvailable()) return;
  const store = useWorkspaceContextStore.getState();
  if (!store.hydrated) await store.hydrate();
  const current = useWorkspaceContextStore.getState();
  if (
    !current.hydrated ||
    isSameWorkspaceContext(current.state.context, target)
  )
    return;
  try {
    await current.setContext(target);
  } catch (error) {
    reportClientAppError(error);
    return;
  }
  await selectionRestored();
}

export function useBotScopeMove(
  bots: BotsClient | undefined,
): ((bot: BotRecord, target: WorkspaceContext) => Promise<boolean>) | null {
  const attempt = useRef<{ target: string; key: string } | null>(null);
  const editBot = bots?.editBot;
  const move = useCallback(
    async (bot: BotRecord, target: WorkspaceContext): Promise<boolean> => {
      if (editBot === undefined) return false;
      const request = `${bot.botId}\n${bot.revision}\n${serializeWorkspaceContext(target)}`;
      if (attempt.current?.target !== request)
        attempt.current = {
          target: request,
          key: globalThis.crypto.randomUUID(),
        };
      const result = await editBot({
        botId: bot.botId,
        expectedRevision: bot.revision,
        idempotencyKey: attempt.current.key,
        ownerScope: target,
      });
      if (!result.ok) return false;
      await followBotScope(target);
      return true;
    },
    [editBot],
  );
  return editBot === undefined ? null : move;
}
