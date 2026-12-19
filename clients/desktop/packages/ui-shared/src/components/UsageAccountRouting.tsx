import type { JSX, ReactNode } from 'react';
import { Button } from '../primitives/Button';
import { ChoiceField } from '../primitives/Choice';
import { Notice } from '../primitives/Notice';
import { REPLAY_BLOCK_CLASS } from '../lib/replay-privacy';

/**
 * The Automatic choice above a usage popover's account cards (CAN-10365): on
 * while no account is pinned to the chat and it doesn't use its Claude
 * sign-in. Choosing it clears the chat's choice; each card's Pin action pins
 * its account instead.
 */
export function UsageAccountRoutingChoice({
  automatic,
  busy = false,
  description = "Uses the proxy's routing settings",
  onChooseAutomatic,
}: {
  readonly automatic: boolean;
  readonly busy?: boolean;
  /** What Automatic uses for this chat now. */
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

/**
 * The device's own Claude login as a choice beside the proxy's accounts
 * (CAN-10320): the chat then runs on that account directly, for this chat
 * only. When it can't be used, the choice is off and says why, with the
 * action that fixes it.
 */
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
  /** The signed-in account, usually its email; absent until known. */
  readonly account?: string;
  /** Why it can't be chosen now. */
  readonly blockedReason?: string;
  readonly onChoose: () => void;
  /** The action that removes the block, such as signing in. */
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

/**
 * The line over the proxy's account cards when the popover also offers the
 * Claude login: whose accounts they are, and which connections their chats
 * get (CAN-10320).
 */
export function UsageAccountProxyGroupLabel({
  label,
  appName,
}: {
  /** The proxy's name, as its Settings page calls it. */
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

/**
 * Which connectors the chat's route lets it load (CAN-10320). It says what
 * the route permits, never that a connector works: only the chat's launch
 * can tell that.
 */
export function UsageAccountConnectorNote({
  nativeSignIn,
  account,
  appName,
}: {
  /** The chat uses, or will next use, its Claude login. */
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

/** A choice waiting for the chat's reply to end, as the status names it. */
export type UsageAccountRoutingPending =
  | { readonly kind: 'automatic' }
  | { readonly kind: 'native-sign-in' }
  | { readonly kind: 'pin'; readonly account: string };

function pendingName(pending: UsageAccountRoutingPending): ReactNode {
  if (pending.kind === 'automatic') return 'Automatic';
  if (pending.kind === 'native-sign-in') return 'Claude login';
  return <span className={REPLAY_BLOCK_CLASS}>{pending.account}</span>;
}

/**
 * What the chat's requests use now, under the account cards: Automatic, the
 * Claude login, or the pinned account, for this chat only; or the choice
 * that applies after the running reply. A failed change says so instead.
 */
export function UsageAccountRoutingStatus({
  pinnedAccount,
  nativeSignIn = false,
  pending,
  lastUsedAccount,
  error,
}: {
  /** The pinned account's name; absent in Automatic. */
  readonly pinnedAccount?: string;
  /** The chat uses its Claude login. */
  readonly nativeSignIn?: boolean;
  /** A choice that applies when the running reply ends. */
  readonly pending?: UsageAccountRoutingPending;
  /** In Automatic, the account that served the chat last. */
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
