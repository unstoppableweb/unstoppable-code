'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useCreditsPurchase } from '@canopy/ui-app/credits';
import { formatUsdExact } from '@canopy/ui-shared/lib';
import { sendFundingShortfallMessage } from '@canopy/ui-shared/components';
import { useSidebarAiCreditsBalance } from '@/components/chat/use-sidebar-ai-credits-balance';
import {
  publishSendFundingHold,
  type SendFundingHoldStatus,
  type SendFundingHoldView,
  type SendFundingSlot,
} from '@/components/chat/send-funding-hold-store';
import {
  computeSendFundingShortfall,
  decideSendFunding,
  isKnownFunded,
  isMemoizedFunded,
  readSendFunding,
  rememberSendFunding,
  sendFundingMemoKey,
  SEND_FUNDING_GATE_TIMEOUT_MS,
  type SendFundingDecision,
  type SendFundingModelFunding,
  type SendFundingShortfall,
  type SendFundingWallet,
} from '@/lib/cloud-client/send-funding';
import { noteSendFundingGateVerdict } from '@/lib/cloud/send-funding-verdicts';
import {
  recordPaidSendAction,
  type PaidSendSurface,
  type PaidSendTrigger,
} from '@/lib/paid-send-telemetry';

/** Shown in the composer's footer band while a send is held. */
export const FUNDING_PENDING_MESSAGE = 'Sends after you buy credits.';

/** The footer band while a held send waits on a provider choice (CAN-7502). */
export const PROVIDER_PENDING_MESSAGE = 'Sends once you choose a provider.';

/** Bounded re-reads after a paid checkout whose credits have not landed. */
const DELAYED_GRANT_REREAD_MS = [1500, 4000] as const;

/** One send the gate is asked about. */
export interface SendFundingGateSend {
  /** The cloud workspace it targets; `undefined` for one not created yet. */
  readonly workspaceLocalId: string | undefined;
  /** The viewer's own wallet pays for it. */
  readonly personal: boolean;
  readonly modelId: string | null;
  /** How the send's model is paid for, from the composer's catalog row. */
  readonly modelFunding?: SendFundingModelFunding;
  /** Overrides the gate's surface, such as a Try it on the New Task view. */
  readonly surface?: PaidSendSurface;
  /**
   * The draft, the target and the composer are unchanged since this send. A
   * held send is dispatched only while this holds, and ends when it doesn't.
   */
  readonly isStillCurrent: () => boolean;
  /** Send it. Called at most once, and only after a funded read. */
  readonly dispatch: (trigger: PaidSendTrigger) => void;
}

/**
 * - `send`: send now (funded, or the read failed and the 402 is the fallback).
 * - `held`: the gate holds the send until it is funded.
 * - `busy`: another gate read is in flight; this Send does nothing.
 * - `stale`: the draft, target or account changed during the read.
 */
export type SendFundingGateVerdict = 'send' | 'held' | 'busy' | 'stale';

export interface SendFundingGateOptions {
  readonly surface: Exclude<PaidSendSurface, 'handoff'>;
  readonly slot: SendFundingSlot;
  /**
   * A signed-in, real account. Legacy anonymous sessions keep the 402 notice,
   * and a host without a cloud wallet never gates.
   */
  readonly enabled: boolean;
  /** The checkout's account binding (`useGuestGate().accountKey`). */
  readonly accountKey: string | undefined;
  /** The composer wallet's `${accountKey}|${authGeneration}` key. */
  readonly walletIdentity: string | null;
  /** The host's `providerApiKeys` capability (CAN-7502). */
  readonly providerApiKeys?: boolean;
}

export interface SendFundingGate {
  readonly gate: (send: SendFundingGateSend) => Promise<SendFundingGateVerdict>;
  /** The live hold, for hosts that render it themselves. */
  readonly hold: SendFundingHoldView | null;
  /** The footer band's row while a send is held, or `null`. */
  readonly footerMessage: string | null;
  /** A gate read is in flight. */
  readonly checking: boolean;
  /** End any hold without sending; the draft stays. */
  readonly release: () => void;
  /**
   * Hold a send another funding check already bailed out of (the handoff
   * draft's failed read, closed checkout, paid checkout whose credits have
   * not landed, an owner the viewer can't buy for, or a send a provider
   * could fund), so its notice explains it and stays re-armable. Nothing is
   * read first.
   */
  readonly adopt: (
    send: SendFundingGateSend,
    state: {
      readonly status: AdoptedHoldStatus;
      readonly organizationId?: string;
    },
  ) => void;
}

/** The bail-outs {@link SendFundingGate.adopt} can hold. */
export type AdoptedHoldStatus =
  | 'failed'
  | 'closed'
  | 'waiting'
  | 'unavailable'
  | 'choose-provider';

interface Hold {
  readonly id: number;
  readonly send: SendFundingGateSend;
  readonly surface: PaidSendSurface;
  readonly identity: string | null;
  status: SendFundingHoldStatus;
  readonly organizationId: string | undefined;
  readonly canPurchase: boolean;
  shortfall: SendFundingShortfall | null;
  readonly ownKeyResetsAt: string | undefined;
  /** A checkout in this hold reported a settled payment. */
  paid: boolean;
  /** The settled raw balance when the checkout opened, to see a grant land. */
  rawAtCheckout: number | null;
  fired: boolean;
  rereading: boolean;
  timers: ReturnType<typeof setTimeout>[];
  readonly reads: Set<AbortController>;
}

function balanceTag(
  decision: SendFundingDecision,
  wallet: SendFundingWallet | null,
): 'empty' | 'overdrawn' | 'unknown' {
  if (decision.kind !== 'needs_purchase' || decision.organizationId)
    return 'unknown';
  const balance = wallet?.balanceCredits ?? null;
  if (balance === null) return 'unknown';
  return balance < 0 ? 'overdrawn' : 'empty';
}

/**
 * CAN-7493: the pre-send funding gate for a signed-in web send to a cloud
 * target. A send the server would refuse for credits is held with the draft
 * in the composer: the inline checkout opens, and the send goes out once a
 * read says it is funded. Every decision comes from `send-funding.ts`; the
 * server's 402 stays the enforcement and the fallback.
 *
 * A hold is an intent on the composer's current draft, not a copy of it: an
 * edit, a new target, another account, a dismissal or unmount ends it, and
 * `dispatch` runs at most once.
 */
export function useSendFundingGate({
  surface,
  slot,
  enabled,
  accountKey,
  walletIdentity,
  providerApiKeys = false,
}: SendFundingGateOptions): SendFundingGate {
  const [hold, setHold] = useState<Hold | null>(null);
  // Bumped on every in-place change to the hold, so the view re-renders.
  const [holdRevision, setHoldRevision] = useState(0);
  const [checking, setChecking] = useState(false);
  const holdRef = useRef<Hold | null>(null);
  const nextIdRef = useRef(0);
  const readingRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(false);
  const identityRef = useRef(walletIdentity);
  const surfaceRef = useRef(surface);
  const enabledRef = useRef(enabled);
  const providerApiKeysRef = useRef(providerApiKeys);

  const wallet = useSidebarAiCreditsBalance(
    enabled && walletIdentity !== null ? { kind: 'personal' } : null,
    walletIdentity ?? '',
    {
      eager: enabled,
      // A paid checkout waits on the personal `credit.pool` signal.
      realtime: hold?.status === 'waiting' && hold.organizationId === undefined,
    },
  );
  const walletSnapshot: SendFundingWallet | null =
    wallet.rawCredits === null
      ? null
      : {
          balanceCredits: wallet.rawCredits,
          creditPriceUsd: wallet.creditPriceUsd,
        };
  const walletRef = useRef(walletSnapshot);
  useEffect(() => {
    walletRef.current = walletSnapshot;
    identityRef.current = walletIdentity;
    surfaceRef.current = surface;
    enabledRef.current = enabled;
    providerApiKeysRef.current = providerApiKeys;
  });

  const rerender = useCallback((): void => {
    setHoldRevision((current) => current + 1);
  }, []);

  const endHold = useCallback((): void => {
    const current = holdRef.current;
    if (current === null) return;
    holdRef.current = null;
    current.timers.forEach(clearTimeout);
    current.timers = [];
    current.reads.forEach((controller) => controller.abort());
    current.reads.clear();
    if (mountedRef.current) setHold(null);
  }, []);

  const setStatus = useCallback(
    (current: Hold, status: SendFundingHoldStatus): void => {
      if (holdRef.current !== current || current.status === status) return;
      current.status = status;
      rerender();
    },
    [rerender],
  );

  /** Send the held message once, if it is still the user's current draft. */
  const fire = useCallback(
    (current: Hold, trigger: PaidSendTrigger): void => {
      if (current.fired || holdRef.current !== current) return;
      current.fired = true;
      const live =
        mountedRef.current &&
        identityRef.current === current.identity &&
        current.send.isStillCurrent();
      endHold();
      if (!live) return;
      noteSendFundingGateVerdict(current.send.workspaceLocalId, {
        surface: current.surface,
        gate: 'funded',
      });
      recordPaidSendAction({
        name: 'paid_send:prompt_send',
        payload: { surface: current.surface, trigger },
      });
      current.send.dispatch(trigger);
    },
    [endHold],
  );

  /** One read for a held send; `ended` when the hold ended meanwhile. */
  const readForHold = useCallback(
    async (
      current: Hold,
    ): Promise<{ readonly funded: boolean } | null | 'ended'> => {
      const controller = new AbortController();
      current.reads.add(controller);
      try {
        const read = await readSendFunding(current.send.workspaceLocalId, {
          signal: controller.signal,
        });
        if (holdRef.current !== current || controller.signal.aborted)
          return 'ended';
        return read;
      } finally {
        current.reads.delete(controller);
      }
    },
    [],
  );

  /**
   * Re-read a held send. `explicit` is the user's own Check again, whose
   * failure shows the "couldn't check" notice; a background trigger's failure
   * keeps the current state.
   */
  const reread = useCallback(
    async (current: Hold, explicit: boolean): Promise<void> => {
      if (holdRef.current !== current || current.status === 'checkout') return;
      if (current.rereading) return;
      current.rereading = true;
      let read: Awaited<ReturnType<typeof readForHold>>;
      try {
        read = await readForHold(current);
      } finally {
        current.rereading = false;
      }
      if (read === 'ended') return;
      if (read?.funded === true) {
        fire(current, current.paid ? 'delayed_grant' : 'checkout');
        return;
      }
      if (read === null) {
        if (explicit) {
          setStatus(current, 'failed');
          recordPaidSendAction({
            name: 'paid_send:prompt_cancel',
            payload: { reason: 'fetch_failed', surface: current.surface },
          });
        }
        return;
      }
      if (current.status === 'waiting') {
        // Paid, but still overdrawn: once a settled balance shows the grant
        // landed at or below zero, "still processing" is the wrong message.
        const raw = walletRef.current?.balanceCredits ?? null;
        if (
          current.organizationId === undefined &&
          raw !== null &&
          raw <= 0 &&
          current.rawAtCheckout !== null &&
          raw > current.rawAtCheckout
        ) {
          current.shortfall = computeSendFundingShortfall(walletRef.current);
          current.paid = false;
          setStatus(current, 'closed');
        }
        return;
      }
      if (current.status === 'failed')
        setStatus(current, current.canPurchase ? 'closed' : 'unavailable');
    },
    [fire, readForHold, setStatus],
  );

  /** After a checkout closes or completes: one re-read for both reports. */
  const afterCheckout = useCallback(
    async (current: Hold): Promise<void> => {
      if (holdRef.current !== current || current.status !== 'checkout') return;
      if (current.rereading) return;
      current.rereading = true;
      let read: Awaited<ReturnType<typeof readForHold>>;
      try {
        read = await readForHold(current);
      } finally {
        current.rereading = false;
      }
      if (read === 'ended') return;
      if (read?.funded === true) {
        fire(current, 'checkout');
        return;
      }
      if (read === null) {
        setStatus(current, 'failed');
        recordPaidSendAction({
          name: 'paid_send:prompt_cancel',
          payload: { reason: 'fetch_failed', surface: current.surface },
        });
        return;
      }
      if (current.paid) {
        setStatus(current, 'waiting');
        recordPaidSendAction({
          name: 'paid_send:credits_wait',
          payload: { surface: current.surface },
        });
        current.timers = DELAYED_GRANT_REREAD_MS.map((delay) =>
          setTimeout(() => void reread(current, false), delay),
        );
        return;
      }
      setStatus(current, 'closed');
      recordPaidSendAction({
        name: 'paid_send:prompt_cancel',
        payload: { reason: 'checkout_closed', surface: current.surface },
      });
    },
    [fire, readForHold, reread, setStatus],
  );

  const gate = useCallback(
    async (send: SendFundingGateSend): Promise<SendFundingGateVerdict> => {
      if (!enabledRef.current) return 'send';
      // One gate at a time: a second Send during the read starts nothing.
      if (readingRef.current !== null) return 'busy';
      // A manual Send on a held draft ends the hold and starts over.
      endHold();
      const currentSurface = send.surface ?? surfaceRef.current;
      const identity = identityRef.current;
      // The identity already carries the auth generation. The workspace
      // stands in for its owner: the client has no workspace-to-organization
      // map before the read, so each organization workspace pays one read.
      // Only a 402 clears the memo (every key): web has no organization
      // `credit.pool` stream (the balance store listens for the personal pool
      // only), and a stale funded answer falls back to that same 402.
      const memoKey = sendFundingMemoKey({
        accountKey: identity ?? '',
        authGeneration: '',
        ownerId: send.workspaceLocalId ?? 'personal',
      });
      if (
        isKnownFunded(walletRef.current, { personal: send.personal }) ||
        (!send.personal && isMemoizedFunded(memoKey))
      ) {
        noteSendFundingGateVerdict(send.workspaceLocalId, {
          surface: currentSurface,
          gate: 'funded',
        });
        return 'send';
      }
      const controller = new AbortController();
      readingRef.current = controller;
      setChecking(true);
      let read: Awaited<ReturnType<typeof readSendFunding>>;
      try {
        read = await readSendFunding(send.workspaceLocalId, {
          timeoutMs: SEND_FUNDING_GATE_TIMEOUT_MS,
          signal: controller.signal,
        });
      } finally {
        if (readingRef.current === controller) readingRef.current = null;
        if (mountedRef.current) setChecking(false);
      }
      if (
        !mountedRef.current ||
        controller.signal.aborted ||
        identityRef.current !== identity ||
        !send.isStillCurrent()
      )
        return 'stale';
      rememberSendFunding(memoKey, read);
      const decision = decideSendFunding({
        read,
        wallet: walletRef.current,
        send: { modelId: send.modelId, modelFunding: send.modelFunding },
        providerApiKeys: providerApiKeysRef.current,
      });
      if (decision.kind === 'funded' || decision.kind === 'unknown') {
        noteSendFundingGateVerdict(send.workspaceLocalId, {
          surface: currentSurface,
          gate: decision.kind,
        });
        if (
          decision.kind === 'funded' &&
          read?.funded === false &&
          (send.modelFunding === 'provider-key' ||
            send.modelFunding === 'org-gateway')
        )
          recordPaidSendAction({
            name: 'paid_send:own_key_send',
            payload: { surface: currentSurface },
          });
        return 'send';
      }
      nextIdRef.current += 1;
      const status: SendFundingHoldStatus =
        decision.kind === 'needs_purchase'
          ? 'checkout'
          : decision.kind === 'needs_provider'
            ? 'choose-provider'
            : decision.kind === 'own_key_limit_reached'
              ? 'own-key-limit'
              : 'unavailable';
      const next: Hold = {
        id: nextIdRef.current,
        send,
        surface: currentSurface,
        identity,
        status,
        organizationId:
          decision.kind === 'needs_purchase' ||
          decision.kind === 'purchase_unavailable'
            ? decision.organizationId
            : undefined,
        canPurchase:
          decision.kind === 'needs_purchase' ||
          ((decision.kind === 'needs_provider' ||
            decision.kind === 'own_key_limit_reached') &&
            read?.canPurchase === true),
        shortfall:
          decision.kind === 'needs_purchase' ? decision.shortfall : null,
        ownKeyResetsAt:
          decision.kind === 'own_key_limit_reached'
            ? decision.resetsAt
            : undefined,
        paid: false,
        rawAtCheckout: walletRef.current?.balanceCredits ?? null,
        fired: false,
        rereading: false,
        timers: [],
        reads: new Set(),
      };
      holdRef.current = next;
      setHold(next);
      recordPaidSendAction({
        name: 'paid_send:gate_open',
        payload: {
          surface: currentSurface,
          balance: balanceTag(decision, walletRef.current),
        },
      });
      if (decision.kind === 'purchase_unavailable')
        recordPaidSendAction({
          name: 'paid_send:purchase_unavailable',
          payload: { surface: currentSurface },
        });
      if (decision.kind === 'own_key_limit_reached')
        recordPaidSendAction({
          name: 'paid_send:own_key_limit',
          payload: { surface: currentSurface },
        });
      return 'held';
    },
    [endHold],
  );

  const adopt = useCallback(
    (
      send: SendFundingGateSend,
      state: {
        readonly status: AdoptedHoldStatus;
        readonly organizationId?: string;
      },
    ): void => {
      if (!enabledRef.current) return;
      endHold();
      nextIdRef.current += 1;
      const surface = send.surface ?? surfaceRef.current;
      const canPurchase = state.status !== 'unavailable';
      const next: Hold = {
        id: nextIdRef.current,
        send,
        surface,
        identity: identityRef.current,
        status: state.status,
        organizationId: state.organizationId,
        canPurchase,
        shortfall:
          canPurchase && state.organizationId === undefined
            ? computeSendFundingShortfall(walletRef.current)
            : null,
        ownKeyResetsAt: undefined,
        paid: state.status === 'waiting',
        rawAtCheckout: walletRef.current?.balanceCredits ?? null,
        fired: false,
        rereading: false,
        timers: [],
        reads: new Set(),
      };
      holdRef.current = next;
      setHold(next);
      if (state.status === 'unavailable')
        recordPaidSendAction({
          name: 'paid_send:purchase_unavailable',
          payload: { surface },
        });
      // A handed-over send waiting on a provider choice is a gate opening,
      // as the gate's own needs_provider hold records it (CAN-7502).
      if (state.status === 'choose-provider')
        recordPaidSendAction({
          name: 'paid_send:gate_open',
          payload: { surface, balance: 'unknown' },
        });
      if (state.status === 'waiting') {
        // Paid, credits not landed: the same bounded re-reads a checkout in
        // this hook arms, plus the wallet and focus triggers below.
        recordPaidSendAction({
          name: 'paid_send:credits_wait',
          payload: { surface },
        });
        next.timers = DELAYED_GRANT_REREAD_MS.map((delay) =>
          setTimeout(() => void reread(next, false), delay),
        );
      }
    },
    [endHold, reread],
  );

  // Mount bookkeeping. Unmount ends every hold and read: nothing sends after.
  useEffect(() => {
    mountedRef.current = true;
    return (): void => {
      mountedRef.current = false;
      readingRef.current?.abort();
      readingRef.current = null;
      const current = holdRef.current;
      holdRef.current = null;
      current?.timers.forEach(clearTimeout);
      current?.reads.forEach((controller) => controller.abort());
    };
  }, []);

  // Another account, a sign-out or a disabled gate ends the hold and drops
  // an in-flight read's answer.
  useEffect(() => {
    if (holdRef.current !== null && holdRef.current.identity !== walletIdentity)
      endHold();
    if (!enabled) {
      readingRef.current?.abort();
      endHold();
    }
  }, [enabled, endHold, walletIdentity]);

  // An edited draft or a new target ends the hold: Send is the user's again.
  // Checked after every render, since the caller's draft state drives renders.
  useEffect(() => {
    const current = holdRef.current;
    if (current !== null && !current.send.isStillCurrent()) endHold();
  });

  // The checkout, for the owner the read named, while the hold is `checkout`.
  const { start } = useCreditsPurchase(
    hold?.organizationId === undefined
      ? { kind: 'personal' }
      : { kind: 'organization', organizationId: hold.organizationId },
  );
  // Read through a ref: a new `start` identity must not close and reopen an
  // open checkout.
  const startRef = useRef(start);
  useEffect(() => {
    startRef.current = start;
  });
  const checkoutHoldId = hold?.status === 'checkout' ? hold.id : null;
  useEffect(() => {
    const current = holdRef.current;
    if (checkoutHoldId === null || current?.id !== checkoutHoldId)
      return undefined;
    current.rawAtCheckout = walletRef.current?.balanceCredits ?? null;
    const prefill = current.shortfall?.prefillUsd;
    const priceUsd = walletRef.current?.creditPriceUsd ?? null;
    const begun = startRef.current(
      {
        kind: 'top-up',
        reason: 'credits',
        source: 'banner',
        ...(prefill === undefined ? {} : { amountUsd: prefill }),
      },
      {
        accountKey,
        ...(priceUsd !== null && current.organizationId === undefined
          ? { creditPriceUsd: priceUsd }
          : {}),
        // A settled payment whose credits are delayed reports no completion;
        // `onPaid` is what tells the hold to wait instead of asking again.
        onPaid: (): void => {
          current.paid = true;
        },
        onComplete: (): void => void afterCheckout(current),
        onClose: (): void => void afterCheckout(current),
      },
    );
    if (begun.mode !== 'inline') {
      // Nothing opened here: the notice's own purchase action takes over.
      setStatus(current, 'closed');
      return undefined;
    }
    return (): void => begun.checkout.close();
  }, [accountKey, afterCheckout, checkoutHoldId, setStatus]);

  // A funded read from any source sends a held message: the wallet's own
  // signal (a purchase in another tab), or a focus or visibility return.
  const rawCredits = wallet.rawCredits;
  useEffect(() => {
    const current = holdRef.current;
    if (current === null || current.status === 'checkout') return;
    if (current.organizationId !== undefined) return;
    void reread(current, false);
  }, [rawCredits, reread]);
  const holdId = hold?.id ?? null;
  const holdStatus = hold?.status ?? null;
  useEffect(() => {
    if (holdId === null || holdStatus === 'checkout') return undefined;
    const onReturn = (): void => {
      if (document.visibilityState !== 'visible') return;
      const current = holdRef.current;
      if (current !== null) void reread(current, false);
    };
    window.addEventListener('focus', onReturn);
    document.addEventListener('visibilitychange', onReturn);
    return (): void => {
      window.removeEventListener('focus', onReturn);
      document.removeEventListener('visibilitychange', onReturn);
    };
  }, [holdId, holdStatus, reread]);

  const buy = useCallback((): void => {
    const current = holdRef.current;
    if (current === null || !current.canPurchase) return;
    // A background re-read still in flight belongs to the state Buy leaves:
    // drop it, so the checkout's own close always gets its re-read.
    current.reads.forEach((controller) => controller.abort());
    current.reads.clear();
    current.rereading = false;
    current.paid = false;
    setStatus(current, 'checkout');
  }, [setStatus]);
  const checkAgain = useCallback((): void => {
    const current = holdRef.current;
    if (current !== null) void reread(current, true);
  }, [reread]);

  const view: SendFundingHoldView | null =
    hold === null
      ? null
      : {
          surface: hold.surface,
          status: hold.status,
          ...(hold.organizationId === undefined
            ? {}
            : { organizationId: hold.organizationId }),
          canPurchase: hold.canPurchase,
          shortfall: hold.shortfall,
          ...(hold.ownKeyResetsAt === undefined
            ? {}
            : { ownKeyResetsAt: hold.ownKeyResetsAt }),
          modelId: hold.send.modelId,
          buy,
          checkAgain,
          dismiss: endHold,
        };
  // Published for the chat page's notice slot, on a real change only.
  const holdStatusKey = hold?.status;
  const holdShortfallKey = hold?.shortfall?.owedUsd;
  const viewRef = useRef(view);
  useEffect(() => {
    viewRef.current = view;
  });
  useEffect(() => {
    publishSendFundingHold(slot, viewRef.current);
  }, [slot, hold, holdRevision, holdStatusKey, holdShortfallKey, surface]);
  useEffect(() => (): void => publishSendFundingHold(slot, null), [slot]);

  // While paid credits are processing, the notice carries the fixed
  // "Payment received…" sentence; a "buy credits" row would contradict it.
  const footerMessage =
    hold === null || hold.status === 'unavailable' || hold.status === 'waiting'
      ? null
      : hold.status === 'choose-provider'
        ? PROVIDER_PENDING_MESSAGE
        : hold.shortfall !== null
          ? sendFundingShortfallMessage(formatUsdExact(hold.shortfall.owedUsd))
          : FUNDING_PENDING_MESSAGE;

  return {
    gate,
    hold: view,
    footerMessage,
    checking,
    release: endHold,
    adopt,
  };
}
