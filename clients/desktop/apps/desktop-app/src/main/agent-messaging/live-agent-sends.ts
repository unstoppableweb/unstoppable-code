import { isDeepStrictEqual } from 'node:util';
import type { ChatSendMessageRequest } from '@canopy/desktop-shared/types';

const live = new Map<string, unknown>();

const sendKey = ({
  projectId,
  worktreeId,
  chatId,
  userMessageId,
}: ChatSendMessageRequest): string =>
  JSON.stringify([projectId, worktreeId, chatId, userMessageId]);

export async function runLiveAgentSend<Result>(
  request: ChatSendMessageRequest,
  run: () => Promise<Result>,
): Promise<Result> {
  const key = sendKey(request);
  const checked = structuredClone(request.agentSenderProvenance);
  live.set(key, checked);
  try {
    return await run();
  } finally {
    if (live.get(key) === checked) live.delete(key);
  }
}

export function isAgentSendLive(request: ChatSendMessageRequest): boolean {
  const checked = live.get(sendKey(request));
  return (
    checked !== undefined &&
    isDeepStrictEqual(checked, structuredClone(request.agentSenderProvenance))
  );
}
