import type { PersistedChatTab } from '@canopy/desktop-shared/types';
import type { UsageLimitResumePrompt } from '@canopy/execution-engine/lib/usage-limit-resume-prompt';
import type {
  AutoResumeReason,
  AutoResumeMetadata,
} from '@canopy/agent-transcript/types';
import { isRootUserTurnBoundary } from '@canopy/agent-transcript/lib/turn-boundary';
import { computeUsageLimitResumePrompt } from '@canopy/execution-engine/lib/usage-limit-resume-prompt';
import { getModelCatalogProviderLabel } from '@canopy/protocol/models';
import { isSlackAmbientMessageId } from '@canopy/protocol/remote-control/channels';

export function buildTrustedAutoResume(
  tab: Pick<PersistedChatTab, 'messages' | 'interruptedTurns' | 'providerType'>,
  reason: AutoResumeReason,
  detectedAt?: number,
  interruptedUserMessageId?: string,
): UsageLimitResumePrompt & { autoResume: AutoResumeMetadata } {
  const boundary = [...tab.messages].reverse().find(isRootUserTurnBoundary);
  const openInterrupted = Object.entries(tab.interruptedTurns ?? {}).filter(
    ([, state]) => !state.resumedBy && !state.abandoned,
  );
  const anchor =
    interruptedUserMessageId ??
    openInterrupted.find(([id]) => id === boundary?.id)?.[0] ??
    boundary?.id;
  if (anchor && boundary?.id !== anchor)
    throw new Error('A newer user turn superseded this interruption.');
  if (isSlackAmbientMessageId(anchor) || isSlackAmbientMessageId(boundary?.id))
    throw new Error(
      "A turn that answered someone else's Slack message isn't resumed.",
    );
  if (
    boundary?.userMessageSource === 'auto_resume' &&
    !interruptedUserMessageId &&
    !openInterrupted.some(([id]) => id === boundary.id)
  )
    throw new Error('This automatic resume has no current interruption.');
  if (boundary && detectedAt !== undefined && boundary.timestamp > detectedAt)
    throw new Error('A newer user turn superseded this interruption.');
  const interruption = anchor ? tab.interruptedTurns?.[anchor] : undefined;
  if (interruption?.resumedBy || interruption?.abandoned)
    throw new Error('This interrupted turn has already been resumed.');
  const prompt = computeUsageLimitResumePrompt(
    tab.messages.filter(
      (message) => !message.parentBlockId && !message.parentToolUseId,
    ),
  );
  return {
    ...prompt,
    autoResume: {
      reason,
      ...(tab.providerType
        ? { providerName: getModelCatalogProviderLabel(tab.providerType) }
        : {}),
      ...(anchor ? { resumesUserMessageId: anchor } : {}),
      resendsUserMessage: prompt.resendsUserMessage,
    },
  };
}

interface ResumedChat {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

const resumingChats = new Map<string, Promise<boolean>>();

const chatKey = (target: ResumedChat): string =>
  `${target.projectId}\0${target.worktreeId}\0${target.chatId}`;

export function claimTrustedChatResume(
  target: ResumedChat,
): ((resumed: boolean) => void) | undefined {
  const key = chatKey(target);
  if (resumingChats.has(key)) return undefined;
  let end: (resumed: boolean) => void = () => undefined;
  resumingChats.set(
    key,
    new Promise((resolve) => {
      end = resolve;
    }),
  );
  return (resumed) => {
    resumingChats.delete(key);
    end(resumed);
  };
}

export const RESUME_JOIN_LIMIT_MS = 30_000;

export async function claimOrJoinChatResume(
  target: ResumedChat,
): Promise<((resumed: boolean) => void) | 'resumed' | undefined> {
  let limit: ReturnType<typeof setTimeout> | undefined;
  const limitReached = new Promise<undefined>((resolve) => {
    limit = setTimeout(() => resolve(undefined), RESUME_JOIN_LIMIT_MS);
  });
  try {
    for (;;) {
      const release = claimTrustedChatResume(target);
      if (release) return release;
      const resumed = await Promise.race([
        resumingChats.get(chatKey(target)),
        limitReached,
      ]);
      if (resumed === undefined) return undefined;
      if (resumed) return 'resumed';
    }
  } finally {
    clearTimeout(limit);
  }
}
