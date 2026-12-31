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
import { type LayoutTier } from '@canopy/ui-shared/lib/layout-tier';
import type { SuggestedPrompt } from '@/components/remote-control/suggestedPrompts';
import { ErrorBanner } from '@canopy/ui-shared/primitives/StatusBlocks';

const SIGN_IN_HREF = `${AUTH_NAV_ROUTES.login}?${new URLSearchParams({
  [CALLBACK_URL_PARAM]: CHAT_PAGE,
}).toString()}`;

export interface GuestChatEntryProps {
  readonly sidebarFrameAvailable?: boolean;
  readonly availableModels: CloudModelCatalogResponse;
  readonly newTaskHeading: string;
  readonly newTaskHeadingIndex: number;
  readonly layoutTier?: LayoutTier;
  readonly suggestedPrompts?: readonly SuggestedPrompt[];
}

export function GuestChatEntry({
  layoutTier,
  ...rest
}: GuestChatEntryProps): JSX.Element {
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
  const suggestedPromptIds = useMemo(
    () => suggestedPrompts?.map((prompt) => prompt.id),
    [suggestedPrompts],
  );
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
      setComposerFileReferences([]);
      setPromptSeed((current): number => current + 1);
    },
    [setComposerText, setComposerFileReferences],
  );

  return (
    <div
      className="relative flex h-full min-h-0 flex-col"
      data-testid="guest-chat-entry"
    >
      {!sidebarFrameAvailable && (
        <div
          className={`${COMPOSER_HERO_CHROME_ROW_CLASSNAME} relative z-10 justify-between gap-2`}
          data-testid="guest-chat-entry-header"
        >
          <BrandLogo
            size={28}
            className="fg-accent"
            data-testid="guest-chat-entry-brand"
          />
          <Button
            href={SIGN_IN_HREF}
            variant="secondary"
            data-testid="guest-chat-entry-sign-in"
            onClick={handleSignIn}
            onAuxClick={(event): void => {
              if (event.button === 1) handleSignIn();
            }}
          >
            Log in
          </Button>
        </div>
      )}
      <ComposerHeroLayout
        testId="guest-chat-entry-hero"
        headingTestId="guest-chat-entry-heading"
        heading={newTaskHeading}
        statusTestId="guest-chat-entry-status"
        heroActions={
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
            sendingLabel={SIGN_UP_HANDOFF_MESSAGE}
            onSend={(input): void => {
              void handleSend(input);
            }}
            autoFocus
          />
        }
        status={
          error ? (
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
        footnote={<ComposerLegalFootnote testId="guest-chat-entry-legal" />}
      />
    </div>
  );
}
