import type { JSX, ReactNode } from 'react';
import { Button } from '../primitives/Button';
import { ChoiceField } from '../primitives/Choice';
import { Notice } from '../primitives/Notice';
import { REPLAY_BLOCK_CLASS } from '../lib/replay-privacy';

export function UsageAccountRoutingChoice({
  automatic,
  busy = false,
  description = "Uses the proxy's routing settings",
  onChooseAutomatic,
}: {
  readonly automatic: boolean;
  readonly busy?: boolean;
  readonly description?: string;
  readonly onChooseAutomatic: () => void;
}): JSX.Element {
  return (
    <ChoiceField
      kind="radio"
      name="usage-account-routing"
      checked={automatic}
      disabled={busy}
      onChange={(): void => {
        if (!automatic) onChooseAutomatic();
      }}
      label="Automatic"
      description={description}
      data-testid="usage-indicator-account-automatic"
    />
  );
}

export function UsageAccountNativeSignInChoice({
  chosen,
  busy = false,
  account,
  blockedReason,
  onChoose,
  fix,
}: {
  readonly chosen: boolean;
  readonly busy?: boolean;
  readonly account?: string;
  readonly blockedReason?: string;
  readonly onChoose: () => void;
  readonly fix?: { readonly label: string; readonly onClick: () => void };
}): JSX.Element {
  const blocked = blockedReason !== undefined && !chosen;
  return (
    <div className="flex flex-col gap-1">
      <ChoiceField
        kind="radio"
        name="usage-account-routing"
        checked={chosen}
        disabled={busy || blocked}
        onChange={(): void => {
          if (!chosen) onChoose();
        }}
        label="Claude login"
        description={
          account ? (
            <>
              <span className={REPLAY_BLOCK_CLASS}>{account}</span> · Direct
            </>
          ) : (
            'Direct'
          )
        }
        data-testid="usage-indicator-account-direct"
      />
      {blockedReason !== undefined && (
        <p
          data-testid="usage-indicator-account-direct-note"
          className="pl-6 text-2xs text-pretty fg-tertiary"
        >
          {blockedReason}
          {fix && (
            <>
              {' '}
              <Button
                variant="link"
                onClick={fix.onClick}
                data-testid="usage-indicator-account-direct-fix"
              >
                {fix.label}
              </Button>
            </>
          )}
        </p>
      )}
    </div>
  );
}

export function UsageAccountProxyGroupLabel({
  label,
  appName,
}: {
  readonly label: string;
  readonly appName: string;
}): JSX.Element {
  return (
    <p
      data-testid="usage-indicator-account-proxy-label"
      className="flex flex-wrap justify-between gap-x-2 text-2xs fg-tertiary"
    >
      <span>{label}</span>
      <span>Uses {appName} connections</span>
    </p>
  );
}

export function UsageAccountConnectorNote({
  nativeSignIn,
  account,
  appName,
}: {
  readonly nativeSignIn: boolean;
  readonly account?: string;
  readonly appName: string;
}): JSX.Element {
  return (
    <p
      data-testid="usage-indicator-account-connectors"
      className="text-2xs text-pretty fg-tertiary"
    >
      {nativeSignIn ? (
        <>
          claude.ai connectors linked to{' '}
          {account ? (
            <span className={REPLAY_BLOCK_CLASS}>{account}</span>
          ) : (
            'your Claude account'
          )}{' '}
          can load in this chat. {appName} connections stay available.
        </>
      ) : (
        <>
          Proxy chats use {appName} connections. claude.ai connectors need the
          Claude login.
        </>
      )}
    </p>
  );
}

export type UsageAccountRoutingPending =
  | { readonly kind: 'automatic' }
  | { readonly kind: 'native-sign-in' }
  | { readonly kind: 'pin'; readonly account: string };

function pendingName(pending: UsageAccountRoutingPending): ReactNode {
  if (pending.kind === 'automatic') return 'Automatic';
  if (pending.kind === 'native-sign-in') return 'Claude login';
  return <span className={REPLAY_BLOCK_CLASS}>{pending.account}</span>;
}

export function UsageAccountRoutingStatus({
  pinnedAccount,
  nativeSignIn = false,
  pending,
  lastUsedAccount,
  error,
}: {
  readonly pinnedAccount?: string;
  readonly nativeSignIn?: boolean;
  readonly pending?: UsageAccountRoutingPending;
  readonly lastUsedAccount?: string;
  readonly error?: string;
}): JSX.Element {
  if (error)
    return (
      <Notice
        intent="destructive"
        errorSource="usage-account-pin"
        title="Couldn't change the account"
        data-testid="usage-indicator-account-routing-error"
      >
        {error}
      </Notice>
    );
  let text: ReactNode;
  if (pending) {
    text = <>After this reply: {pendingName(pending)} · This chat only.</>;
  } else if (nativeSignIn) {
    text = 'Using Claude login · This chat only.';
  } else if (pinnedAccount !== undefined) {
    text = (
      <>
        Pinned to <span className={REPLAY_BLOCK_CLASS}>{pinnedAccount}</span> ·
        This chat only.
      </>
    );
  } else if (lastUsedAccount !== undefined) {
    text = (
      <>
        Automatic · Last used{' '}
        <span className={REPLAY_BLOCK_CLASS}>{lastUsedAccount}</span>
      </>
    );
  } else {
    text = 'Automatic routing for this chat.';
  }
  return (
    <p
      role="status"
      data-testid="usage-indicator-account-routing"
      className="text-2xs fg-tertiary"
    >
      {text}
    </p>
  );
}
