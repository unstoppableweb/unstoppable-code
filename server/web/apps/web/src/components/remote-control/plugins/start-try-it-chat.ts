'use client';

import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import type { TryItCapability } from '@canopy/protocol/try-it';
import { mergeTryItCapabilitySelections } from '@canopy/protocol/try-it/staging';
import type { RemoteControlChatTabPluginSelections } from '@canopy/protocol/remote-control/shell';
import {
  appendDraftText,
  buildEditorValueFromMessage,
  serializeEditorValue,
} from '@canopy/ui-rich/editor';
import { useGuestGate } from '@/components/guest-gate';
import {
  STORAGE_UNAVAILABLE_MESSAGE,
  useGuestComposerHandoff,
} from '@/components/chat/use-guest-composer-handoff';
import { CHAT_SHELL_SESSION_ID } from '@/components/chat/chat-session-key';
import { CHAT_PAGE } from '@/lib/account-api-contracts';
import { creditsLoginHref } from '@/lib/login-notice';
import { fetchBackendUrl } from '@/lib/backend-api/base';
import { parsePluginSelectionsInput } from '@/lib/capabilities/cloud-chat-capabilities';
import { navigateToHref } from '@/lib/browser-navigation';
import type { CloudModelCatalogResponse } from '@/lib/cloud/model-catalog';
import { cloudChatLocalId } from '@/lib/cloud-client/cloud-snapshot';
import {
  hasRecoverableGuestDraft,
  peekPendingGuestSend,
  peekGuestDraft,
  writeGuestDraft,
  type TryItCloudHarnessSupport,
} from '@/lib/guest-draft-store';
import {
  clearTryItLaunch,
  readTryItLaunch,
  tryItLaunchStorageKey,
  writeTryItLaunch,
  type WebTryItLaunch,
} from '@/lib/try-it/try-it-launch-store';

/**
 * No catalog of its own: `/chat` resolves the model for the account that
 * arrives, so a guest gets the guest-compatible default there.
 */
const NO_MODEL_CATALOG: CloudModelCatalogResponse = {
  models: [],
  modelHarnesses: {},
  defaultModelId: null,
  defaultModelBlocked: false,
};

export const TRY_IT_CONFLICT_MESSAGE =
  'Open chat to continue your saved draft, then try again.';

/**
 * Query marker a signed-out Try it carries through sign-in, so the detail page
 * starts Try it again once the account resolves (CAN-4769). The request is
 * rebuilt from the page's own capability data, so nothing else is stored.
 */
export const TRY_IT_RESUME_PARAM = 'tryIt';
export const TRY_IT_RESUME_VALUE = 'resume';

/**
 * Sign-in or sign-up href that returns to `location` with the resume marker
 * added, keeping every other query parameter. The page shows the AI Credits
 * line either way. Falls back to a callback-free login if the return path is
 * not a same-origin path.
 */
export function tryItResumeSignInHref(
  location: {
    readonly pathname: string;
    readonly search: string;
  },
  mode: 'signin' | 'signup',
): string {
  const params = new URLSearchParams(location.search);
  params.set(TRY_IT_RESUME_PARAM, TRY_IT_RESUME_VALUE);
  return creditsLoginHref(`${location.pathname}?${params.toString()}`, mode);
}

// All mounted detail hosts share the one pre-session draft boundary.
const activeHandoffs = new Map<string, { capabilityKey: string }>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export type TryItAccountStatus = 'loading' | 'guest' | 'signed-in';

export interface TryItChatRequest {
  readonly capability: TryItCapability;
  readonly prompt: string;
  /** Runtime refs plus the catalog identity, so the chat shows the selection. */
  readonly pluginSelections: RemoteControlChatTabPluginSelections;
  /** The capability's Harness rows; absent when every harness runs it. */
  readonly harnessSupport?: TryItCloudHarnessSupport;
}

export interface TryItChatLauncher {
  readonly account: TryItAccountStatus;
  /**
   * Signed out, or a guest session: `start` does nothing, and the host
   * offers sign-up and sign-in with {@link tryItResumeSignInHref} instead.
   */
  readonly needsSignIn: boolean;
  readonly busy: boolean;
  readonly error: string | null;
  readonly start: (request: TryItChatRequest) => void;
}

/**
 * Detail-page Try it hands an explicit stage-draft intent into the cloud
 * shell. The normal empty-chat create selects the capability; its composer
 * acknowledges the editable prompt before completion. Only explicit Send
 * starts a turn. A signed-out visitor signs up or signs in first, through
 * the host's notice, and the detail page resumes Try it on return (CAN-4769);
 * no anonymous account is created.
 */
export function useStartTryItChat(): TryItChatLauncher {
  const gate = useGuestGate();
  const account: TryItAccountStatus = gate.isGuest
    ? 'guest'
    : gate.accountId !== undefined
      ? 'signed-in'
      : 'loading';
  const currentGateRef = useRef(gate);
  useLayoutEffect(() => {
    currentGateRef.current = gate;
  }, [gate]);
  // A guest signs in first, an existing anonymous session too: guests have no
  // cloud surface (CAN-6924), and a draft staged under a guest's key would
  // not survive the sign-in /chat sends them to.
  const signedOut = gate.isGuest;
  const handoff = useGuestComposerHandoff({
    availableModels: NO_MODEL_CATALOG,
    signedIn: !signedOut,
    source: 'try_it',
  });
  const { handleSend } = handoff;
  const [busy, setBusy] = useState(false);
  const [conflict, setConflict] = useState<string | null>(null);
  const inFlightRef = useRef(false);

  const start = useCallback(
    async (request: TryItChatRequest): Promise<void> => {
      // Signed out, the host's sign-in notice does the navigation.
      if (account === 'loading' || signedOut || inFlightRef.current) return;
      inFlightRef.current = true;
      setConflict(null);
      const owner = gate.accountKey;
      const scope = `account:${owner ?? ''}`;
      const capabilityKey = tryItLaunchStorageKey('', request.capability);
      const active = activeHandoffs.get(scope);
      if (active) {
        inFlightRef.current = false;
        if (active.capabilityKey !== capabilityKey)
          setConflict(TRY_IT_CONFLICT_MESSAGE);
        return;
      }
      const handoffToken = { capabilityKey };
      activeHandoffs.set(scope, handoffToken);
      setBusy(true);
      try {
        const guard = (): void => {
          if (currentGateRef.current.accountKey !== gate.accountKey)
            throw new Error(
              'Your account changed. Try again from the detail page.',
            );
        };
        const reselect = async (chatId: string): Promise<void> => {
          const response = await fetchBackendUrl('/cloud/workspaces', {
            cache: 'no-store',
          });
          guard();
          if (!response.ok)
            throw new Error('Could not check the saved chat. Try again.');
          const body: unknown = await response.json();
          guard();
          const chats: unknown[] =
            isRecord(body) && Array.isArray(body.workspaces)
              ? body.workspaces.flatMap((workspace: unknown) =>
                  isRecord(workspace) && Array.isArray(workspace.chats)
                    ? workspace.chats
                    : [],
                )
              : [];
          const chat = chats.find(
            (entry): entry is Record<string, unknown> =>
              isRecord(entry) && entry.externalId === chatId,
          );
          const current = parsePluginSelectionsInput(
            chat?.capabilitySelections,
          );
          if (!current.ok)
            throw new Error('Could not check the saved chat. Try again.');
          const pluginSelections = mergeTryItCapabilitySelections(
            current.selections,
            request.pluginSelections,
          );
          const accepted = await fetchBackendUrl(
            `/cloud/chats/${encodeURIComponent(chatId)}/capabilities`,
            {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ pluginSelections }),
            },
          );
          guard();
          if (!accepted.ok)
            throw new Error('Could not select the capability. Try again.');
          const result: unknown = await accepted.json();
          guard();
          const selections = parsePluginSelectionsInput(
            isRecord(result) ? result.capabilitySelections : undefined,
          );
          if (!selections.ok)
            throw new Error('Could not select the capability. Try again.');
          const selected = parsePluginSelectionsInput(
            mergeTryItCapabilitySelections(
              selections.selections,
              request.pluginSelections,
            ),
          );
          if (
            !selected.ok ||
            JSON.stringify(selected.selections) !==
              JSON.stringify(selections.selections)
          )
            throw new Error('Could not select the capability. Try again.');
        };
        let existing = readTryItLaunch(scope, request.capability);
        if (existing && existing.operation !== 'stage-draft') existing = null;
        const savedDraft = peekGuestDraft(CHAT_SHELL_SESSION_ID);
        if (
          existing &&
          savedDraft?.tryItLaunch?.requestId === existing.requestId &&
          hasRecoverableGuestDraft(CHAT_SHELL_SESSION_ID)
        ) {
          if (savedDraft.target.kind === 'chat')
            await reselect(existing.chatId);
          const latestDraft = peekGuestDraft(CHAT_SHELL_SESSION_ID);
          if (
            latestDraft?.tryItLaunch?.requestId !== existing.requestId ||
            JSON.stringify(latestDraft.target) !==
              JSON.stringify(savedDraft.target)
          )
            throw new Error(
              'The saved draft changed. Try again from the detail page.',
            );
          if (
            !writeGuestDraft(CHAT_SHELL_SESSION_ID, {
              ...latestDraft,
              ...(latestDraft.tryItLaunch.draftCleared
                ? serializeEditorValue(
                    appendDraftText(
                      buildEditorValueFromMessage(latestDraft.text, [
                        ...latestDraft.fileReferences,
                      ]),
                      request.prompt,
                    ),
                  )
                : {}),
              pluginSelections: mergeTryItCapabilitySelections(
                latestDraft.pluginSelections ?? {
                  collectionIds: [],
                  skillRefs: [],
                  pluginRefs: [],
                },
                request.pluginSelections,
              ),
              tryItLaunch: {
                ...latestDraft.tryItLaunch,
                editorAccepted: false,
                draftCleared: false,
              },
            })
          )
            throw new Error(STORAGE_UNAVAILABLE_MESSAGE);
          navigateToHref(
            savedDraft.target.kind === 'chat'
              ? `${CHAT_PAGE}/${encodeURIComponent(existing.chatId)}`
              : CHAT_PAGE,
          );
          return;
        }
        // A completed launch whose draft was sent or cleared still owns its
        // chat; the open composer keeps saving the emptied draft under that
        // launch, so restage there instead of minting another chat.
        if (existing?.status === 'completed') {
          const guardDraft = (): void => {
            const recoverable = hasRecoverableGuestDraft(CHAT_SHELL_SESSION_ID);
            if (recoverable !== false)
              throw new Error(
                recoverable === null
                  ? STORAGE_UNAVAILABLE_MESSAGE
                  : TRY_IT_CONFLICT_MESSAGE,
              );
          };
          guardDraft();
          const response = await fetchBackendUrl(
            `/cloud/chats/${encodeURIComponent(existing.chatId)}`,
            { cache: 'no-store' },
          );
          if (currentGateRef.current.accountKey !== gate.accountKey)
            throw new Error(
              'Your account changed. Try again from the detail page.',
            );
          if (response.ok) {
            await reselect(existing.chatId);
            guardDraft();
            if (
              !writeGuestDraft(CHAT_SHELL_SESSION_ID, {
                target: {
                  kind: 'chat',
                  chatId: cloudChatLocalId(existing.chatId),
                },
                text: request.prompt,
                fileReferences: [],
                pluginSelections: request.pluginSelections,
                destination: 'cloud',
                tryItLaunch: {
                  intent: 'stage-draft',
                  capabilityName: request.capability.name,
                  storageKey: tryItLaunchStorageKey(
                    existing.accountId,
                    request.capability,
                  ),
                  requestId: existing.requestId,
                  accountKey: owner,
                  chatId: existing.chatId,
                  ...(request.harnessSupport
                    ? { harnessSupport: request.harnessSupport }
                    : {}),
                },
              })
            )
              throw new Error(STORAGE_UNAVAILABLE_MESSAGE);
            navigateToHref(
              `${CHAT_PAGE}/${encodeURIComponent(existing.chatId)}`,
            );
            return;
          }
          if (![403, 404, 410].includes(response.status))
            throw new Error('Could not check the saved chat. Try again.');
          clearTryItLaunch(scope, request.capability);
          existing = null;
        }
        const hasDraft = hasRecoverableGuestDraft(CHAT_SHELL_SESSION_ID);
        if (hasDraft === null) {
          setConflict(STORAGE_UNAVAILABLE_MESSAGE);
          return;
        }
        if (
          existing &&
          peekPendingGuestSend(CHAT_SHELL_SESSION_ID)?.tryItRequestId ===
            existing.requestId
        ) {
          navigateToHref(CHAT_PAGE);
          return;
        }
        if (hasDraft) {
          setConflict(TRY_IT_CONFLICT_MESSAGE);
          return;
        }
        const launch: WebTryItLaunch = existing ?? {
          version: 1,
          operation: 'stage-draft',
          accountId: scope,
          requestId: crypto.randomUUID(),
          capability: request.capability,
          chatId: crypto.randomUUID(),
          prompt: request.prompt,
          destination: 'cloud',
          status: 'pending',
        };
        if (!writeTryItLaunch(launch)) {
          setConflict(STORAGE_UNAVAILABLE_MESSAGE);
          return;
        }
        const handedOff = await handleSend({
          intent: 'stage-draft',
          text: launch.prompt,
          fileReferences: [],
          prepareExtras: () => {
            if (!owner || currentGateRef.current.accountKey !== gate.accountKey)
              throw new Error('Try it account changed');
            return {
              pluginSelections: request.pluginSelections,
              destination: 'cloud',
              tryItLaunch: {
                intent: 'stage-draft',
                capabilityName: request.capability.name,
                storageKey: tryItLaunchStorageKey(
                  launch.accountId,
                  request.capability,
                ),
                requestId: launch.requestId,
                accountKey: owner,
                chatId: launch.chatId,
                ...(request.harnessSupport
                  ? { harnessSupport: request.harnessSupport }
                  : {}),
              },
            };
          },
        });
        if (!handedOff) clearTryItLaunch(scope, request.capability);
      } catch (error: unknown) {
        setConflict(
          error instanceof Error
            ? error.message
            : 'Could not open the saved chat. Try again.',
        );
      } finally {
        if (activeHandoffs.get(scope) === handoffToken)
          activeHandoffs.delete(scope);
        inFlightRef.current = false;
        setBusy(false);
      }
    },
    [account, handleSend, gate.accountKey, signedOut],
  );

  return {
    account,
    needsSignIn: signedOut,
    busy: busy || handoff.sending,
    error: conflict ?? handoff.error,
    start,
  };
}
