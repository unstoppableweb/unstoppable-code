import { useContext, type JSX } from 'react';
import {
  UsageAccountConnectorNote,
  UsageAccountNativeSignInChoice,
  UsageAccountProxyGroupLabel,
  UsageAccountRoutingChoice,
  UsageAccountRoutingStatus,
  UsageIndicatorAccountSummary,
} from '@canopy/ui-shared/components';
import { LabBrandDisplayNameContext } from './componentsLabStageContext';

const noop = (): void => undefined;

const LIMITS = [
  { id: 'weekly', label: '7-day window', usedPercent: 28, resetsAt: undefined },
];

/**
 * The usage popover's per-chat account pin (CAN-10365): Automatic, each
 * Pin state on an account card, and the line under the cards.
 */
export function ProxyPinSpecimen(): JSX.Element {
  const appName = useContext(LabBrandDisplayNameContext);
  return (
    <div className="flex w-95 flex-col gap-4">
      <div className="flex flex-col gap-2">
        <p className="text-xs fg-tertiary">Automatic: on, off, busy</p>
        <UsageAccountRoutingChoice automatic onChooseAutomatic={noop} />
        <UsageAccountRoutingChoice automatic={false} onChooseAutomatic={noop} />
        <UsageAccountRoutingChoice
          automatic={false}
          busy
          onChooseAutomatic={noop}
        />
      </div>
      <div className="flex flex-col gap-1">
        <p className="text-xs fg-tertiary">
          Account cards: can pin, pinned, busy, can&apos;t pin, pinned at its
          limit
        </p>
        <UsageIndicatorAccountSummary
          providerLabel="Claude"
          plan="API key"
          account="Gateway1"
          detail="Not used yet"
          limits={[]}
          pin={{ pinned: false, onToggle: noop }}
        />
        <UsageIndicatorAccountSummary
          providerLabel="Claude"
          plan="Claude Max 20x"
          account="claude2@example.com"
          detail="75% of turns"
          limits={LIMITS}
          pin={{ pinned: true, onToggle: noop }}
        />
        <UsageIndicatorAccountSummary
          providerLabel="Claude"
          plan="Claude Max 5x"
          account="claude1@example.com"
          detail="25% of turns"
          limits={LIMITS}
          pin={{ pinned: false, busy: true, onToggle: noop }}
        />
        <UsageIndicatorAccountSummary
          providerLabel="Claude"
          plan="API key"
          account="team-pool"
          detail="Not used yet"
          limits={[]}
          pin={{
            pinned: false,
            onToggle: noop,
            unavailableReason:
              "Shares its model prefix with another account, so the proxy can't keep a chat on it alone.",
          }}
        />
        <UsageIndicatorAccountSummary
          providerLabel="Claude"
          plan="API key"
          account="Gateway1"
          detail="50% of turns"
          limits={[]}
          pin={{
            pinned: true,
            onToggle: noop,
            problem: {
              title: 'Limit reached',
              body: 'Gateway1 reached its limit. This chat stays pinned and waits for it. Choose another account or Automatic to continue now.',
            },
          }}
        />
      </div>
      <div className="flex flex-col gap-2">
        <p className="text-xs fg-tertiary">
          Status line: Automatic, last used, pinned, Claude login, after this
          reply, failed change
        </p>
        <UsageAccountRoutingStatus />
        <UsageAccountRoutingStatus lastUsedAccount="Claude2" />
        <UsageAccountRoutingStatus pinnedAccount="Gateway1" />
        <UsageAccountRoutingStatus nativeSignIn />
        <UsageAccountRoutingStatus pending={{ kind: 'native-sign-in' }} />
        <UsageAccountRoutingStatus
          pending={{ kind: 'pin', account: 'Gateway1' }}
        />
        <UsageAccountRoutingStatus error="That account is no longer on the proxy." />
      </div>
      <div className="flex flex-col gap-2" data-testid="lab-native-sign-in">
        <p className="text-xs fg-tertiary">
          Claude login (CAN-10320): available, chosen, signed out, blocked by an
          organization gateway, unsupported model
        </p>
        <UsageAccountNativeSignInChoice
          chosen={false}
          account="you@example.com"
          onChoose={noop}
        />
        <UsageAccountNativeSignInChoice
          chosen
          account="you@example.com"
          onChoose={noop}
        />
        <UsageAccountNativeSignInChoice
          chosen={false}
          blockedReason="Claude isn't logged in on this computer. Log in to Claude to use it for this chat."
          fix={{ label: 'Log in to Claude', onClick: noop }}
          onChoose={noop}
        />
        <UsageAccountNativeSignInChoice
          chosen={false}
          account="you@example.com"
          blockedReason="Your organization requires its AI gateway for this chat, so it can't use a Claude login."
          onChoose={noop}
        />
        <UsageAccountNativeSignInChoice
          chosen={false}
          account="you@example.com"
          blockedReason="This model runs only on AI Credits, so it can't use a Claude login."
          onChoose={noop}
        />
        <UsageAccountProxyGroupLabel
          label="Multi-account proxy"
          appName={appName}
        />
        <UsageAccountConnectorNote nativeSignIn={false} appName={appName} />
        <UsageAccountConnectorNote
          nativeSignIn
          account="you@example.com"
          appName={appName}
        />
      </div>
    </div>
  );
}
