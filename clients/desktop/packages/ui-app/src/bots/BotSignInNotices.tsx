'use client';

import { useCallback, useEffect, useRef, useState, type JSX } from 'react';
import type {
  BotSignInNotice,
  BotSignInResolution,
  BotsClient,
} from '@canopy/app-core';
import { Notice, NoticeButton } from '@canopy/ui-shared/primitives/Notice';
import { formatRelativeTime } from '@canopy/ui-shared/lib/format-relative-time';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { BOT_SIGN_IN_COPY, botSignInSite } from './bots-copy';

export type BotSignInsState =
  | { readonly status: 'loading' }
  | { readonly status: 'unavailable' }
  | { readonly status: 'ready'; readonly items: readonly BotSignInNotice[] };

export function useBotSignIns(
  bots: BotsClient | undefined,
  botId: string,
): { readonly state: BotSignInsState; readonly refresh: () => void } {
  const [state, setState] = useState<BotSignInsState>({ status: 'loading' });
  const generation = useRef(0);
  const refresh = useCallback((): void => {
    const reading = bots?.botSignIns?.(botId);
    if (reading === undefined) {
      setState({ status: 'unavailable' });
      return;
    }
    const current = ++generation.current;
    void reading
      .catch(() => null)
      .then((reply) => {
        if (current !== generation.current) return;
        setState((previous) => {
          if (reply === null)
            return previous.status === 'ready'
              ? previous
              : { status: 'unavailable' };
          if (reply.status === 'unsupported') return { status: 'unavailable' };
          return {
            status: 'ready',
            items: [...reply.items].sort((a, b) =>
              b.lastAt.localeCompare(a.lastAt),
            ),
          };
        });
      });
  }, [bots, botId]);
  useEffect(() => {
    setState({ status: 'loading' });
    refresh();
    return bots?.subscribe(refresh);
  }, [bots, refresh]);
  return { state, refresh };
}

export function botSignInSites(state: BotSignInsState): readonly string[] {
  return state.status === 'ready'
    ? state.items.map((item) => botSignInSite(item.origin))
    : [];
}

export interface BotSignInNoticesProps {
  readonly bots: BotsClient | undefined;
  readonly botId: string;
  readonly botName: string;
  readonly onMarkedDone?: (notice: BotSignInNotice) => void;
  readonly now?: () => number;
  readonly testId?: string;
}

interface Pending {
  readonly itemId: string;
  readonly resolution: BotSignInResolution;
}

export function BotSignInNotices({
  bots,
  botId,
  botName,
  onMarkedDone,
  now = Date.now,
  testId = 'bot-sign-in-notices',
}: BotSignInNoticesProps): JSX.Element | null {
  const { state, refresh } = useBotSignIns(bots, botId);
  const [pending, setPending] = useState<Pending | null>(null);
  const [failedItemId, setFailedItemId] = useState<string | null>(null);
  const resolve = bots?.resolveBotSignIn;
  const open = bots?.openBotSignIn;
  if (state.status !== 'ready' || state.items.length === 0) return null;
  const answer = (
    notice: BotSignInNotice,
    resolution: BotSignInResolution,
  ): void => {
    if (resolve === undefined || pending !== null) return;
    setPending({ itemId: notice.itemId, resolution });
    setFailedItemId(null);
    void resolve(notice, resolution)
      .catch((): 'failed' => 'failed')
      .then((outcome) => {
        setPending(null);
        if (outcome === 'failed') {
          setFailedItemId(notice.itemId);
          return;
        }
        if (outcome === 'resolved' && resolution === 'done')
          onMarkedDone?.(notice);
        refresh();
      });
  };
  return (
    <section
      aria-label={BOT_SIGN_IN_COPY.regionLabel}
      className="flex max-h-72 flex-col gap-2 overflow-y-auto overscroll-contain"
      data-testid={testId}
    >
      {state.items.map((notice) => {
        const site = botSignInSite(notice.origin);
        const busy = pending?.itemId === notice.itemId ? pending : null;
        const itemTestId = `${testId}-item`;
        return (
          <Notice
            key={notice.itemId}
            intent="attention"
            title={
              <span className={REPLAY_MASK_CLASS}>
                {BOT_SIGN_IN_COPY.title(site)}
              </span>
            }
            detail={
              <span className={REPLAY_MASK_CLASS}>
                {failedItemId === notice.itemId
                  ? BOT_SIGN_IN_COPY.failed
                  : BOT_SIGN_IN_COPY.lastNeeded(
                      formatRelativeTime(notice.lastAt, now()),
                      notice.runTitle,
                    )}
              </span>
            }
            data-testid={itemTestId}
            actions={
              resolve === undefined ? undefined : (
                <>
                  <NoticeButton
                    onClick={(): void => answer(notice, 'dismissed')}
                    disabled={pending !== null}
                    busy={busy?.resolution === 'dismissed'}
                    busyLabel={BOT_SIGN_IN_COPY.saving}
                    data-testid={`${itemTestId}-dismiss`}
                  >
                    {BOT_SIGN_IN_COPY.dismiss}
                  </NoticeButton>
                  <NoticeButton
                    onClick={(): void => answer(notice, 'done')}
                    disabled={pending !== null}
                    busy={busy?.resolution === 'done'}
                    busyLabel={BOT_SIGN_IN_COPY.saving}
                    data-testid={`${itemTestId}-done`}
                  >
                    {BOT_SIGN_IN_COPY.markDone}
                  </NoticeButton>
                  {open === undefined ? null : (
                    <NoticeButton
                      variant="primary"
                      onClick={(): void => open(notice)}
                      data-testid={`${itemTestId}-open`}
                    >
                      {BOT_SIGN_IN_COPY.open}
                    </NoticeButton>
                  )}
                </>
              )
            }
          >
            <span className={REPLAY_MASK_CLASS}>
              {open === undefined
                ? BOT_SIGN_IN_COPY.openOnComputer(botName)
                : BOT_SIGN_IN_COPY.skipped(botName)}
            </span>
          </Notice>
        );
      })}
    </section>
  );
}
