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
  SidebarAccountRailActions,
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

/** The personal wallet: the account menu's only AI Credits target. */
const PERSONAL_CREDITS_TARGET: CreditsBillingTarget = { kind: 'personal' };

export interface SidebarAccountMenuProps {
  user: AccountMenuUser;
  billing?: BillingChrome | null;
  isGuest?: boolean;
  /**
   * Own provider keys are offered here (CAN-7502), so a connected key may
   * carry a 0-credit send. Off, the menu reads nothing more.
   */
  ownKeysOffered?: boolean;
  /**
   * The paired computer's agent accounts and their usage (CAN-10864), for
   * the row's usage line and card; null or absent shows none.
   */
  usage?: SidebarAccountUsage | null;
}

/**
 * The AI Credits row, re-reading its balance each time the menu opens (the
 * menu mounts its rows only while open). Until the read lands, and when it
 * fails, the row names the destination without a number. At zero it offers
 * the purchase.
 */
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
      // A connected own key or gateway under the own-key allowance carries
      // a 0-credit send, so a zero balance then needs no purchase.
      otherBillingSourceReady={otherBillingSourceReady}
      // A signed-in person can always buy for their own wallet.
      canPurchase
    />
  );
}

/**
 * Web's bottom-pinned account control. A thin wrapper: the row, the
 * line, the upward menu and the feedback dialog are the shared components
 * extracted from the desktop sidebar, so both apps render the same account
 * row; web only supplies its identity, its billing chrome, its menu rows and
 * where its Settings and feedback go. The unframed row is used because both
 * web slots — the sidebar's `footer` slot and the plugins fallback header —
 * already draw their own divider and padding.
 *
 * Personal only (CAN-4057): the row and menu are the signed-in person's,
 * whatever context is selected. Organization actions live on the switcher
 * at the top of the rail (`WebSidebarContextSwitcher`).
 */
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
  // Billing chrome resolves only while billing is on for this viewer; the
  // menu then leads with AI Credits, the one thing bought here.
  const creditsVisible = !isGuest && billing != null;
  // Always the person's own wallet (CAN-4057), whatever context is selected:
  // an organization's pool is on the switcher, for its OWNER.
  const accountKey = `${user.accountKey ?? user.email}|${user.authGeneration ?? ''}`;
  const aiCredits = useSidebarAiCreditsBalance(
    creditsVisible ? PERSONAL_CREDITS_TARGET : null,
    accountKey,
  );
  // Read with the page, so the row doesn't change under the pointer when
  // the menu first opens; re-read on each open with the balance. Only own
  // keys make another source possible, so without them nothing is read.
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
          // The trigger keeps the id the portal E2E suite selects.
          testIds={{ row: 'sidebar-account-menu-trigger' }}
          usage={usage}
          // The same rail actions desktop pins beside the row — but a guest gets
          // neither of them, and the rail carries `Sign in` instead.
          //
          // Feedback: the reports API rejects guest browser sessions (the session
          // gate refuses guests), so a guest is not offered a form that can only
          // fail.
          //
          // Settings: `/chat` is chromeless, so this row is a guest's whole
          // account surface and `Sign in` is the one thing on it worth doing. A
          // gear beside it competed for that attention while pointing at a page a
          // guest has no account to configure — `AccountMenuItems` already
          // withholds its Account row from a guest and offers Sign in in its
          // place, so the rail was the odd one out rather than the last route in.
          railActions={
            <>
              {/* `/chat` has no site header, so a guest's only sign-in
                  affordance after the mint lives here, across from "Guest" on
                  the account row. A real anchor, not a router push: the
                  anonymous account only merges into the account the visitor
                  signs into while the guest session cookie survives the
                  navigation. See the doc comment on `GUEST_SIGN_IN_HREF`. */}
              {isGuest ? (
                <Button
                  href={GUEST_SIGN_IN_HREF}
                  data-testid="sidebar-account-sign-in"
                  variant="ghost"
                  size="sm"
                >
                  Log in
                </Button>
              ) : null}
              <SidebarAccountRailActions
                {...(feedback
                  ? { onFeedback: (): void => setFeedbackOpen(true) }
                  : {})}
                feedbackOpen={feedbackOpen}
                {...(isGuest
                  ? {}
                  : { onSettings: (): void => router.push('/account') })}
              />
            </>
          }
          menu={(close) => (
            // The quiet rows every action menu shares (the worktree menu's).
            <ActionMenuRowStyle>
              {/* The top of the menu (CAN-4057): who is signed in, then the
                  one billing status and action, then the divider. The menu is
                  the person's whatever context is selected, so it names them
                  with their email even though the anchor shows the name.

                  The billing block matches desktop's shape
                  (`renderer/src/components/sidebar/SidebarAccountMenu.tsx`):
                  the personal AI Credits row.

                  A guest keeps the plain name block — they have no wallet
                  and no real email. */}
              {isGuest ? (
                <>
                  <AccountMenuIdentity user={user} isGuest planPill={null} />
                  <MenuDivider />
                </>
              ) : (
                <>
                  <SidebarAccountMenuHeader
                    name={user.name}
                    email={user.email}
                    image={user.image ?? null}
                  />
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
                  <MenuDivider />
                </>
              )}
              <AccountMenuItems
                user={user}
                isGuest={isGuest}
                onNavigate={close}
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
