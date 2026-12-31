import type { JSX } from 'react';
import { ChatIcon } from '../icons/AppIcons';
import { ExecutionActionButton } from './ExecutionActionButton';

export type DetailPrimaryCtaState = 'try' | 'install' | 'pending';

export const DETAIL_PRIMARY_CTA_TEST_ID = 'detail-primary-cta';

export interface DetailPrimaryCtaProps {
  state: DetailPrimaryCtaState;
  subjectName?: string;
  onTry: () => void;
  onInstall: () => void;
  busy?: boolean;
  disabled?: boolean;
  installBusyLabel?: string;
  installLabel?: string;
}

export const DETAIL_PRIMARY_CTA_TRY_LABEL = 'Try it';
export const DETAIL_PRIMARY_CTA_TRY_BUSY_LABEL = 'Opening chat…';
const TRY_LABEL = DETAIL_PRIMARY_CTA_TRY_LABEL;
const TRY_BUSY_LABEL = DETAIL_PRIMARY_CTA_TRY_BUSY_LABEL;

export function DetailPrimaryCta({
  state,
  subjectName,
  onTry,
  onInstall,
  busy = false,
  disabled = false,
  installBusyLabel,
  installLabel = 'Install',
}: DetailPrimaryCtaProps): JSX.Element {
  const installing = state === 'install';
  const label = busy
    ? installing
      ? (installBusyLabel ?? installLabel)
      : TRY_BUSY_LABEL
    : installing
      ? installLabel
      : TRY_LABEL;
  const subject = subjectName?.trim();
  return (
    <ExecutionActionButton
      label={label}
      ariaLabel={
        subject ? `${label} ${installing ? subject : `with ${subject}`}` : label
      }
      icon={installing ? undefined : <ChatIcon aria-hidden="true" />}
      variant="primary"
      placement="detail"
      disabled={disabled || busy || state === 'pending'}
      onClick={installing ? onInstall : onTry}
      dataTestId={DETAIL_PRIMARY_CTA_TEST_ID}
      dataState={busy ? 'busy' : state}
      stopKeyDownPropagation={false}
    />
  );
}
