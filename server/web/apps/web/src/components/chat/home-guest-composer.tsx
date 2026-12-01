'use client';

import { useRef, type JSX } from 'react';
import {
  MarketingComposerPrompts,
  WORK_PLUGIN_PROMPTS,
} from '@/components/marketing-composer-prompts';
import {
  GuestComposer,
  SIGN_UP_HANDOFF_MESSAGE,
} from '@/components/chat/guest-composer';
import { useGuestComposerHandoff } from '@/components/chat/use-guest-composer-handoff';
import type { CloudModelCatalogResponse } from '@/lib/cloud/model-catalog';
import { ErrorBanner } from '@canopy/ui-shared/primitives/StatusBlocks';

export interface HomeGuestComposerProps {
  readonly isGuest: boolean;
  readonly availableModels: CloudModelCatalogResponse;
  /**
   * True when the viewer already has an account, so send goes straight to the
   * draft handoff instead of signing in first. See `loadWorkComposer` in
   * `app/(marketing)/work/page.tsx` for who gets which.
   */
  readonly signedIn: boolean;
}

/**
 * The portable composer, hosted by the /work hero instead of the `/chat`
 * hero. The composer itself stays identical; this host supplies no additional
 * heading, hero, or legal footnote.
 *
 * The /work host shares its plugin prompt tiles with the product heroes.
 * Selecting a tile fills the draft; it does not send or mutate connected apps.
 *
 * No `newTaskHeadingIndex` — the hero's heading is marketing copy, not one
 * of the rolled `NEW_TASK_HEADINGS`, so there is nothing to preserve across the
 * navigation and `/chat` rolls its own. The send marker still rides along, so
 * the arriving composer stays visibly in progress.
 */
export function HomeGuestComposer({
  isGuest,
  availableModels,
  signedIn,
}: HomeGuestComposerProps): JSX.Element {
  const containerRef = useRef<HTMLDivElement>(null);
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
  } = useGuestComposerHandoff({
    availableModels,
    signedIn,
    source: 'work_hero',
  });

  return (
    <div
      ref={containerRef}
      className="flex w-full flex-col gap-3"
      data-testid="home-guest-composer"
    >
      <GuestComposer
        isGuest={isGuest}
        signedOut={!signedIn}
        composerText={composerText}
        setComposerText={setComposerText}
        composerFileReferences={composerFileReferences}
        setComposerFileReferences={setComposerFileReferences}
        selectedModel={selectedModel}
        setSelectedModel={setSelectedModel}
        catalog={catalog}
        modelLibraryAccess={modelLibraryAccess}
        sending={sending}
        onSend={(input): void => {
          void handleSend(input);
        }}
        // No autofocus on a landing page: stealing the caret on load would
        // hijack the scroll position of a visitor who came to read.
        workspaceTestId="home-composer-workspace"
        statusTestId="home-composer-submitting"
        // Signed out, Send leaves for sign up. A signed-in viewer goes
        // straight to `/chat`, where the default status is still right.
        sendingLabel={signedIn ? undefined : SIGN_UP_HANDOFF_MESSAGE}
      />
      <MarketingComposerPrompts
        prompts={WORK_PLUGIN_PROMPTS}
        disabled={sending}
        onSelect={(prompt) => {
          setComposerText(prompt);
          requestAnimationFrame(() =>
            containerRef.current
              ?.querySelector<HTMLElement>('textarea, [contenteditable="true"]')
              ?.focus(),
          );
        }}
      />
      {/* Below the composer and allowed to shift the section — the one
            deliberate exception to the fixed box. Storage failures are rare, and
            the typed message is still in the composer, so this has to be seen
            rather than tucked into a corner. */}
      <ErrorBanner
        errorSource="home-composer-error-guest"
        className=""
        error={error}
        testId="home-composer-error"
      />
    </div>
  );
}
