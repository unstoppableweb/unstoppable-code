'use client';

import { CodeBlock } from '../primitives/CodeBlock';
import { useEffect, useState, type JSX } from 'react';
import type { UsageStatusAction } from './UsageIndicator';
import { Notice, NoticeButton } from '../primitives/Notice';

const MAX_TIMEOUT_MS = 2_147_483_647;

export function parseUsageRetryAt(retryAt: string | undefined): number | null {
  if (!retryAt) {
    return null;
  }
  const at = Date.parse(retryAt);
  return Number.isFinite(at) ? at : null;
}

export function useUsageRetryWait(retryAt: string | undefined): boolean {
  const retryAtMs = parseUsageRetryAt(retryAt);
  const [tick, setTick] = useState(0);
  const waiting = retryAtMs !== null && Date.now() < retryAtMs;

  useEffect(() => {
    if (retryAtMs === null) {
      return undefined;
    }
    const remaining = retryAtMs - Date.now();
    if (remaining <= 0) {
      return undefined;
    }
    const timer = setTimeout(
      (): void => setTick((tick) => tick + 1),
      Math.min(remaining, MAX_TIMEOUT_MS),
    );
    return (): void => clearTimeout(timer);
  }, [retryAtMs, tick]);

  return waiting;
}

function titleForKind(kind: UsageErrorNoticeProps['info']['kind']): string {
  switch (kind) {
    case 'auth':
      return 'Login expired';
    case 'network':
      return 'No connection';
    case 'service':
      return 'Usage unavailable';
    case 'rate_limited':
      return 'Usage checks paused';
    case 'unsupported':
      return 'Usage not available';
    case 'unknown':
      return 'Usage not loaded';
  }
}

export interface UsageErrorNoticeProps {
  label: string;
  testIdPrefix: string;
  info: {
    kind:
      | 'auth'
      | 'network'
      | 'service'
      | 'rate_limited'
      | 'unsupported'
      | 'unknown';
    message?: string;
    detail?: string;
    retryAt?: string;
  };
  defaultHeadline: string;
  formatRetryTimeLabel: (at: string | undefined) => string | null;
  action?: UsageStatusAction;
  onRetry?: () => void;
  retrying?: boolean;
  showingRetainedUsage?: boolean;
  frameless?: boolean;
}

export function UsageErrorNotice({
  label,
  testIdPrefix,
  info,
  defaultHeadline,
  formatRetryTimeLabel,
  action,
  onRetry,
  retrying = false,
  showingRetainedUsage = false,
  frameless = false,
}: UsageErrorNoticeProps): JSX.Element {
  const [detailsOpen, setDetailsOpen] = useState(false);

  const isRateLimited = info.kind === 'rate_limited';
  const retryAt = isRateLimited ? info.retryAt : undefined;
  const waitingForRetry = useUsageRetryWait(retryAt);
  const retryAtMs = parseUsageRetryAt(retryAt);
  const retryTimeLabel =
    retryAtMs !== null && waitingForRetry
      ? formatRetryTimeLabel(retryAt)
      : null;
  const retrySentence =
    retryAtMs === null
      ? undefined
      : waitingForRetry
        ? retryTimeLabel === null
          ? undefined
          : `You can try again after ${retryTimeLabel}.`
        : 'You can try again now.';
  const headline =
    info.message ??
    (isRateLimited && retrySentence
      ? `${label} is limiting usage checks right now.`
      : defaultHeadline);
  const message = isRateLimited
    ? [
        headline,
        ...(showingRetainedUsage
          ? [`These are the last numbers ${label} reported.`]
          : []),
      ].join(' ')
    : headline;
  const retryLine = isRateLimited ? retrySentence : undefined;
  const detail =
    info.detail && info.detail !== headline ? info.detail : undefined;
  const detailsId = `${testIdPrefix}-error-details`;
  const showRetry = Boolean(onRetry) && info.kind !== 'unsupported';

  return (
    <div className={frameless ? 'pt-2' : 'pt-4'}>
      <Notice
        intent="attention"
        title={titleForKind(info.kind)}
        data-testid={`${testIdPrefix}-error`}
        {...(detail || showRetry || action
          ? {
              actions: (
                <>
                  {action && (
                    <NoticeButton
                      variant="primary"
                      data-testid={`${testIdPrefix}-error-action`}
                      disabled={action.busy}
                      onClick={action.run}
                    >
                      {action.label}
                    </NoticeButton>
                  )}
                  {detail && (
                    <NoticeButton
                      variant="secondary"
                      data-testid={`${testIdPrefix}-error-details-toggle`}
                      aria-expanded={detailsOpen}
                      {...(detailsOpen ? { 'aria-controls': detailsId } : {})}
                      onClick={(): void => setDetailsOpen((open) => !open)}
                    >
                      {detailsOpen ? 'Hide details' : 'Show details'}
                    </NoticeButton>
                  )}
                  {showRetry && (
                    <NoticeButton
                      variant="secondary"
                      data-testid={`${testIdPrefix}-error-retry`}
                      onClick={onRetry}
                      busy={retrying}
                      busyLabel="Trying again…"
                      aria-disabled={retrying || undefined}
                      disabled={isRateLimited && waitingForRetry}
                    >
                      Try again
                    </NoticeButton>
                  )}
                </>
              ),
            }
          : {})}
        {...(retryLine !== undefined || (detail && detailsOpen)
          ? {
              detail: (
                <>
                  {retryLine !== undefined && <div>{retryLine}</div>}
                  {detail && detailsOpen && (
                    <CodeBlock
                      id={detailsId}
                      data-testid={`${testIdPrefix}-error-details`}
                      variant="error-detail"
                      size="2xs"
                      wrap="all"
                      tone="tertiary"
                      replay="inherit"
                      selectable
                      className="max-h-28"
                    >
                      {detail}
                    </CodeBlock>
                  )}
                </>
              ),
            }
          : {})}
      >
        {message}
      </Notice>
    </div>
  );
}
