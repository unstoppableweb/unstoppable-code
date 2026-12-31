'use client';

import type { JSX, ReactNode } from 'react';
import type { PipelinePackageProgressEvent } from '@canopy/protocol/pipelines';
import {
  Button,
  CopyLinkButton,
  DialogModal,
  ProgressBar,
  Notice,
} from '@canopy/ui-shared/components';
import { PUBLIC_SHARE_RETRY_LABEL } from './capability-package/share-copy';
import {
  ShareFooter,
  type ShareFooterDestructiveAction,
  type ShareFooterSecondaryAction,
} from './ShareFooter';

export interface ShareToast {
  readonly tone: 'success' | 'warning';
  readonly message: string;
  readonly link?: string;
  readonly blockMessageFromReplay?: boolean;
}

export type ShareNotify = (toast: ShareToast) => void;

export interface ShareDialogLifecycle {
  readonly status: 'idle' | 'sharing' | 'error' | 'partial' | 'success';
  readonly committed: boolean;
}

export interface ShareDialogLink {
  readonly url: string;
  readonly kind: 'public' | 'scoped' | 'item';
}

export interface ShareSuccessNotice {
  readonly tone: 'success' | 'warning';
  readonly message: string;
  readonly details?: readonly string[];
  readonly link?: string;
}

export const PUBLIC_LINK_REMOVED_TOAST = 'Public link removed';

const KNOWN_SHARE_STAGES: ReadonlySet<string> = new Set([
  'Preparing package…',
  'Uploading dependencies…',
  'Publishing pipeline…',
  'Preparing files…',
  'Uploading files…',
  'Finishing upload…',
  'Retrying upload…',
]);
const GENERIC_STAGE_CAPTION = 'Sharing…';

const SHARE_STAGE_DISPLAY: ReadonlyMap<string, string> = new Map([
  ['Publishing pipeline…', 'Publishing workflow…'],
]);

export function shareStageCaption(stage: PipelinePackageProgressEvent): string {
  const caption = KNOWN_SHARE_STAGES.has(stage.stage)
    ? (SHARE_STAGE_DISPLAY.get(stage.stage) ?? stage.stage)
    : GENERIC_STAGE_CAPTION;
  if (
    stage.completed !== undefined &&
    stage.total !== undefined &&
    stage.total > 0
  ) {
    return `${caption.replace(/…$/, '')} · ${String(stage.completed)} of ${String(stage.total)}`;
  }
  return caption;
}

export interface ShareDialogFrameProps {
  readonly title: string;
  readonly subtitle?: string;
  readonly maxWidth?: 'md' | 'lg' | '2xl';
  readonly testIdPrefix: string;
  readonly ownerDocument?: Document;
  readonly onDismiss: () => void;
  readonly lifecycle: ShareDialogLifecycle;
  readonly busy?: boolean;

  readonly gate?: ReactNode;
  readonly notes?: ReactNode;
  readonly scope?: ReactNode;
  readonly content?: ReactNode;
  readonly after?: ReactNode;

  readonly errorMessage?: string;
  readonly errorAction?: ReactNode;
  readonly actionErrorMessage?: string;
  readonly partialMessage?: string;
  readonly success?: ShareSuccessNotice;
  readonly successLinkAction?: ReactNode;
  readonly onRetryPublic?: () => void;
  readonly retryingPublic?: boolean;

  readonly showSubmit?: boolean;
  readonly submitLabel: string;
  readonly sharingLabel: string;
  readonly submitDisabled?: boolean;
  readonly submitTestId?: string;
  readonly onSubmit: () => void;
  readonly submitBusy?: boolean;
  readonly secondaryAction?: ShareFooterSecondaryAction;
  readonly destructiveAction?: ShareFooterDestructiveAction;
  readonly stage?: PipelinePackageProgressEvent | null;
  readonly link?: ShareDialogLink;
  readonly linkPending?: boolean;
  readonly copyText?: (text: string) => Promise<boolean>;
  readonly onLinkCopied?: () => void;
  readonly children?: ReactNode;
}

export function ShareDialogFrame({
  title,
  subtitle,
  maxWidth = 'md',
  testIdPrefix: p,
  ownerDocument,
  onDismiss,
  lifecycle,
  busy: extraBusy = false,
  gate,
  notes,
  scope,
  content,
  after,
  errorMessage,
  errorAction,
  actionErrorMessage,
  partialMessage,
  success,
  successLinkAction,
  onRetryPublic,
  retryingPublic = false,
  showSubmit = true,
  submitLabel,
  sharingLabel,
  submitDisabled = false,
  submitTestId,
  onSubmit,
  submitBusy = false,
  secondaryAction,
  destructiveAction,
  stage,
  link,
  linkPending = false,
  copyText,
  onLinkCopied,
  children,
}: ShareDialogFrameProps): JSX.Element {
  const sharing = lifecycle.status === 'sharing';
  const busy = sharing || submitBusy || retryingPublic || extraBusy;
  const gated = gate !== undefined && gate !== null && gate !== false;
  const partial = lifecycle.status === 'partial';

  const leading = ((): ReactNode => {
    if (sharing && stage) {
      const determinate =
        stage.completed !== undefined &&
        stage.total !== undefined &&
        stage.total > 0;
      return (
        <div
          className="min-w-0 flex-1 flex flex-col gap-1 pr-3"
          data-testid={`${p}-stage`}
        >
          <p className="truncate text-xs fg-secondary">
            {shareStageCaption(stage)}
          </p>
          {determinate && (
            <ProgressBar
              value={((stage.completed ?? 0) / (stage.total ?? 1)) * 100}
              label={shareStageCaption(stage)}
              hideLabel
            />
          )}
        </div>
      );
    }
    if (!sharing && !gated && link) {
      return (
        <CopyLinkButton
          url={link.url}
          size="compact"
          dataTestId={`${p}-copy-link`}
          {...(copyText ? { write: copyText } : {})}
          {...(onLinkCopied ? { onCopy: onLinkCopied } : {})}
        />
      );
    }
    if (!sharing && !gated && linkPending) {
      return (
        <Button
          type="button"
          variant="secondary"
          size="compact"
          disabled
          data-testid={`${p}-copy-link`}
        >
          Copy link
        </Button>
      );
    }
    return null;
  })();

  const showPrimary = partial ? onRetryPublic !== undefined : showSubmit;
  const showSecondary = secondaryAction !== undefined && !partial;
  const showDestructive = destructiveAction !== undefined && !partial;
  const hasFooterActions =
    lifecycle.committed ||
    showPrimary ||
    Boolean(leading) ||
    showSecondary ||
    showDestructive;

  return (
    <DialogModal
      inset="flush"
      onClose={busy ? (): void => {} : onDismiss}
      title={title}
      {...(subtitle !== undefined ? { subtitle } : {})}
      maxWidth={maxWidth}
      closeOnBackdrop={!busy}
      closeButtonDisabled={busy}
      dataTestId={`${p}-modal`}
      ownerDocument={ownerDocument}
      scrollableBody={false}
      trapFocus
    >
      <div
        className="grid grid-cols-1 content-start min-h-0 flex-1 overflow-y-auto overscroll-contain px-6 py-4 gap-4"
        data-testid={`${p}-body`}
      >
        {gated ? (
          <div data-testid={`${p}-unavailable`}>{gate}</div>
        ) : (
          <>
            {notes}
            <fieldset
              disabled={busy}
              className="m-0 flex min-w-0 flex-col gap-4 border-0 p-0"
              data-testid={`${p}-form`}
            >
              {scope}
              {content}
            </fieldset>
            {after}
          </>
        )}
      </div>

      {actionErrorMessage !== undefined && actionErrorMessage !== '' && (
        <div className="px-6 pb-3">
          <Notice
            errorSource="share-dialog-frame-action"
            intent="destructive"
            data-testid={`${p}-error`}
          >
            {actionErrorMessage}
          </Notice>
        </div>
      )}
      {lifecycle.status === 'error' && errorMessage && (
        <div className="px-6 pb-3">
          <Notice
            errorSource="share-dialog-frame"
            intent="destructive"
            data-testid={`${p}-error`}
            {...(errorAction !== undefined ? { actions: errorAction } : {})}
          >
            {errorMessage}
          </Notice>
        </div>
      )}
      {partial && partialMessage && (
        <div className="px-6 pb-3">
          <Notice intent="attention" data-testid={`${p}-partial`}>
            {partialMessage}
          </Notice>
        </div>
      )}

      {lifecycle.status === 'success' && success && (
        <div className="px-6 pb-3">
          {success.link !== undefined || (success.details?.length ?? 0) > 0 ? (
            <Notice
              intent={success.tone === 'success' ? 'positive' : 'attention'}
              title={success.message}
              titleLayout="stacked"
              data-testid={`${p}-success`}
            >
              <span className="flex flex-col gap-1">
                {success.details?.map((detail) => (
                  <span key={detail} data-testid={`${p}-success-detail`}>
                    {detail}
                  </span>
                ))}
                {success.link !== undefined && (
                  <span className="flex items-center gap-1">
                    <span
                      className="min-w-0 flex-1 break-all select-all"
                      data-testid={`${p}-link`}
                    >
                      {success.link}
                    </span>
                    {successLinkAction}
                  </span>
                )}
                {success.link === undefined && successLinkAction}
              </span>
            </Notice>
          ) : (
            <Notice
              intent={success.tone === 'success' ? 'positive' : 'attention'}
              data-testid={`${p}-success`}
            >
              {successLinkAction ? (
                <span className="flex items-center gap-1">
                  <span className="min-w-0 flex-1">{success.message}</span>
                  {successLinkAction}
                </span>
              ) : (
                success.message
              )}
            </Notice>
          )}
        </div>
      )}

      {hasFooterActions && (
        <ShareFooter
          onCancel={onDismiss}
          showCancel={lifecycle.committed}
          cancelLabel="Done"
          cancelDisabled={busy}
          cancelTestId={`${p}-done`}
          showPrimary={showPrimary}
          onSubmit={partial && onRetryPublic ? onRetryPublic : onSubmit}
          submitLabel={partial ? PUBLIC_SHARE_RETRY_LABEL : submitLabel}
          submitDisabled={partial ? retryingPublic : submitDisabled}
          submitTestId={
            partial ? `${p}-retry-public` : (submitTestId ?? `${p}-submit`)
          }
          loading={partial ? retryingPublic : sharing || submitBusy}
          loadingLabel={partial ? PUBLIC_SHARE_RETRY_LABEL : sharingLabel}
          {...(showSecondary ? { secondaryAction } : {})}
          {...(showDestructive ? { destructiveAction } : {})}
          leading={leading}
          testIdPrefix={p}
        />
      )}
      {children}
    </DialogModal>
  );
}
