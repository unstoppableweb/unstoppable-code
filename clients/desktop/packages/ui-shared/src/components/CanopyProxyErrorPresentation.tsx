import type { JSX, ReactNode } from 'react';
import { MODEL_LIBRARY_UNLOCK_COPY } from './creditsPromptCopy';
import { Notice } from '../primitives/Notice';

export interface CanopyProxyErrorPresentationProps {
  state: 'unresolved' | 'resolved';
  dataTestId: string;
  title?: ReactNode;
  children?: ReactNode;
  announcement: 'live' | 'replay';
  detail?: ReactNode;
  actions?: ReactNode;
}

export function CanopyProxyErrorPresentation({
  state,
  dataTestId,
  title,
  children,
  announcement,
  detail,
  actions,
}: CanopyProxyErrorPresentationProps): JSX.Element {
  const resolved = state === 'resolved';
  return (
    <Notice
      intent={resolved ? 'positive' : 'attention'}
      role={resolved || announcement === 'replay' ? 'status' : 'alert'}
      data-testid={dataTestId}
      data-chat-notice=""
      title={
        resolved ? (
          <span data-testid={`${dataTestId}-unlock-confirmed`}>
            {MODEL_LIBRARY_UNLOCK_COPY.confirmed}
          </span>
        ) : (
          title
        )
      }
      detail={resolved ? undefined : detail}
      actions={actions}
    >
      {resolved ? 'Send your message again.' : children}
    </Notice>
  );
}
