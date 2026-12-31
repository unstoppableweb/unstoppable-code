import type { JSX, ReactNode } from 'react';
import type { ChatWatcherFiredInfo } from '@canopy/protocol/remote-control/shell';
import {
  parseBotTriggerMessageText,
  parseBotTriggerWatcherKind,
  type BotTriggerMessage,
  type BotTriggerSource,
} from '@canopy/protocol/bots/bot-triggers';
import {
  GitHubIcon,
  HookIcon,
  LinearIcon,
  MailIcon,
} from '../../icons/AppIcons';
import {
  AUTOCAPTURE_IGNORE_CLASS,
  REPLAY_BLOCK_CLASS,
  REPLAY_MASK_CLASS,
} from '../../lib/replay-privacy';
import { TextLink } from '../../primitives/TextLink';
import { TranscriptEventRow } from './TranscriptEventRow';

export interface BotTriggerEventView extends BotTriggerMessage {
  readonly source: BotTriggerSource;
  readonly caughtUp: boolean;
}

export const BOT_TRIGGER_SOURCE_NAMES: Readonly<
  Record<BotTriggerSource, string>
> = {
  linear: 'Linear',
  github: 'GitHub',
  webhook: 'Webhook',
  gmail: 'Gmail',
};

export function botTriggerEventView(
  watcher: ChatWatcherFiredInfo | undefined,
  text: string | undefined,
): BotTriggerEventView | null {
  if (watcher === undefined || watcher.combinedWatchers?.length) return null;
  const kind = parseBotTriggerWatcherKind(watcher.kind);
  return kind === null
    ? null
    : { ...kind, ...parseBotTriggerMessageText(text ?? '') };
}

export const BOT_TRIGGER_SOURCE_ICONS = {
  linear: LinearIcon,
  github: GitHubIcon,
  webhook: HookIcon,
  gmail: MailIcon,
} as const satisfies Readonly<Record<BotTriggerSource, typeof LinearIcon>>;

export function BotTriggerEventRow({
  event,
  detail,
  forceOpen,
  queued = false,
  status,
  actions,
  extraDetails,
}: {
  readonly event: BotTriggerEventView;
  readonly detail?: ReactNode;
  readonly forceOpen?: boolean;
  readonly queued?: boolean;
  readonly status?: ReactNode;
  readonly actions?: ReactNode;
  readonly extraDetails?: ReactNode;
}): JSX.Element {
  const source = BOT_TRIGGER_SOURCE_NAMES[event.source];
  const title = event.title.trim() || `${source} event`;
  const Glyph = BOT_TRIGGER_SOURCE_ICONS[event.source];
  const open =
    event.url === null ? null : (
      <span className={`contents ${AUTOCAPTURE_IGNORE_CLASS}`}>
        <TextLink
          href={event.url}
          size="xs"
          replayBlock
          data-testid="bot-trigger-event-open"
        >
          Open
        </TextLink>
      </span>
    );
  const body = event.body.trim();
  return (
    <TranscriptEventRow
      dataTestId="bot-trigger-event"
      forceOpen={forceOpen}
      status={status ?? (queued ? 'Queued' : open)}
      actions={actions}
      icon={<Glyph size="sm" aria-hidden="true" />}
      label={
        <>
          <span className="sr-only">{source}: </span>
          <span className={REPLAY_MASK_CLASS} title={`${source}: ${title}`}>
            {title}
          </span>
          {event.caughtUp ? (
            <span className="fg-tertiary"> (caught up)</span>
          ) : null}
        </>
      }
      detail={detail}
    >
      {body !== '' || extraDetails != null || (queued && open !== null) ? (
        <div className="flex min-w-0 flex-col items-start gap-2">
          {extraDetails}
          {body !== '' ? (
            <div
              className={`${REPLAY_BLOCK_CLASS} whitespace-pre-wrap break-words`}
            >
              {body}
            </div>
          ) : null}
          {queued ? open : null}
        </div>
      ) : null}
    </TranscriptEventRow>
  );
}
