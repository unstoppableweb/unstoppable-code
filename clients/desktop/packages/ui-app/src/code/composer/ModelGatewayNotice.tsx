'use client';

import type { JSX } from 'react';
import { Button, Notice, NoticeButton } from '@canopy/ui-shared/components';

export interface ModelGatewayNoticeContent {
  readonly title: string;
  readonly message: string;
  readonly href?: string;
  readonly linkLabel?: string;
}

export function ModelGatewayNotice({
  notice,
  inPicker = false,
  keyAction,
}: {
  readonly notice: ModelGatewayNoticeContent;
  readonly inPicker?: boolean;
  readonly keyAction?: {
    readonly state: string;
    readonly onAddKey: () => void;
  };
}): JSX.Element {
  return (
    <Notice
      intent={keyAction ? 'attention' : 'neutral'}
      role={inPicker ? 'none' : 'status'}
      data-testid={
        keyAction
          ? 'chat-input-model-gateway-key-banner'
          : inPicker
            ? 'remote-control-chat-model-gateway-notice'
            : 'composer-model-gateway-notice'
      }
      data-gateway-key-state={keyAction?.state}
      title={notice.title}
      actions={
        keyAction ? (
          <NoticeButton
            variant="primary"
            data-testid="chat-input-model-gateway-key-banner-action"
            onClick={keyAction.onAddKey}
          >
            Add gateway key
          </NoticeButton>
        ) : notice.href && notice.linkLabel ? (
          <Button
            target={undefined}
            rel={undefined}
            href={notice.href}
            variant="secondary"
            size="sm"
            className="max-w-full whitespace-nowrap"
          >
            {notice.linkLabel}
          </Button>
        ) : undefined
      }
    >
      {notice.message}
    </Notice>
  );
}
