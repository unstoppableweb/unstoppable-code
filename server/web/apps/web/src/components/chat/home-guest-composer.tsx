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
  readonly signedIn: boolean;
}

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
        workspaceTestId="home-composer-workspace"
        statusTestId="home-composer-submitting"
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
      <ErrorBanner
        errorSource="home-composer-error-guest"
        className=""
        error={error}
        testId="home-composer-error"
      />
    </div>
  );
}
