'use client';

import type { JSX } from 'react';
import type { SerializedFileReference } from '@canopy/ui-rich/types';
import type { ModelCatalog, ModelLibraryAccess } from '@canopy/protocol/models';
import { DEFAULT_COWORK_WORKSPACE_NAME } from '@canopy/protocol/ui-labels';
import { defaultChatPlaceholder } from '@canopy/ui-shared/lib';
import { DEFAULT_WORKSPACE_NAME } from '@/components/chat/default-workspace-name';
import { WebCreditsPurchaseProvider } from '@/components/billing/web-credits-purchase-provider';
import { GuestGateProvider } from '@/components/guest-gate';
import { ChatInput } from '@/components/remote-control/chat/chat-input';
import {
  RemoteControlProgressStatus,
  STARTING_CHAT_MESSAGE,
} from '@/components/remote-control/remote-control-hydration-loading';
import {
  COMPOSER_FOOTER_ROW_CLASSNAME,
  ComposerWorkspacePlaceholder,
} from '@/components/remote-control/chat/composer-footer';

const PRE_SESSION_PLACEHOLDER = defaultChatPlaceholder(true, false, true);

export const SIGN_UP_HANDOFF_MESSAGE = 'Taking you to sign up…';

export interface GuestComposerProps {
  readonly isGuest: boolean;
  readonly signedOut: boolean;
  readonly composerText: string;
  readonly setComposerText: (value: string) => void;
  readonly composerFileReferences: SerializedFileReference[];
  readonly setComposerFileReferences: (
    value: SerializedFileReference[],
  ) => void;
  readonly selectedModel: string | undefined;
  readonly setSelectedModel: (value: string | undefined) => void;
  readonly catalog: ModelCatalog;
  readonly modelLibraryAccess?: ModelLibraryAccess;
  readonly sending: boolean;
  readonly onSend: (input?: {
    text: string;
    fileReferences: SerializedFileReference[];
  }) => void;
  readonly autoFocus?: boolean;
  readonly workspaceTestId?: string;
  readonly statusTestId?: string;
  readonly sendingLabel?: string;
}

export function GuestComposer({
  isGuest,
  signedOut,
  composerText,
  setComposerText,
  composerFileReferences,
  setComposerFileReferences,
  selectedModel,
  setSelectedModel,
  catalog,
  modelLibraryAccess,
  sending,
  onSend,
  autoFocus = false,
  workspaceTestId = 'guest-chat-entry-workspace',
  statusTestId = 'guest-chat-entry-submitting',
  sendingLabel = STARTING_CHAT_MESSAGE,
}: GuestComposerProps): JSX.Element {
  return (
    <GuestGateProvider isGuest={isGuest}>
      <WebCreditsPurchaseProvider>
        <ChatInput
          composerText={composerText}
          setComposerText={setComposerText}
          commandsDisabled={false}
          placeholderOverride={PRE_SESSION_PLACEHOLDER}
          sendBlocked={sending}
          autoFocus={autoFocus}
          turnInFlight={false}
          visibleStatus="active"
          onSend={onSend}
          onStop={() => {}}
          initialText={composerText}
          initialFileReferences={composerFileReferences}
          onFileReferencesChange={setComposerFileReferences}
          model={selectedModel}
          availableModels={catalog}
          modelLibraryAccess={modelLibraryAccess}
          hideModelBilling={signedOut}
          onSelectModel={setSelectedModel}
          chatControlsVisible
          canUsePlanMode={false}
          planMode={false}
          footerSlot={
            <div className={COMPOSER_FOOTER_ROW_CLASSNAME}>
              <ComposerWorkspacePlaceholder
                label={
                  isGuest
                    ? DEFAULT_COWORK_WORKSPACE_NAME
                    : DEFAULT_WORKSPACE_NAME
                }
                testId={workspaceTestId}
              />
            </div>
          }
          footerStatus={
            sending ? (
              <RemoteControlProgressStatus testId={statusTestId} align="end">
                {sendingLabel}
              </RemoteControlProgressStatus>
            ) : null
          }
        />
      </WebCreditsPurchaseProvider>
    </GuestGateProvider>
  );
}
