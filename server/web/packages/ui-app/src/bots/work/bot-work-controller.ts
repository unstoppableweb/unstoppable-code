'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { BotWorkApplyOutcome, BotsClient } from '@canopy/app-core';
import type {
  BotWorkItem,
  BotWorkPersonStatus,
  BotWorkQuestion,
} from '@canopy/protocol/canopy-core';
import { botWorkQuestionId } from '@canopy/protocol/canopy-core';
import { BOT_WORK_COPY } from './bot-work-copy';
import type { BotWorkItemActions } from './BotWorkItemView';
import type { BotWorkPanelState } from './BotWorkPanel';

const failed: BotWorkApplyOutcome = { ok: false, reason: 'failed' };

export function useBotWorkRecord(
  bots: BotsClient | undefined,
  botId: string,
): { readonly state: BotWorkPanelState; readonly refresh: () => void } {
  const [state, setState] = useState<BotWorkPanelState>({ status: 'loading' });
  const generation = useRef(0);
  const refresh = useCallback((): void => {
    const reading = bots?.botWork?.(botId);
    if (reading === undefined) {
      setState({ status: 'failed' });
      return;
    }
    const current = ++generation.current;
    void reading
      .catch(() => null)
      .then((reply) => {
        if (current !== generation.current) return;
        setState((previous) =>
          reply === null || reply.status === 'unsupported'
            ? previous.status === 'ready'
              ? previous
              : { status: 'failed' }
            : {
                status: 'ready',
                items: reply.items,
                checkIns: reply.checkIns,
              },
        );
      });
  }, [bots, botId]);
  useEffect(() => {
    setState({ status: 'loading' });
    if (!bots?.botWork) return;
    refresh();
    const unsubscribe = bots.subscribe(refresh);
    return (): void => {
      generation.current += 1;
      unsubscribe();
    };
  }, [bots, refresh]);
  return { state, refresh };
}

export type BotWorkChange =
  | { readonly kind: 'status'; readonly status: BotWorkPersonStatus }
  | { readonly kind: 'deleted' }
  | { readonly kind: 'check_ins_on' };

export interface BotWorkControllerInput {
  readonly bots: BotsClient | undefined;
  readonly botId: string;
  readonly questions?: readonly BotWorkQuestion[] | undefined;
  readonly canAnswer: boolean;
  readonly record: ReturnType<typeof useBotWorkRecord>;
  readonly selectedItemId: string | null;
  readonly onSelectItem: (itemId: string | null) => void;
  readonly offline: boolean;
  readonly onChanged?: ((event: BotWorkChange) => void) | undefined;
}

export interface BotWorkController {
  readonly item: BotWorkItem | undefined;
  readonly actions: BotWorkItemActions | undefined;
  readonly busy: boolean;
  readonly problem: string | null;
  readonly pending: BotWorkQuestion | undefined;
  readonly canCompleteUnlinked: boolean;
}

export function useBotWorkController({
  bots,
  botId,
  questions,
  canAnswer,
  record: { state, refresh },
  selectedItemId,
  onSelectItem,
  offline,
  onChanged,
}: BotWorkControllerInput): BotWorkController {
  const [writing, setWriting] = useState<ReadonlySet<string>>(new Set());
  const [problems, setProblems] = useState<ReadonlyMap<string, string>>(
    new Map(),
  );
  const shownItemId = useRef<string | null>(null);
  const setProblem = useCallback(
    (itemId: string, message: string | null): void =>
      setProblems((previous) => {
        if (message === null && !previous.has(itemId)) return previous;
        const next = new Map(previous);
        if (message === null) next.delete(itemId);
        else next.set(itemId, message);
        return next;
      }),
    [],
  );
  useEffect(() => {
    shownItemId.current = selectedItemId;
    return (): void => {
      shownItemId.current = null;
      if (selectedItemId !== null) setProblem(selectedItemId, null);
    };
  }, [selectedItemId, setProblem]);

  const canApply = bots?.applyBotWork !== undefined;
  const canSetCheckIns = bots?.setBotCheckIns !== undefined;
  const run = useCallback(
    async (
      itemId: string,
      write: () => Promise<
        { ok: true } | { ok: false; reason: 'changed' | 'failed' }
      >,
      after: () => void,
    ): Promise<void> => {
      setWriting((previous) => new Set(previous).add(itemId));
      setProblem(itemId, null);
      const outcome = await write().catch(() => failed);
      setWriting((previous) => {
        const next = new Set(previous);
        next.delete(itemId);
        return next;
      });
      if (outcome.ok) after();
      else
        setProblem(
          itemId,
          outcome.reason === 'changed'
            ? BOT_WORK_COPY.changed
            : BOT_WORK_COPY.saveFailed,
        );
      refresh();
    },
    [refresh, setProblem],
  );

  const actions: BotWorkItemActions | undefined = !canApply
    ? undefined
    : {
        setStatus: (item, status) =>
          run(
            item.itemId,
            async () =>
              (await bots?.applyBotWork?.(botId, {
                kind: 'set_status',
                itemId: item.itemId,
                status,
                expectedRevision: item.revision,
              })) ?? failed,
            () => onChanged?.({ kind: 'status', status }),
          ),
        delete: (item) =>
          run(
            item.itemId,
            async () =>
              (await bots?.applyBotWork?.(botId, {
                kind: 'delete',
                itemId: item.itemId,
                expectedRevision: item.revision,
              })) ?? failed,
            () => {
              if (shownItemId.current === item.itemId) onSelectItem(null);
              onChanged?.({ kind: 'deleted' });
            },
          ),
        ...(!canSetCheckIns || selectedItemId === null
          ? {}
          : {
              turnOnCheckIns: () =>
                run(
                  selectedItemId,
                  async () =>
                    (await bots?.setBotCheckIns?.(botId, {
                      enabled: true,
                      surface: 'item',
                    }))
                      ? { ok: true }
                      : failed,
                  () => onChanged?.({ kind: 'check_ins_on' }),
                ),
            }),
      };

  const item =
    state.status === 'ready' && selectedItemId !== null
      ? state.items.find((entry) => entry.itemId === selectedItemId)
      : undefined;
  const pendingId =
    item?.status === 'needs_you'
      ? botWorkQuestionId(botId, item)
      : item?.status === 'active' && item.revision > 1
        ? botWorkQuestionId(botId, {
            itemId: item.itemId,
            revision: item.revision - 1,
          })
        : undefined;
  const matches =
    pendingId && canAnswer
      ? questions?.filter(
          ({ question }) =>
            !question.secret &&
            !question.secretRequest &&
            question.id === pendingId,
        )
      : undefined;
  const currentQuestion = matches?.length === 1 ? matches[0] : undefined;
  const [lastQuestion, setLastQuestion] = useState<BotWorkQuestion>();
  useEffect(() => {
    if (!offline)
      setLastQuestion((previous) =>
        previous?.requestId === currentQuestion?.requestId &&
        previous?.chatId === currentQuestion?.chatId
          ? previous
          : currentQuestion,
      );
  }, [offline, currentQuestion]);
  const pending =
    offline && pendingId && lastQuestion?.question.id === pendingId
      ? lastQuestion
      : currentQuestion;

  const canCompleteUnlinked =
    !offline &&
    item?.status === 'needs_you' &&
    questions?.every(
      ({ question }) => question.id !== botWorkQuestionId(botId, item),
    ) === true;

  return {
    item,
    actions,
    busy: selectedItemId !== null && writing.has(selectedItemId),
    problem:
      selectedItemId === null ? null : (problems.get(selectedItemId) ?? null),
    pending,
    canCompleteUnlinked,
  };
}
