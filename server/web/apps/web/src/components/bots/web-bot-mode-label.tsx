'use client';

import { createContext, useCallback, useContext, type JSX } from 'react';
import type { BotModeRead } from '@canopy/app-core';
import { botIdForProjectId } from '@canopy/protocol/chat-targets';
import { BotModeReadOnlyLabel } from '@canopy/ui-app/bots';
import { useAgentSentReceivingContext } from '@canopy/ui-shared';
import { useWebBotRead } from './use-web-bot-read';

export interface WebBotModeSource {
  readonly connected: boolean;
  readonly read: (botId: string) => Promise<BotModeRead | null>;
  readonly subscribe: (listener: () => void) => () => void;
}

export const WebBotModeContext = createContext<WebBotModeSource | undefined>(
  undefined,
);

export function WebBotModeLabel({
  projectId,
}: {
  readonly projectId: string | undefined;
}): JSX.Element | null {
  const source = useContext(WebBotModeContext);
  const context = useAgentSentReceivingContext();
  const botId =
    projectId !== undefined
      ? botIdForProjectId(projectId)
      : context.kind === 'bot'
        ? context.botId
        : null;
  if (source === undefined || botId === null) return null;
  return <WebBotModeLabelBody key={botId} source={source} botId={botId} />;
}

function WebBotModeLabelBody({
  source,
  botId,
}: {
  readonly source: WebBotModeSource;
  readonly botId: string;
}): JSX.Element | null {
  const { read } = source;
  const readMode = useCallback(
    async (id: string): Promise<BotModeRead | null> => {
      const reply = await read(id);
      return reply?.status === 'unreadable' ? null : reply;
    },
    [read],
  );
  const { reply, failed, retry } = useWebBotRead(readMode, botId, {
    keepLastReply: true,
    subscribe: source.subscribe,
  });
  if (source.connected && failed)
    return <BotModeReadOnlyLabel view={null} onRetry={retry} />;
  if (
    reply === undefined ||
    (reply === null && !source.connected) ||
    reply?.status === 'off' ||
    reply?.status === 'unsupported'
  )
    return null;
  return (
    <BotModeReadOnlyLabel
      view={reply?.status === 'ok' ? reply.botMode : null}
      onRetry={retry}
    />
  );
}
