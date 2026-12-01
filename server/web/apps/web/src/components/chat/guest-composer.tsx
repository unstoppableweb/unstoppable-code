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

/**
 * The pre-session composer's placeholder, shared by the `/chat` lander and the
 * /work hero so the copy cannot drift between the two hosts of the
 * same box. It is the phone form `defaultChatPlaceholder` produces inside a
 * live chat with skills available, taken from that helper so the two cannot
 * drift either.
 */
const PRE_SESSION_PLACEHOLDER = defaultChatPlaceholder(true, false, true);

/**
 * The status a signed-out Send shows while it leaves for sign up (CAN-7493).
 * Shared by both hosts so the copy cannot drift between them.
 */
export const SIGN_UP_HANDOFF_MESSAGE = 'Taking you to sign up…';

export interface GuestComposerProps {
  readonly isGuest: boolean;
  /**
   * The viewer has no session at all, so `catalog` is the server's signed-out
   * projection (`loadCloudModelCatalogForAnonymous`) and the picker shows no
   * billing cues. False for a signed-in or legacy anonymous viewer, whose
   * catalog keeps its locks and billing cues.
   */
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
  /** The catalog's model-library access, as the server resolved it. */
  readonly modelLibraryAccess?: ModelLibraryAccess;
  readonly sending: boolean;
  readonly onSend: (input?: {
    text: string;
    fileReferences: SerializedFileReference[];
  }) => void;
  readonly autoFocus?: boolean;
  readonly workspaceTestId?: string;
  readonly statusTestId?: string;
  /**
   * The in-progress status after Send. Defaults to the string the far side of
   * a `/chat` handoff renders; a host whose send goes to sign up says so.
   */
  readonly sendingLabel?: string;
}

/**
 * The pre-session composer, and nothing else: the editor, its footer row, and
 * its in-progress status.
 *
 * No heading, no hero, no legal footnote, and no error row — a host owns all of
 * those, because the whole point of this component is that its BOX is fixed.
 * It does not shift or change size in any state, so an arbitrary surface can
 * drop it in and style around it. The one deliberate exception is errors, which
 * hosts render below the composer and are allowed to move the viewport.
 */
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
    // The portable component owns guest-ness. Otherwise a new host that omits
    // the provider silently gets `NO_GATE`, leaving attachment interception
    // inert while the rest of the composer appears functional.
    <GuestGateProvider isGuest={isGuest}>
      {/* Public pages render this composer outside the settings host, which
          provides the purchase action everywhere else. */}
      <WebCreditsPurchaseProvider>
        <ChatInput
          composerText={composerText}
          setComposerText={setComposerText}
          commandsDisabled={false}
          // THE IN-CHAT PHONE STRING, on purpose and at every width. The
          // capability derivation would say the bare "Send a message" here: this
          // composer has no session, so it has no slash catalog to name, and the
          // box read as a lesser thing than the one it hands off to. The
          // trade is stated rather than hidden — `/` does not open a typeahead
          // until the handoff lands, so this names the product's affordance
          // one step before it is reachable.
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
              {/* Guests see the Chats destination in both hosts of this composer.
                Signed-in /work viewers keep the project destination. */}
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
            // Out of flow inside the footer band, so the composer's bounding box is
            // byte-identical whether or not this is showing. By default the same
            // string as the far side of the handoff renders, already on screen
            // before the navigation.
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
