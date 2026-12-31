'use client';

import { useEffect, useRef, useState, type JSX } from 'react';
import { StopwatchIcon } from '../icons/AppIcons';
import { ComposerDrawerSection } from './ComposerDrawer';
import { Notice, NoticeButton } from '../primitives/Notice';

export interface BackgroundWorkCapNoticeProps {
  readonly capExpiresAtMs: number;
  readonly nowMs: number;
  readonly onKeepRunning?: () => Promise<void>;
}

const MINUTE_MS = 60_000;

export function backgroundWorkCapMinutes(
  capExpiresAtMs: number,
  nowMs: number,
): number {
  return Math.max(1, Math.ceil((capExpiresAtMs - nowMs) / MINUTE_MS));
}

export function backgroundWorkCapMessage(
  capExpiresAtMs: number,
  nowMs: number,
): string {
  return `Background work stops in ${backgroundWorkCapMinutes(capExpiresAtMs, nowMs)} min because this chat has been idle.`;
}

export const BACKGROUND_WORK_KEEP_RUNNING_LABEL = 'Keep running';
export const BACKGROUND_WORK_KEEP_RUNNING_FAILED =
  "Couldn't keep it running. Try again.";

export function BackgroundWorkCapNotice({
  capExpiresAtMs,
  nowMs,
  onKeepRunning,
}: BackgroundWorkCapNoticeProps): JSX.Element {
  const [state, setState] = useState<'idle' | 'extending' | 'failed'>('idle');
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return (): void => {
      mountedRef.current = false;
    };
  }, []);

  const keepRunning = async (): Promise<void> => {
    if (onKeepRunning === undefined || state === 'extending') return;
    setState('extending');
    try {
      await onKeepRunning();
      if (mountedRef.current) setState('idle');
    } catch {
      if (mountedRef.current) setState('failed');
    }
  };

  return (
    <ComposerDrawerSection data-testid="background-work-cap-notice">
      <Notice
        shape="menu"
        surface="none"
        icon={<StopwatchIcon size={16} aria-hidden="true" />}
        detail={
          state === 'failed' ? (
            <span data-testid="background-work-cap-notice-error">
              {BACKGROUND_WORK_KEEP_RUNNING_FAILED}
            </span>
          ) : undefined
        }
        announceDetail
        actions={
          onKeepRunning === undefined ? undefined : (
            <NoticeButton
              busy={state === 'extending'}
              busyLabel="Extending…"
              aria-disabled={state === 'extending' || undefined}
              onClick={(): void => {
                void keepRunning();
              }}
              data-testid="background-work-keep-running"
            >
              {BACKGROUND_WORK_KEEP_RUNNING_LABEL}
            </NoticeButton>
          )
        }
      >
        <span data-testid="background-work-cap-notice-message">
          {backgroundWorkCapMessage(capExpiresAtMs, nowMs)}
        </span>
      </Notice>
    </ComposerDrawerSection>
  );
}
