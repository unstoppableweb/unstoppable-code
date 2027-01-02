import { memo, useCallback, useRef, useState, type JSX } from 'react';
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
import { openBotWork } from '@/lib/bots/open-bot-work';
import { useChatTabRenderState, type ChatMessage } from '@/stores/chatStore';
import { localProposalChat } from './bot-proposal-rows';
import { useChatHere } from './resolve-chat-target';

const NO_MESSAGES: readonly ChatMessage[] = [];
const SAVE_FAILED = "Couldn't save. Try again.";

const offerLineByTranscript = new WeakMap<
  readonly ChatMessage[],
  string | null
>();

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
        openBotWork(botId, null, 'check_in_card');
      }}
    />
  );
}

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
  const { target } = useChatHere(localChat);
  const botId = target === null ? null : botIdForProjectId(target.projectId);
  const offers = call.kind === 'track' && botWorkCallOffersCheckIns(call);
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
              onOpen: () => openBotWork(botId, call.itemId, 'chat_line'),
            })}
      />
      {offers && botId !== null && isNewestOffer === true ? (
        <TrackingLineCheckInCard botId={botId} />
      ) : null}
    </div>
  );
});
