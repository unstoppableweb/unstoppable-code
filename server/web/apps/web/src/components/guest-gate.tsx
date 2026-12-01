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

/**
 * The sign-in sentence for a model that only needs an account, when the gated
 * model cannot be named. A named model uses the shared guest model gate copy
 * instead, and the purchase variant is the shared unlock copy, so the web and
 * the desktop name the same remedy.
 */
export const MODEL_SIGN_IN_COPY = {
  body: 'Choosing a model needs an account. Sign in and this chat comes with you.',
} as const;

/** The gated model and product name, when the caller can name them. */
export interface GuestModelGateSubject {
  readonly modelLabel: string;
  readonly appName: string;
}

/**
 * The prompt a guest sees on a locked model: sign in, and when the library is
 * also behind a purchase, say so before they leave. `callbackUrl` brings them
 * back to the model they reached for.
 *
 * CAN-4703 — with a named model, the sign-in-only prompt uses the shared
 * guest model gate copy. It offers no guest alternative: web guest chats are
 * pinned to the guest default model, so there is nothing a guest could switch
 * to from here, and the shared copy's no-fallback form says so honestly.
 */
export function modelUnlockSignInPrompt(
  access: 'needs_sign_in' | 'needs_sign_in_then_purchase',
  callbackUrl?: string,
  subject?: GuestModelGateSubject,
): GuestSignInPrompt {
  const withCallback = callbackUrl === undefined ? {} : { callbackUrl };
  if (subject !== undefined) {
    // CAN-4769: web chat is paid-only, so the web gate also names the
    // desktop app with the visitor's own subscription.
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

/** Testid namespace for the attachment gate's instance of the prompt. */
export const GUEST_SIGN_IN_DIALOG_TEST_ID = 'guest-sign-in-dialog';

export interface GuestGate {
  readonly accountKey?: string;
  /** Public account UUID shared with the authenticated desktop API. */
  readonly accountId?: string;
  /** Personal access only; composers still use their workspace owner's access. */
  readonly modelLibrary?: ModelLibraryAccess;
  /** The server's advanced-model purchase gate for this account. */
  readonly modelLibraryPurchaseGate?: boolean;
  readonly isGuest: boolean;
  persistDraftForSignIn(): void;
  /**
   * Opens the sign-in prompt and returns `true` when the caller must abort.
   * Returns `false` for signed-in users, so call sites read as a one-line
   * guard: `if (guestGate.interceptAttachment(draft)) return;`
   */
  interceptAttachment(draft?: GuestDraftSnapshot): boolean;
  interceptSignIn(
    prompt: GuestSignInPrompt,
    draft?: GuestDraftSnapshot,
    target?: GuestDraftTarget,
  ): boolean;
  /**
   * Registers a live composer snapshot for sibling attachment surfaces that
   * cannot read the editor directly. Returns an unregister callback.
   */
  registerAttachmentDraftSource(
    target: GuestDraftTarget,
    source: () => GuestDraftSnapshot,
  ): () => void;
}

/**
 * Stable no-op gate for trees rendered without a provider — unit tests and any
 * remote-control-only surface. Deliberately soft rather than throwing the way
 * `useBrand()` does: an absent provider means "not a guest", which is exactly
 * today's behavior, and a throw would turn an unrelated composer into a crash.
 */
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

/**
 * Carries guest-ness to the composer without drilling a boolean through five
 * generic shells, and owns the prompt itself so no consumer has to drill an
 * `onOpenDialog` callback either.
 *
 * Guest-ness deliberately does NOT ride on `CLOUD_CHAT_CAPABILITIES`: that is a
 * module constant shared with the API route handlers and is not
 * request-scoped, so it cannot express "this particular user is a guest".
 * Guest-ness is a session fact, not a capability fact.
 */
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
  // Held in a ref, not state: it is only ever read at the moment the guest
  // activates Sign in, and re-rendering the tree on every intercept would be
  // pure cost.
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
    // Nothing is persisted on dismiss, by design: the trade for never
    // resurrecting a draft the user already walked away from.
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

/** Soft read of the guest gate; safe outside a provider. */
export function useGuestGate(): GuestGate {
  return useContext(GuestGateContext) ?? NO_GATE;
}
