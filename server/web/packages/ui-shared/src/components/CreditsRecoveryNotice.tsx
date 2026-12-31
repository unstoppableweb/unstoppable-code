'use client';

import { Fragment, type JSX, type ReactNode } from 'react';
import {
  AI_CREDITS_PURCHASE_LABEL,
  CONTACT_ORG_ADMIN_COPY,
  MESSAGE_QUEUED_TITLE,
  CREDIT_HELD_MESSAGE_WARNING_COPY,
} from './creditsPromptCopy';
import { Notice, NoticeButton, type NoticeProps } from '../primitives/Notice';
import { outOfAiCreditsCopy } from './creditsPromptCopy';

type RecoveryNoticeProps<Props> = Props extends unknown
  ? Omit<Props, 'children'>
  : never;

export type CreditsRecoveryNoticeProps = RecoveryNoticeProps<NoticeProps> & {
  readonly children?: ReactNode;
  readonly connectAction?: {
    readonly onConnect: () => void;
    readonly label: string;
    readonly variant?: 'primary' | 'secondary';
    readonly testId?: string;
  };
  readonly onBuyCredits?: () => void;
  readonly queued?: boolean;
  readonly outOfCredits?: boolean;
  readonly interruptedTurn?: boolean;
  readonly orgPoolUnavailable?: boolean;
  readonly canConnectClaude?: boolean;
  readonly detailLines?: readonly ReactNode[];
  readonly contactAdmin?: boolean;
  readonly contactAdminTestId?: string;
  readonly 'data-testid'?: string;
};

function rendersContent(node: ReactNode): boolean {
  return node !== undefined && node !== null && node !== false && node !== '';
}

export function CreditsRecoveryNotice({
  queued = false,
  outOfCredits = false,
  interruptedTurn = false,
  orgPoolUnavailable = false,
  connectAction,
  canConnectClaude = connectAction !== undefined,
  onBuyCredits,
  actions,
  detailLines = [],
  contactAdmin = false,
  contactAdminTestId,
  children,
  ...props
}: CreditsRecoveryNoticeProps): JSX.Element {
  const recovery = outOfCredits
    ? outOfAiCreditsCopy(canConnectClaude, orgPoolUnavailable, {
        interrupted: interruptedTurn,
      })
    : null;
  const message =
    recovery?.message ?? (queued ? CREDIT_HELD_MESSAGE_WARNING_COPY : children);
  const sentences = [
    message,
    ...(contactAdmin && !outOfCredits
      ? [
          <span key="contact-admin" data-testid={contactAdminTestId}>
            {CONTACT_ORG_ADMIN_COPY}
          </span>,
        ]
      : []),
    ...detailLines,
  ].filter(rendersContent);
  return (
    <Notice
      {...props}
      title={recovery?.title ?? (queued ? MESSAGE_QUEUED_TITLE : props.title)}
      actions={
        connectAction || onBuyCredits || actions ? (
          <>
            {connectAction?.onConnect && (
              <NoticeButton
                variant={connectAction.variant ?? 'primary'}
                onClick={connectAction.onConnect}
                data-testid={connectAction.testId}
              >
                {connectAction.label}
              </NoticeButton>
            )}
            {onBuyCredits && (
              <NoticeButton
                variant={connectAction ? 'secondary' : 'primary'}
                onClick={onBuyCredits}
              >
                {AI_CREDITS_PURCHASE_LABEL}
              </NoticeButton>
            )}
            {actions}
          </>
        ) : undefined
      }
    >
      {sentences.map((sentence, index) => (
        <Fragment key={index}>
          {index > 0 && ' '}
          {sentence}
        </Fragment>
      ))}
    </Notice>
  );
}
