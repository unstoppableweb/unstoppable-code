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
  "Browser storage is blocked, so your message can't be saved while you log in. Allow site data for this page, or log in first.";

export type GuestComposerSendExtras = Pick<
  GuestDraftSnapshot,
  'pluginSelections' | 'destination' | 'tryItLaunch'
>;

export interface GuestComposerHandoffOptions {
  readonly availableModels: CloudModelCatalogResponse;
  readonly newTaskHeadingIndex?: number;
  readonly suggestedPromptIds?: readonly string[];
  readonly signedIn: boolean;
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
  readonly modelLibraryAccess: ModelLibraryAccess | undefined;
  readonly sending: boolean;
  readonly error: string | null;
  readonly handleSend: (input?: {
    intent?: 'stage-draft';
    text: string;
    fileReferences: SerializedFileReference[];
    extras?: GuestComposerSendExtras;
    prepareExtras?: () => GuestComposerSendExtras;
  }) => Promise<boolean>;
  readonly handleSignIn: () => void;
}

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
        autoSend: input?.intent !== 'stage-draft',
        awaitFunding: true,
      });
      if (!draftPersisted) {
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
