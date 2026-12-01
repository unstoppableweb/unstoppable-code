'use client';

import { useCallback, useMemo, useState } from 'react';
import { navigateToHref } from '@/lib/browser-navigation';
import { CHAT_PAGE } from '@/lib/account-api-contracts';
import { creditsLoginHref } from '@/lib/login-notice';
import {
  writeGuestDraft,
  type GuestDraftSnapshot,
} from '@/lib/guest-draft-store';
import {
  recordPaidSendAction,
  type PaidSendSource,
} from '@/lib/paid-send-telemetry';
import type { SerializedFileReference } from '@canopy/ui-rich/types';
import { CHAT_SHELL_SESSION_ID } from '@/components/chat/chat-session-key';
import {
  HEADING_HANDOFF_PARAM,
  SEND_HANDOFF_PARAM,
  SUGGESTED_PROMPTS_HANDOFF_PARAM,
} from '@/components/chat/heading-handoff-param';
import { modelLibraryAccessOf } from '@/lib/cloud/model-catalog-projection';
import {
  toModelCatalog,
  type ModelCatalog,
  type ModelLibraryAccess,
} from '@canopy/protocol/models';
import type { CloudModelCatalogResponse } from '@/lib/cloud/model-catalog';

export const STORAGE_UNAVAILABLE_MESSAGE =
  "Browser storage is blocked, so your message can't be saved while you sign in. Allow site data for this page, or sign in first.";

/** What a send carries beyond the composer, such as a Try it launch (CAN-4359). */
export type GuestComposerSendExtras = Pick<
  GuestDraftSnapshot,
  'pluginSelections' | 'destination' | 'tryItLaunch'
>;

export interface GuestComposerHandoffOptions {
  readonly availableModels: CloudModelCatalogResponse;
  /**
   * Index of the heading the host is currently showing, when that heading came
   * from `NEW_TASK_HEADINGS`. Omitted by hosts whose heading is their own copy
   * (the /work marketing hero), which have nothing to preserve across the hop.
   */
  readonly newTaskHeadingIndex?: number;
  /**
   * Ids of the suggested-prompt rows the host was handed, for the same reason
   * as `newTaskHeadingIndex`: the far side re-picks them otherwise, and on a
   * phone a different set can move the composer. Omitted (or empty) by hosts
   * that show no rows.
   */
  readonly suggestedPromptIds?: readonly string[];
  /**
   * Whether the viewer already has a session. A signed-out send saves the
   * prompt and goes to sign up first, with `/chat` as the callback; a
   * signed-in send goes straight to `/chat` (CAN-4769). Neither creates an
   * anonymous account.
   */
  readonly signedIn: boolean;
  /** Which surface hosts the composer, for the paid-send funnel. */
  readonly source: PaidSendSource;
}

export interface GuestComposerHandoff {
  readonly composerText: string;
  readonly setComposerText: (value: string) => void;
  readonly composerFileReferences: SerializedFileReference[];
  readonly setComposerFileReferences: (
    value: SerializedFileReference[],
  ) => void;
  readonly selectedModel: string | undefined;
  readonly setSelectedModel: (value: string | undefined) => void;
  readonly catalog: ModelCatalog;
  /** The catalog's model-library access, validated off the server response. */
  readonly modelLibraryAccess: ModelLibraryAccess | undefined;
  readonly sending: boolean;
  readonly error: string | null;
  /** Resolves `true` once the draft is stashed and the next page is opening. */
  readonly handleSend: (input?: {
    intent?: 'stage-draft';
    text: string;
    fileReferences: SerializedFileReference[];
    extras?: GuestComposerSendExtras;
    prepareExtras?: () => GuestComposerSendExtras;
  }) => Promise<boolean>;
  readonly handleSignIn: () => void;
}

/**
 * The stash -> navigate machine behind the pre-session composer, lifted out of
 * `GuestChatEntry` so any surface can host it (REG-2784).
 *
 * Web chat is paid-only (CAN-4769): a send never mints an anonymous guest. The
 * draft is saved with `awaitFunding`, which keeps it for a day, and a
 * signed-out viewer signs up (or signs in) first. The New Task view on `/chat` takes the
 * draft, checks the balance, opens checkout when it is empty, and sends once
 * the account is funded.
 */
export function useGuestComposerHandoff({
  availableModels,
  newTaskHeadingIndex,
  suggestedPromptIds,
  signedIn,
  source,
}: GuestComposerHandoffOptions): GuestComposerHandoff {
  const [composerText, setComposerText] = useState('');
  const [composerFileReferences, setComposerFileReferences] = useState<
    SerializedFileReference[]
  >([]);
  const [selectedModel, setSelectedModel] = useState<string | undefined>(
    availableModels.defaultModelId ?? undefined,
  );
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);

  const catalog = useMemo(
    () =>
      toModelCatalog(availableModels.models, availableModels.defaultModelId),
    [availableModels],
  );

  /** Everything the composer currently holds, in the shape the store takes. */
  const draftSnapshot = useCallback(
    (text: string, fileReferences: readonly SerializedFileReference[]) => ({
      target: { kind: 'new-task' } as const,
      text,
      fileReferences,
      ...(selectedModel !== undefined ? { modelId: selectedModel } : {}),
    }),
    [selectedModel],
  );

  const handleSend = useCallback(
    async (input?: {
      intent?: 'stage-draft';
      text: string;
      fileReferences: SerializedFileReference[];
      extras?: GuestComposerSendExtras;
      prepareExtras?: () => GuestComposerSendExtras;
    }): Promise<boolean> => {
      const text = (input?.text ?? composerText).trim();
      if (!text) return false;
      const fileReferences = input?.fileReferences ?? composerFileReferences;

      setError(null);
      setSending(true);

      let extras = input?.extras;
      try {
        extras = input?.prepareExtras?.() ?? extras;
      } catch {
        setSending(false);
        setError('Your account changed. Try again from the detail page.');
        return false;
      }
      const draftPersisted = writeGuestDraft(CHAT_SHELL_SESSION_ID, {
        ...draftSnapshot(text, fileReferences),
        ...extras,
        // The viewer already pressed send. The far side must SEND this, not
        // re-present it in an empty composer for them to press send again.
        autoSend: input?.intent !== 'stage-draft',
        // Sign-in, sign-up approval and checkout can all sit between here and
        // the send. The take leaves a funding-wait send in place until it is
        // claimed; like every draft, it keeps for a day.
        awaitFunding: true,
      });
      if (!draftPersisted) {
        // Signed out, the stash is the only copy that survives sign-in, so
        // leave the text where it is rather than navigating away from it.
        setSending(false);
        setError(STORAGE_UNAVAILABLE_MESSAGE);
        recordPaidSendAction({
          name: 'paid_send:prompt_save_failed',
          payload: { reason: 'storage' },
        });
        return false;
      }
      recordPaidSendAction({
        name: 'paid_send:prompt_save',
        payload: { source, is_signed_in: signedIn },
      });
      // `hs=1` is the send marker, carried by EVERY host: it is what keeps the
      // arriving composer visibly in progress instead of painting one idle
      // frame before its own mount effect raises the status.
      //
      // The heading index rides along only when the host was showing one of the
      // rolled `NEW_TASK_HEADINGS` — the server re-rolls on every render, so
      // without it the largest text on the screen would change at the exact
      // moment this surface is supposed to be continuous. A host with its own
      // marketing heading has nothing to preserve and omits it. The suggested
      // rows ride along on the same terms: re-picked, a set that wraps
      // differently would move the phone composer at the same moment.
      const params = new URLSearchParams({ [SEND_HANDOFF_PARAM]: '1' });
      if (newTaskHeadingIndex !== undefined) {
        params.set(HEADING_HANDOFF_PARAM, String(newTaskHeadingIndex));
      }
      if (suggestedPromptIds !== undefined && suggestedPromptIds.length > 0) {
        params.set(
          SUGGESTED_PROMPTS_HANDOFF_PARAM,
          suggestedPromptIds.join(','),
        );
      }
      const handoffHref = `${CHAT_PAGE}?${params.toString()}`;
      if (signedIn) {
        navigateToHref(handoffHref);
      } else {
        // Web chat runs on AI Credits, and a signed-out sender most likely has
        // no account yet, so the page opens on sign up with the credits line.
        // Same-origin by construction; the builder drops the callback if the
        // handoff URL ever changes shape.
        recordPaidSendAction({
          name: 'paid_send:auth_handoff',
          payload: { mode: 'signup' },
        });
        navigateToHref(creditsLoginHref(handoffHref, 'signup'));
      }
      return true;
    },
    [
      composerFileReferences,
      composerText,
      draftSnapshot,
      newTaskHeadingIndex,
      signedIn,
      source,
      suggestedPromptIds,
    ],
  );

  const handleSignIn = useCallback((): void => {
    const text = composerText.trim();
    if (text.length === 0) return;
    // `autoSend: false`: the guest reached for Sign in, not for Send, so the
    // message comes back into the composer on the far side rather than firing
    // itself.
    writeGuestDraft(CHAT_SHELL_SESSION_ID, {
      ...draftSnapshot(text, composerFileReferences),
      autoSend: false,
    });
  }, [composerFileReferences, composerText, draftSnapshot]);

  return {
    composerText,
    setComposerText,
    composerFileReferences,
    setComposerFileReferences,
    selectedModel,
    setSelectedModel,
    catalog,
    modelLibraryAccess: modelLibraryAccessOf(availableModels.modelLibrary),
    sending,
    error,
    handleSend,
    handleSignIn,
  };
}
