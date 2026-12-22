'use client';

import { useCallback, useEffect, useRef, useState, type JSX } from 'react';
import type { BotWorkApplyOutcome, BotsClient } from '@canopy/app-core';
import type {
  BotWorkItem,
  BotWorkLink,
  BotWorkPersonStatus,
} from '@canopy/protocol/canopy-core';
import { BOT_WORK_COPY } from './bot-work-copy';
import { BotWorkPanel, type BotWorkPanelState } from './BotWorkPanel';
import type { BotWorkItemActions } from './BotWorkItemView';

/**
 * A Bot's work record through the host's `BotsClient`: read on mount, again
 * whenever the client says Bot state may have changed (a write, the window
 * focused), and on demand.
 */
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
            ? // A failed refresh keeps rows already shown.
              previous.status === 'ready'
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
    refresh();
    return bots?.subscribe(refresh);
  }, [bots, refresh]);
  return { state, refresh };
}

export interface BotWorkPanelConnectedProps {
  readonly bots: BotsClient | undefined;
  readonly botId: string;
  readonly selectedItemId: string | null;
  readonly onSelectItem: (itemId: string | null) => void;
  readonly onClose: () => void;
  readonly originLabel?: (item: BotWorkItem) => string | null;
  readonly onOpenLink?: (item: BotWorkItem, link: BotWorkLink) => void;
  readonly onOpenOrigin?: (item: BotWorkItem) => void;
  /** After the person changed an item or turned check-ins on (telemetry). */
  readonly onChanged?: (
    event:
      | { readonly kind: 'status'; readonly status: BotWorkPersonStatus }
      | { readonly kind: 'deleted' }
      | { readonly kind: 'check_ins_on' },
  ) => void;
  readonly testIdPrefix?: string;
}

/**
 * A Bot's Work panel over the host's client. The person's actions show only
 * where the client offers them (`applyBotWork`), so a read-only host (web
 * Remote Control) shows the same panel without them.
 */
export function BotWorkPanelConnected({
  bots,
  botId,
  selectedItemId,
  onSelectItem,
  onClose,
  originLabel,
  onOpenLink,
  onOpenOrigin,
  onChanged,
  testIdPrefix,
}: BotWorkPanelConnectedProps): JSX.Element {
  const { state, refresh } = useBotWorkRecord(bots, botId);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => {
    setProblem(null);
  }, [selectedItemId]);

  const canApply = bots?.applyBotWork !== undefined;
  const canSetCheckIns = bots?.setBotCheckIns !== undefined;
  const failed: BotWorkApplyOutcome = { ok: false, reason: 'failed' };
  const run = useCallback(
    async (
      write: () => Promise<
        { ok: true } | { ok: false; reason: 'changed' | 'failed' }
      >,
      after: () => void,
    ): Promise<void> => {
      setBusy(true);
      setProblem(null);
      const outcome = await write();
      setBusy(false);
      if (outcome.ok) after();
      else
        setProblem(
          outcome.reason === 'changed'
            ? BOT_WORK_COPY.changed
            : BOT_WORK_COPY.saveFailed,
        );
      refresh();
    },
    [refresh],
  );

  const actions: BotWorkItemActions | undefined = !canApply
    ? undefined
    : {
        setStatus: (item, status) =>
          run(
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
            async () =>
              (await bots?.applyBotWork?.(botId, {
                kind: 'delete',
                itemId: item.itemId,
                expectedRevision: item.revision,
              })) ?? failed,
            () => {
              onSelectItem(null);
              onChanged?.({ kind: 'deleted' });
            },
          ),
        ...(!canSetCheckIns
          ? {}
          : {
              turnOnCheckIns: () =>
                run(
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

  return (
    <BotWorkPanel
      state={state}
      selectedItemId={selectedItemId}
      onSelectItem={onSelectItem}
      onClose={onClose}
      onRetry={refresh}
      {...(actions === undefined ? {} : { actions })}
      busy={busy}
      problem={problem}
      {...(originLabel === undefined ? {} : { originLabel })}
      {...(onOpenLink === undefined ? {} : { onOpenLink })}
      {...(onOpenOrigin === undefined ? {} : { onOpenOrigin })}
      {...(testIdPrefix === undefined ? {} : { testIdPrefix })}
    />
  );
}
