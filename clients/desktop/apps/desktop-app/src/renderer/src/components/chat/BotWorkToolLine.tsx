import { memo, useCallback, useMemo, useRef, useState, type JSX } from 'react';
import { useOptionalCanopyClient } from '@canopy/app-state';
import { botIdForProjectId } from '@canopy/protocol/chat-targets';
import {
  BotCheckInCard,
  BotSuggestionLine,
  BotWorkLine,
  botWorkCallOffersCheckIns,
  readBotWorkToolCall,
  type BotWorkSuggestCall,
  type BotWorkTrackCall,
} from '@canopy/ui-shared/components/bots';
import {
  formatBotActiveHours,
  useBotWorkRecord,
} from '@canopy/ui-app/bots/work';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { brand } from '@/lib/brand';
import { openBotWorkPanelFromChat } from '@/components/bots/DesktopBotWork';
import { useChatTabRenderState, type ChatMessage } from '@/stores/chatStore';
import { localProposalChat } from './bot-proposal-rows';
import { resolveChat } from './resolve-chat-target';

const NO_MESSAGES: readonly ChatMessage[] = [];
const SAVE_FAILED = "Couldn't save. Try again.";

// One scan per transcript snapshot, shared by every tracking line of the chat.
const offerLineByTranscript = new WeakMap<
  readonly ChatMessage[],
  string | null
>();

/**
 * The newest tracking line in a chat whose result offered check-ins: the only
 * line that may show the card.
 */
function newestOfferLine(messages: readonly ChatMessage[]): string | null {
  const cached = offerLineByTranscript.get(messages);
  if (cached !== undefined) return cached;
  const names = new Map<string, string>();
  let newest: string | null = null;
  for (const message of messages) {
    for (const block of message.blocks) {
      if (block.type === 'tool_use') names.set(block.toolUseId, block.toolName);
      else if (block.type === 'tool_result') {
        const toolName = names.get(block.toolUseId);
        if (toolName === undefined) continue;
        const call = readBotWorkToolCall(
          toolName,
          { output: block.output, isError: block.isError === true },
          brand.tools.namespace,
        );
        if (call?.kind === 'track' && botWorkCallOffersCheckIns(call))
          newest = block.toolUseId;
      }
    }
  }
  offerLineByTranscript.set(messages, newest);
  return newest;
}

/**
 * The check-in card under the newest tracking line that offered it, while
 * the Bot's live settings still say off and not dismissed. Turn on check-ins
 * and Not now save through the host's client; either hides the card.
 */
function TrackingLineCheckInCard({
  botId,
}: {
  botId: string;
}): JSX.Element | null {
  const client = useOptionalCanopyClient();
  const bots = client?.capabilities.bots === true ? client.bots : undefined;
  const { state, refresh } = useBotWorkRecord(bots, botId);
  const [answered, setAnswered] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const saving = useRef(false);
  const canSetCheckIns = bots?.setBotCheckIns !== undefined;

  const save = useCallback(
    (
      change: { enabled: true; surface: 'chat_card' } | { dismissOffer: true },
    ): void => {
      const pending = saving.current
        ? undefined
        : bots?.setBotCheckIns?.(botId, change);
      if (pending === undefined) return;
      saving.current = true;
      setBusy(true);
      setProblem(null);
      void pending
        .then((saved) => {
          if (saved) setAnswered(true);
          else setProblem(SAVE_FAILED);
          refresh();
        })
        .catch((error: unknown) => {
          reportClientAppError(error);
          setProblem(SAVE_FAILED);
        })
        .finally(() => {
          saving.current = false;
          setBusy(false);
        });
    },
    [botId, bots, refresh],
  );

  if (
    answered ||
    !canSetCheckIns ||
    state.status !== 'ready' ||
    state.checkIns.enabled ||
    state.checkIns.offerDismissed
  )
    return null;
  return (
    <BotCheckInCard
      hoursLabel={formatBotActiveHours(state.checkIns.activeHours)}
      busy={busy}
      problem={problem}
      onNotNow={() => save({ dismissOffer: true })}
      onTurnOn={() => {
        save({ enabled: true, surface: 'chat_card' });
        openBotWorkPanelFromChat(botId, null, 'check_in_card');
      }}
    />
  );
}

/**
 * A Bot's TrackWork call as one quiet line, "Tracking" or "Updated" with
 * Open, and under the newest one that offered it the check-in card; a
 * granted Suggest as the "Suggestion" line. Open and the card show only in
 * this computer's own chat of a Bot.
 */
export const BotWorkToolLine = memo(function BotWorkToolLine({
  call,
  toolUseId,
  chatId,
}: {
  call: BotWorkTrackCall | BotWorkSuggestCall;
  toolUseId: string | undefined;
  chatId: string | undefined;
}): JSX.Element {
  const localChat = localProposalChat(chatId);
  const target = useMemo(
    () => (localChat ? (resolveChat(localChat)?.target ?? null) : null),
    [localChat],
  );
  const botId = target === null ? null : botIdForProjectId(target.projectId);
  const offers = call.kind === 'track' && botWorkCallOffersCheckIns(call);
  // Only whether this line is the chat's newest offer, so other commits don't
  // re-render it.
  const isNewestOffer = useChatTabRenderState(
    offers && botId !== null ? target : null,
    ({ tab }) =>
      toolUseId !== undefined &&
      newestOfferLine(tab?.messages ?? NO_MESSAGES) === toolUseId,
  );

  if (call.kind === 'suggest') return <BotSuggestionLine />;
  return (
    <div className="flex flex-col gap-2">
      <BotWorkLine
        created={call.created}
        title={call.title}
        {...(botId === null
          ? {}
          : {
              onOpen: () =>
                openBotWorkPanelFromChat(botId, call.itemId, 'chat_line'),
            })}
      />
      {offers && botId !== null && isNewestOffer === true ? (
        <TrackingLineCheckInCard botId={botId} />
      ) : null}
    </div>
  );
});
