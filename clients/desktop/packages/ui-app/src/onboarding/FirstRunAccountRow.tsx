import type { JSX, ReactNode } from 'react';
import { CREDITS_ROW_DESCRIPTION } from '@canopy/ui-shared/components/providerChoiceCopy';
import { ReadyStatusLine } from '@canopy/ui-shared/components/ReadyStatusLine';
import { ProviderSourceRow } from '../providers/ProviderSourceRow';
import {
  FIRST_RUN_ACCOUNT_CHECKING,
  FIRST_RUN_ACCOUNT_READY,
  FIRST_RUN_ACCOUNT_SIGNED_IN,
} from './first-run-account-copy';

export type FirstRunAccountRowState =
  | { readonly kind: 'offer' }
  | { readonly kind: 'ready' }
  | { readonly kind: 'handoff'; readonly message: string };

export interface FirstRunAccountRowProps {
  readonly state: FirstRunAccountRowState;
  readonly logo: ReactNode;
  readonly appName: string;
  readonly signedIn: boolean | null;
  readonly account?: ReactNode;
  readonly action?: ReactNode;
  readonly attention?: string | null;
}

function stateSentence(state: FirstRunAccountRowState): ReactNode {
  switch (state.kind) {
    case 'ready':
      return <ReadyStatusLine>{FIRST_RUN_ACCOUNT_READY}</ReadyStatusLine>;
    case 'handoff':
      return state.message;
    case 'offer':
      return CREDITS_ROW_DESCRIPTION;
  }
}

export function FirstRunAccountRow({
  state,
  logo,
  appName,
  signedIn,
  account,
  action,
  attention,
}: FirstRunAccountRowProps): JSX.Element {
  const stateLine = (
    <span
      role="status"
      className="block"
      data-testid="first-run-account-description"
      data-state={signedIn === null ? 'checking' : state.kind}
    >
      {signedIn === null ? FIRST_RUN_ACCOUNT_CHECKING : stateSentence(state)}
    </span>
  );
  return (
    <ProviderSourceRow
      dataTestId="first-run-account"
      icon={logo}
      name={<span data-testid="first-run-account-label">{appName}</span>}
      {...(signedIn === null
        ? {}
        : {
            status: signedIn ? 'connected' : 'signed-out',
            statusTestId: 'first-run-account-status',
          })}
      description={
        signedIn === true ? (account ?? FIRST_RUN_ACCOUNT_SIGNED_IN) : stateLine
      }
      control={action}
    >
      {signedIn === true || attention ? (
        <span className="block text-xs fg-secondary">
          {signedIn === true && stateLine}
          {attention && (
            <span
              data-testid="first-run-account-attention"
              className="block fg-warning"
            >
              {attention}
            </span>
          )}
        </span>
      ) : null}
    </ProviderSourceRow>
  );
}
