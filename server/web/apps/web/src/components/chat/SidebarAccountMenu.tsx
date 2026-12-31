'use client';

import { type JSX, useCallback, useEffect, useState } from 'react';
import {
  accountBillingPath,
  type CreditsBillingTarget,
} from '@canopy/protocol/billing';
import { useRouter } from 'next/navigation';
import { useOptionalCanopyClient } from '@canopy/app-state';
import {
  FeedbackReportDialog,
  SidebarAccountMenuHeader,
  SidebarAccountRow,
  type SidebarAccountUsage,
} from '@canopy/ui-app';
import { BalanceSurface } from '@canopy/ui-app/credits';
import { ActionMenuRowStyle, MenuDivider } from '@canopy/ui-shared';
import { Button } from '@canopy/ui-shared/components';
import { useBrand } from '@/components/brand-provider';
import type { BillingChrome } from '@/lib/billing/billing-chrome';
import {
  AccountMenuIdentity,
  AccountMenuItems,
  GUEST_SIGN_IN_HREF,
  type AccountMenuUser,
} from '@/components/account-menu-items';
import { useOtherBillingSourceReady } from './use-other-billing-source-ready';
import { useSidebarAiCreditsBalance } from './use-sidebar-ai-credits-balance';

const PERSONAL_CREDITS_TARGET: CreditsBillingTarget = { kind: 'personal' };

export interface SidebarAccountMenuProps {
  user: AccountMenuUser;
  billing?: BillingChrome | null;
  isGuest?: boolean;
  ownKeysOffered?: boolean;
  usage?: SidebarAccountUsage | null;
}

function AiCreditsMenuRow({
  balanceCredits,
  otherBillingSourceReady,
  onOpen,
  onSelect,
}: {
  balanceCredits: number | null;
  otherBillingSourceReady: boolean;
  onOpen: () => void;
  onSelect: () => void;
}): JSX.Element | null {
  useEffect(() => {
    onOpen();
  }, [onOpen]);
  return (
    <BalanceSurface
      density="row"
      balanceCredits={balanceCredits}
      onSelect={onSelect}
      otherBillingSourceReady={otherBillingSourceReady}
      canPurchase
    />
  );
}

export function SidebarAccountMenu({
  user,
  billing,
  isGuest = false,
  ownKeysOffered = false,
  usage = null,
}: SidebarAccountMenuProps): JSX.Element {
  const router = useRouter();
  const brand = useBrand();
  const canopyClient = useOptionalCanopyClient();
  const feedback =
    !isGuest && canopyClient?.capabilities.feedbackReports === true
      ? canopyClient.feedback
      : undefined;
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const creditsVisible = !isGuest && billing != null;
  const accountKey = `${user.accountKey ?? user.email}|${user.authGeneration ?? ''}`;
  const aiCredits = useSidebarAiCreditsBalance(
    creditsVisible ? PERSONAL_CREDITS_TARGET : null,
    accountKey,
  );
  const otherBillingSource = useOtherBillingSourceReady(
    creditsVisible && ownKeysOffered ? accountKey : null,
  );
  const refreshCredits = aiCredits.refresh;
  const refreshOtherBillingSource = otherBillingSource.refresh;
  const onCreditsRowOpen = useCallback((): void => {
    refreshCredits();
    refreshOtherBillingSource();
  }, [refreshCredits, refreshOtherBillingSource]);
  return (
    <>
      <div className="flex w-full min-w-0 flex-col">
        <SidebarAccountRow
          identity={{
            name: user.name,
            email: user.email,
            image: user.image ?? null,
            signedIn: true,
          }}
          testIds={{ row: 'sidebar-account-menu-trigger' }}
          usage={usage}
          railActions={
            isGuest ? (
              <Button
                href={GUEST_SIGN_IN_HREF}
                data-testid="sidebar-account-sign-in"
                variant="ghost"
                size="sm"
              >
                Log in
              </Button>
            ) : undefined
          }
          menu={(close) => (
            <ActionMenuRowStyle>
              {isGuest ? (
                <>
                  <AccountMenuIdentity user={user} isGuest planPill={null} />
                  <MenuDivider />
                </>
              ) : (
                <SidebarAccountMenuHeader name={user.name} email={user.email}>
                  {creditsVisible ? (
                    <AiCreditsMenuRow
                      balanceCredits={aiCredits.balanceCredits}
                      otherBillingSourceReady={otherBillingSource.ready}
                      onOpen={onCreditsRowOpen}
                      onSelect={(): void => {
                        close();
                        router.push(accountBillingPath());
                      }}
                    />
                  ) : null}
                </SidebarAccountMenuHeader>
              )}
              <AccountMenuItems
                user={user}
                isGuest={isGuest}
                onNavigate={close}
                {...(feedback
                  ? { onFeedback: () => setFeedbackOpen(true) }
                  : {})}
              />
            </ActionMenuRowStyle>
          )}
        />
      </div>
      {feedbackOpen && feedback ? (
        <FeedbackReportDialog
          appName={brand.displayName}
          client={feedback}
          diagnosticsSupported={false}
          onClose={(): void => setFeedbackOpen(false)}
        />
      ) : null}
    </>
  );
}
