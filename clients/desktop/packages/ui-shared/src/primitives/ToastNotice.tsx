'use client';

import type { JSX, ReactNode } from 'react';
import { splitLongPaths } from '../lib/notification-message';
import { REPLAY_BLOCK_CLASS } from '../lib/replay-privacy';
import { Notice, type NoticeIntent, type NoticeProps } from './Notice';
import {
  TOAST_CARD_SURFACE_CLASS,
  ToastStackDescription,
  ToastStackTitle,
  useToastStackNotice,
} from '../components/ToastStack';

function ToastPath({
  path,
  after,
}: {
  readonly path: string;
  readonly after: string;
}): JSX.Element {
  const separators = [...path.matchAll(/[\\/]/g)].map((match) => match.index);
  const last = separators.length > 0 ? separators[separators.length - 1] : 0;
  const parent = separators.length > 1 ? separators[separators.length - 2] : 0;
  const tailStart = path.length - last < 12 && parent > 0 ? parent : last;
  return (
    <span
      title={path}
      data-testid="toast-path"
      className="inline-flex max-w-full whitespace-pre align-top"
    >
      <span className="min-w-0 truncate">{path.slice(0, tailStart)}</span>
      <span className="shrink-0">
        {path.slice(tailStart)}
        {after}
      </span>
    </span>
  );
}

export function ToastMessageText({
  text,
}: {
  readonly text: string;
}): JSX.Element {
  const parts = splitLongPaths(text);
  const nodes: ReactNode[] = [];
  let carried = 0;
  for (const [index, part] of parts.entries()) {
    const plain = part.text.slice(carried);
    carried = 0;
    if (!part.path) {
      nodes.push(plain);
      continue;
    }
    const next = parts[index + 1];
    const after =
      next === undefined || next.path
        ? ''
        : (/^\S+/.exec(next.text)?.[0] ?? '');
    carried = after.length;
    nodes.push(<ToastPath key={index} path={plain} after={after} />);
  }
  return <>{nodes}</>;
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown
  ? Omit<T, K>
  : never;

export type ToastCardNoticeProps = DistributiveOmit<
  NoticeProps,
  'shape' | 'surface' | 'titleLayout' | 'actionsPlacement'
>;

function ToastLayoutNotice(props: ToastCardNoticeProps): JSX.Element {
  return (
    <Notice
      {...props}
      shape="toast"
      surface="none"
      titleLayout="stacked"
      actionsPlacement="below"
    />
  );
}

export function ToastCardNotice(
  props: ToastCardNoticeProps,
): JSX.Element | null {
  const { intent, title, onDismiss, dismissDisabled } = props;
  const stacked = useToastStackNotice(
    intent ?? 'neutral',
    dismissDisabled === true ? undefined : onDismiss,
    <ToastLayoutNotice
      {...props}
      role="none"
      title={
        title === undefined || title === null ? undefined : (
          <ToastStackTitle>{title}</ToastStackTitle>
        )
      }
    />,
  );
  if (stacked) return null;
  return (
    <div className={`pointer-events-auto ${TOAST_CARD_SURFACE_CLASS}`}>
      <ToastLayoutNotice {...props} />
    </div>
  );
}

export interface ToastNoticeProps {
  readonly intent: NoticeIntent;
  readonly icon?: ReactNode;
  readonly title?: ReactNode;
  readonly text: string;
  readonly blockTextFromReplay?: boolean;
  readonly textContext?: ReactNode;
  readonly onOverflowChange?: (overflowing: boolean) => void;
  readonly footer?: ReactNode;
  readonly actions?: ReactNode;
  readonly onDismiss: () => void;
  readonly dismissLabel?: string;
}

export function ToastNotice({
  intent,
  icon,
  title,
  text,
  blockTextFromReplay = false,
  textContext,
  onOverflowChange,
  footer,
  actions,
  onDismiss,
  dismissLabel = 'Dismiss notification',
}: ToastNoticeProps): JSX.Element {
  return (
    <ToastLayoutNotice
      intent={intent}
      {...(icon === undefined ? {} : { icon })}
      errorRecordingDisabled
      role="none"
      title={
        title === undefined ? undefined : (
          <ToastStackTitle>{title}</ToastStackTitle>
        )
      }
      actions={actions}
      onDismiss={onDismiss}
      dismissLabel={dismissLabel}
      dismissTestId="toast-dismiss"
    >
      <ToastStackDescription
        {...(onOverflowChange === undefined ? {} : { onOverflowChange })}
      >
        <span
          className={
            blockTextFromReplay
              ? `${REPLAY_BLOCK_CLASS} whitespace-pre-wrap break-words`
              : 'whitespace-pre-wrap break-words'
          }
        >
          {textContext === undefined ? (
            <ToastMessageText text={text} />
          ) : (
            <>
              <span className="line-clamp-2">
                <ToastMessageText text={text} />
              </span>
              <span data-testid="toast-message-context" className="block">
                {textContext}
              </span>
            </>
          )}
        </span>
      </ToastStackDescription>
      {footer}
    </ToastLayoutNotice>
  );
}
