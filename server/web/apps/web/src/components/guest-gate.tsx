'use client';

import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import {
  MODEL_LIBRARY_UNLOCK_COPY,
  guestModelGateCopy,
  type GuestModelGateSubject as SharedGuestModelGateSubject,
} from '@canopy/ui-shared/components';
import type { ModelLibraryAccess } from '@canopy/protocol/models';
import { SignInCtaDialog } from '@/components/sign-in-cta-dialog';
import { CHAT_SHELL_SESSION_ID } from '@/components/chat/chat-session-key';
import {
  writeGuestDraft,
  type GuestDraftSnapshot,
  type GuestDraftTarget,
} from '@/lib/guest-draft-store';

export type {
  GuestDraftSnapshot,
  GuestDraftTarget,
} from '@/lib/guest-draft-store';

import { ATTACHMENT_SIGN_IN_COPY } from '@canopy/ui-app/guest-files';
export { ATTACHMENT_SIGN_IN_COPY } from '@canopy/ui-app/guest-files';

export const MODEL_SIGN_IN_COPY = {
  body: 'Choosing a model needs an account. Log in and this chat comes with you.',
} as const;

export interface GuestModelGateSubject {
  readonly modelLabel: string;
  readonly appName: string;
}

export function modelUnlockSignInPrompt(
  access: 'needs_sign_in' | 'needs_sign_in_then_purchase',
  callbackUrl?: string,
  subject?: GuestModelGateSubject,
): GuestSignInPrompt {
  const withCallback = callbackUrl === undefined ? {} : { callbackUrl };
  if (subject !== undefined) {
    const modelGate = { ...subject, access, subscriptionAlternative: true };
    const copy = guestModelGateCopy(modelGate);
    return {
      title: copy.title,
      body: copy.body,
      signInLabel: copy.signInAction,
      modelGate,
      ...withCallback,
    };
  }
  const copy = {
    title: MODEL_LIBRARY_UNLOCK_COPY.title,
    body:
      access === 'needs_sign_in'
        ? MODEL_SIGN_IN_COPY.body
        : MODEL_LIBRARY_UNLOCK_COPY.guestBody,
    signInLabel: MODEL_LIBRARY_UNLOCK_COPY.signInAction,
  };
  return {
    ...copy,
    modelGate: {
      copy: {
        title: copy.title,
        body: copy.body,
        signInAction: copy.signInLabel,
      },
    },
    ...withCallback,
  };
}

export const GUEST_SIGN_IN_DIALOG_TEST_ID = 'guest-sign-in-dialog';

export interface GuestGate {
  readonly accountKey?: string;
  readonly accountId?: string;
  readonly modelLibrary?: ModelLibraryAccess;
  readonly modelLibraryPurchaseGate?: boolean;
  readonly isGuest: boolean;
  persistDraftForSignIn(): void;
  interceptAttachment(draft?: GuestDraftSnapshot): boolean;
  interceptSignIn(
    prompt: GuestSignInPrompt,
    draft?: GuestDraftSnapshot,
    target?: GuestDraftTarget,
  ): boolean;
  registerAttachmentDraftSource(
    target: GuestDraftTarget,
    source: () => GuestDraftSnapshot,
  ): () => void;
}

const NO_GATE: GuestGate = {
  isGuest: false,
  persistDraftForSignIn: () => undefined,
  interceptAttachment: () => false,
  interceptSignIn: () => false,
  registerAttachmentDraftSource: () => () => undefined,
};

export interface GuestSignInPrompt {
  readonly title: string;
  readonly body: string;
  readonly callbackUrl?: string;
  readonly signInLabel?: string;
  readonly modelGate?: SharedGuestModelGateSubject;
}

const GuestGateContext = createContext<GuestGate | null>(null);

export interface GuestGateProviderProps {
  readonly accountKey?: string;
  readonly accountId?: string;
  readonly modelLibrary?: ModelLibraryAccess;
  readonly modelLibraryPurchaseGate?: boolean;
  readonly isGuest: boolean;
  readonly children: ReactNode;
}

export function GuestGateProvider({
  isGuest,
  accountKey,
  accountId,
  modelLibrary,
  modelLibraryPurchaseGate,
  children,
}: GuestGateProviderProps): JSX.Element {
  const inherited = useContext(GuestGateContext);
  if (
    inherited?.isGuest === isGuest &&
    (accountKey === undefined || inherited.accountKey === accountKey) &&
    (accountId === undefined || inherited.accountId === accountId) &&
    (modelLibrary === undefined || inherited.modelLibrary === modelLibrary) &&
    (modelLibraryPurchaseGate === undefined ||
      inherited.modelLibraryPurchaseGate === modelLibraryPurchaseGate)
  )
    return <>{children}</>;
  return (
    <GuestGateOwner
      key={accountKey}
      isGuest={isGuest}
      accountKey={accountKey}
      accountId={
        accountId ??
        (accountKey === undefined || inherited?.accountKey === accountKey
          ? inherited?.accountId
          : undefined)
      }
      modelLibrary={modelLibrary}
      modelLibraryPurchaseGate={modelLibraryPurchaseGate}
    >
      {children}
    </GuestGateOwner>
  );
}

function GuestGateOwner({
  isGuest,
  accountKey,
  accountId,
  modelLibrary,
  modelLibraryPurchaseGate,
  children,
}: GuestGateProviderProps): JSX.Element {
  const [prompt, setPrompt] = useState<GuestSignInPrompt | null>(null);
  const pendingDraftRef = useRef<GuestDraftSnapshot | null>(null);
  const attachmentDraftSourcesRef = useRef(
    new Set<{
      target: GuestDraftTarget;
      source: () => GuestDraftSnapshot;
    }>(),
  );

  const registerAttachmentDraftSource = useCallback(
    (
      target: GuestDraftTarget,
      source: () => GuestDraftSnapshot,
    ): (() => void) => {
      const registration = { target, source };
      attachmentDraftSourcesRef.current.add(registration);
      return (): void => {
        attachmentDraftSourcesRef.current.delete(registration);
      };
    },
    [],
  );

  const interceptSignIn = useCallback(
    (
      nextPrompt: GuestSignInPrompt,
      draft?: GuestDraftSnapshot,
      target?: GuestDraftTarget,
    ): boolean => {
      if (!isGuest) return false;
      const matchingSources = Array.from(
        attachmentDraftSourcesRef.current,
      ).filter(
        (registration) =>
          target === undefined ||
          (registration.target.kind === target.kind &&
            (target.kind === 'new-task' ||
              (registration.target.kind === 'chat' &&
                registration.target.chatId === target.chatId))),
      );
      const activeDraftSource = matchingSources.at(-1)?.source;
      pendingDraftRef.current = draft ?? activeDraftSource?.() ?? null;
      setPrompt(nextPrompt);
      return true;
    },
    [isGuest],
  );

  const interceptAttachment = useCallback(
    (draft?: GuestDraftSnapshot): boolean =>
      interceptSignIn(ATTACHMENT_SIGN_IN_COPY, draft),
    [interceptSignIn],
  );

  const persistDraftForSignIn = useCallback((): void => {
    if (!isGuest) return;
    const draft = Array.from(attachmentDraftSourcesRef.current)
      .at(-1)
      ?.source();
    if (draft) writeGuestDraft(CHAT_SHELL_SESSION_ID, draft);
  }, [isGuest]);

  const value = useMemo<GuestGate>(
    () => ({
      isGuest,
      accountKey,
      accountId,
      modelLibrary,
      modelLibraryPurchaseGate,
      persistDraftForSignIn,
      interceptAttachment,
      interceptSignIn,
      registerAttachmentDraftSource,
    }),
    [
      isGuest,
      accountKey,
      accountId,
      modelLibrary,
      modelLibraryPurchaseGate,
      persistDraftForSignIn,
      interceptAttachment,
      interceptSignIn,
      registerAttachmentDraftSource,
    ],
  );

  const handleDismiss = useCallback((): void => {
    pendingDraftRef.current = null;
    setPrompt(null);
  }, []);

  const handleSignIn = useCallback((): void => {
    const draft = pendingDraftRef.current;
    if (draft) writeGuestDraft(CHAT_SHELL_SESSION_ID, draft);
  }, []);
  const dialogPrompt: GuestSignInPrompt = prompt ?? ATTACHMENT_SIGN_IN_COPY;

  return (
    <GuestGateContext.Provider value={value}>
      {children}
      <SignInCtaDialog
        open={isGuest && prompt !== null}
        title={dialogPrompt.title}
        body={dialogPrompt.body}
        callbackUrl={dialogPrompt.callbackUrl}
        signInLabel={dialogPrompt.signInLabel}
        modelGate={dialogPrompt.modelGate}
        onDismiss={handleDismiss}
        onSignIn={handleSignIn}
        dataTestId={GUEST_SIGN_IN_DIALOG_TEST_ID}
      />
    </GuestGateContext.Provider>
  );
}

export function useGuestGate(): GuestGate {
  return useContext(GuestGateContext) ?? NO_GATE;
}
