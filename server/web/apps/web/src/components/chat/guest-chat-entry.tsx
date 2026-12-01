'use client';

import { useCallback, useEffect, useMemo, useState, type JSX } from 'react';
import { AUTH_NAV_ROUTES, CHAT_PAGE } from '@/lib/account-api-contracts';
import { CALLBACK_URL_PARAM } from '@/lib/callback-url';
import { BrandLogo } from '@/components/canopy-logo';
import { useGuestGate } from '@/components/guest-gate';
import {
  GuestComposer,
  SIGN_UP_HANDOFF_MESSAGE,
} from '@/components/chat/guest-composer';
import { useGuestComposerHandoff } from '@/components/chat/use-guest-composer-handoff';
import {
  COMPOSER_HERO_CHROME_ROW_CLASSNAME,
  ComposerHeroLayout,
} from '@/components/remote-control/composer-hero-layout';
import { ComposerLegalFootnote } from '@/components/remote-control/composer-legal-footnote';
import { SuggestedPromptRows } from '@/components/remote-control/suggested-prompt-rows';
import {
  LayoutTierProvider,
  useLayoutTier,
  Button,
} from '@canopy/ui-shared/components';
import type { CloudModelCatalogResponse } from '@/lib/cloud/model-catalog';
import {
  isMobileLayoutTier,
  type LayoutTier,
} from '@canopy/ui-shared/lib/layout-tier';
import type { SuggestedPrompt } from '@/components/remote-control/suggestedPrompts';
import { ErrorBanner } from '@canopy/ui-shared/primitives/StatusBlocks';

const SIGN_IN_HREF = `${AUTH_NAV_ROUTES.login}?${new URLSearchParams({
  [CALLBACK_URL_PARAM]: CHAT_PAGE,
}).toString()}`;

/** Server-owned inputs for the pre-session composer. */
export interface GuestChatEntryProps {
  readonly sidebarFrameAvailable?: boolean;
  readonly availableModels: CloudModelCatalogResponse;
  readonly newTaskHeading: string;
  readonly newTaskHeadingIndex: number;
  /**
   * Responsive tier seeded from the request User Agent by the route, used as
   * the first-paint snapshot so a phone does not render the desktop shell and
   * then snap. Absent falls back to the client `matchMedia` subscription
   * alone, i.e. today's behavior.
   */
  readonly layoutTier?: LayoutTier;
  /**
   * Suggested-prompt rows for the phone entry screen, picked once per page
   * load by the server route. Picking in the browser instead would either
   * mismatch hydration or swap the rows after first paint; see
   * `portal/suggestedPrompts`.
   */
  readonly suggestedPrompts?: readonly SuggestedPrompt[];
}

/**
 * Unauthenticated entry point for the cloud chat surface (REG-2784).
 *
 * Web chat is paid-only (CAN-4769): nothing here creates an account. Send
 * saves the prompt and goes to sign up, where one line says chats use AI
 * Credits, with `/chat` as the callback; the New Task view there opens
 * checkout when the balance is empty and sends the prompt once it is funded.
 */
export function GuestChatEntry({
  layoutTier,
  ...rest
}: GuestChatEntryProps): JSX.Element {
  // The provider has to sit ABOVE the component that reads the tier, so the
  // seed and its consumers cannot live in one function body. This split is the
  // whole reason for the inner component below.
  return (
    <LayoutTierProvider tier={layoutTier}>
      <GuestChatEntryContent {...rest} />
    </LayoutTierProvider>
  );
}

function GuestChatEntryContent({
  availableModels,
  newTaskHeading,
  newTaskHeadingIndex,
  suggestedPrompts,
  sidebarFrameAvailable = false,
}: Omit<GuestChatEntryProps, 'layoutTier'>): JSX.Element {
  const tier = useLayoutTier();
  // Handed over at every tier, not only the phone that shows them: the far
  // side can show rows at any width, and it must show these rather than
  // re-pick. Memoized so the send callback does not change every render.
  const suggestedPromptIds = useMemo(
    () => suggestedPrompts?.map((prompt) => prompt.id),
    [suggestedPrompts],
  );
  // Bumped on every suggestion tap to REMOUNT the composer.
  //
  // `ChatInput` reads `initialText` exactly once, at editor mount, and ignores
  // it afterwards — Slate owns its own document from then on, so calling
  // `setComposerText` alone updates the draft the host holds while leaving the
  // visible editor empty. Remounting is how the New Task view already reseeds
  // a preserved draft when its target changes (it keys the composer per
  // workspace), so this is the established path rather than a new one. It also
  // re-runs `autoFocus`, which lands the caret at the seeded text — exactly
  // where someone who just tapped a suggestion wants to continue.
  const [promptSeed, setPromptSeed] = useState(0);

  const {
    composerText,
    setComposerText,
    composerFileReferences,
    setComposerFileReferences,
    selectedModel,
    setSelectedModel,
    catalog,
    modelLibraryAccess,
    sending,
    error,
    handleSend,
    handleSignIn,
  } = useGuestComposerHandoff({
    availableModels,
    newTaskHeadingIndex,
    suggestedPromptIds,
    signedIn: false,
    source: 'chat_entry',
  });

  const guestGate = useGuestGate();
  useEffect(
    () =>
      guestGate.registerAttachmentDraftSource({ kind: 'new-task' }, () => ({
        target: { kind: 'new-task' },
        text: composerText,
        fileReferences: composerFileReferences,
        modelId: selectedModel,
        autoSend: false,
      })),
    [guestGate, composerText, composerFileReferences, selectedModel],
  );

  const handleSuggestedPrompt = useCallback(
    (text: string): void => {
      setComposerText(text);
      // A suggestion replaces the draft wholesale, so any mention pills the
      // previous draft carried would be orphaned references into text that is
      // gone.
      setComposerFileReferences([]);
      setPromptSeed((current): number => current + 1);
    },
    [setComposerText, setComposerFileReferences],
  );

  return (
    /* An app frame, not a page: `h-full min-h-0` hands the hero a definite
          height to centre against. The wrapper keeps the `guest-chat-entry`
          test id so existing colour probes that walk `closest()` still
          resolve. */
    <div
      className="relative flex h-full min-h-0 flex-col"
      data-testid="guest-chat-entry"
    >
      {sidebarFrameAvailable && !isMobileLayoutTier(tier) && (
        // The rail takes the mark and Sign in, not the 44px. New Task keeps
        // `remote-control-new-task-chrome-row` above its hero whenever the rail is
        // present, so without this spacer the composer centres against 44px
        // more here and drops 22px on the handoff. Below desktop the frame's
        // `remote-control-mobile-topbar` holds the same 44px on both sides, and the
        // two never stack.
        <div
          className={`${COMPOSER_HERO_CHROME_ROW_CLASSNAME} pointer-events-none`}
          data-testid="guest-chat-entry-chrome-row"
        />
      )}
      {!sidebarFrameAvailable && (
        <div
          // NO `border-b`. The mark and Sign in float in the corners of a
          // reserved row; they are not a header band. The far side reserves the
          // same 44px and paints nothing in it, so a rule here would be an edge
          // that exists for one frame and is gone the next — the same class of
          // flinch as the vertical jump, just horizontal. The row's job is to
          // hold height, and only height.
          className={`${COMPOSER_HERO_CHROME_ROW_CLASSNAME} relative z-10 justify-between gap-2`}
          data-testid="guest-chat-entry-header"
        >
          {/* Identity, not navigation. A visitor who has typed into the
              composer but not yet sent has unsaved work, and a logo that
              quietly routed to the marketing page would throw it away — so this
              is a mark, not a link home. `BrandLogo` reads the active brand and
              labels itself, so nothing here is brand-specific.

              `fg-accent` is not decoration. Both brand logos paint with
              `currentColor`, so an unstyled mark silently inherits the surface
              foreground and renders flat white on dark and flat black on light
              — the brand palette dropped without anything failing. Every other
              call site (`site-header`, `top-nav`, login, invite, pending,
              two-factor) passes the same class for the same reason.

              IN THE ROW, not absolutely positioned beside it. The mark used to
              sit at `top-4 sm:top-6` from the surface's own corner, which was
              flush with Sign in only while Sign in was absolute too. Once Sign
              in moved into this 44px flow row it centred at 22px while the mark
              stayed at 38px — 16px of misalignment on the first screen a
              visitor sees, with the mark hanging below the chrome row into the
              hero. Sharing the row makes one `items-center` decide both, and
              one `px-2` decide both insets, so the corner cannot go asymmetric
              again. */}
          <BrandLogo
            size={28}
            className="fg-accent"
            data-testid="guest-chat-entry-brand"
          />
          {/* Stays a real anchor: this is a navigation, and routing it through
              JS would drop middle-click, cmd/ctrl-click, and the status-bar URL
              preview. The draft is written on activation so the message
              survives the login round trip. */}
          <Button
            href={SIGN_IN_HREF}
            variant="secondary"
            data-testid="guest-chat-entry-sign-in"
            onClick={handleSignIn}
            onAuxClick={(event): void => {
              if (event.button === 1) handleSignIn();
            }}
          >
            Sign in
          </Button>
        </div>
      )}
      <ComposerHeroLayout
        testId="guest-chat-entry-hero"
        headingTestId="guest-chat-entry-heading"
        heading={newTaskHeading}
        statusTestId="guest-chat-entry-status"
        heroActions={
          // PHONE ONLY. At tablet and desktop the centred hero already reads
          // well and the rows would be filler competing with the composer; the
          // defect they answer — a phone screen with nothing to tap and 400px
          // of nothing above the fold — does not exist at those widths.
          tier === 'phone' &&
          suggestedPrompts &&
          suggestedPrompts.length > 0 ? (
            <SuggestedPromptRows
              prompts={suggestedPrompts}
              surface="chat"
              onSelect={handleSuggestedPrompt}
              testId="guest-chat-entry-suggestions"
            />
          ) : null
        }
        composer={
          <GuestComposer
            isGuest
            // Only a viewer with no session reaches this entry.
            signedOut
            key={promptSeed}
            composerText={composerText}
            setComposerText={setComposerText}
            composerFileReferences={composerFileReferences}
            setComposerFileReferences={setComposerFileReferences}
            selectedModel={selectedModel}
            setSelectedModel={setSelectedModel}
            catalog={catalog}
            modelLibraryAccess={modelLibraryAccess}
            sending={sending}
            // Send leaves for sign up, not for the chat, so the status says
            // where it is going (CAN-7493).
            sendingLabel={SIGN_UP_HANDOFF_MESSAGE}
            onSend={(input): void => {
              void handleSend(input);
            }}
            autoFocus
          />
        }
        status={
          // Only errors live here now. Progress moved into the composer's own
          // footer band, where it cannot move the box; an error is the
          // deliberate exception, allowed to shift the viewport because it is
          // rare and we want to CTA to it. The slot's `hasRenderableContent`
          // padding therefore pads for errors only, which is correct.
          error ? (
            // Inline rather than a dead-end card, so a failed save never
            // takes the typed message with it.
            <div className="w-full max-w-xl">
              <ErrorBanner
                errorSource="guest-chat-entry-error"
                className=""
                error={error}
                testId="guest-chat-entry-error"
              />
            </div>
          ) : null
        }
        footnote={
          // Stated where the consent happens: the visitor writes the message
          // here, before any signup form, so the composer is the gesture that
          // accepts it. Quiet by design: present and readable,
          // never competing with the thing above it.
          //
          // Shared with the signed-in first-run hero this navigates into, so
          // the agreement does not vanish during the handoff. Nothing about
          // credits shows before Send: the sign-up page says it (CAN-7493).
          <ComposerLegalFootnote testId="guest-chat-entry-legal" />
        }
      />
    </div>
  );
}
