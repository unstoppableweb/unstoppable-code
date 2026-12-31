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

export const FUNDING_PENDING_MESSAGE = 'Sends after you buy credits.';

export const PROVIDER_PENDING_MESSAGE = 'Sends once you choose a provider.';

const DELAYED_GRANT_REREAD_MS = [1500, 4000] as const;

export interface SendFundingGateSend {
  readonly workspaceLocalId: string | undefined;
  readonly personal: boolean;
  readonly modelId: string | null;
  readonly modelFunding?: SendFundingModelFunding;
  readonly surface?: PaidSendSurface;
  readonly isStillCurrent: () => boolean;
  readonly dispatch: (trigger: PaidSendTrigger) => void;
}

export type SendFundingGateVerdict = 'send' | 'held' | 'busy' | 'stale';

export interface SendFundingGateOptions {
  readonly surface: Exclude<PaidSendSurface, 'handoff'>;
  readonly slot: SendFundingSlot;
  readonly enabled: boolean;
  readonly accountKey: string | undefined;
  readonly walletIdentity: string | null;
  readonly providerApiKeys?: boolean;
}

export interface SendFundingGate {
  readonly gate: (send: SendFundingGateSend) => Promise<SendFundingGateVerdict>;
  readonly hold: SendFundingHoldView | null;
  readonly footerMessage: string | null;
  readonly checking: boolean;
  readonly release: () => void;
  readonly adopt: (
    send: SendFundingGateSend,
    state: {
      readonly status: AdoptedHoldStatus;
      readonly organizationId?: string;
    },
  ) => void;
}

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
  paid: boolean;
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

export function useSendFundingGate({
  surface,
  slot,
  enabled,
  accountKey,
  walletIdentity,
  providerApiKeys = false,
}: SendFundingGateOptions): SendFundingGate {
  const [hold, setHold] = useState<Hold | null>(null);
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
      if (readingRef.current !== null) return 'busy';
      endHold();
      const currentSurface = send.surface ?? surfaceRef.current;
      const identity = identityRef.current;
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
      if (state.status === 'choose-provider')
        recordPaidSendAction({
          name: 'paid_send:gate_open',
          payload: { surface, balance: 'unknown' },
        });
      if (state.status === 'waiting') {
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

  useEffect(() => {
    if (holdRef.current !== null && holdRef.current.identity !== walletIdentity)
      endHold();
    if (!enabled) {
      readingRef.current?.abort();
      endHold();
    }
  }, [enabled, endHold, walletIdentity]);

  useEffect(() => {
    const current = holdRef.current;
    if (current !== null && !current.send.isStillCurrent()) endHold();
  });

  const { start } = useCreditsPurchase(
    hold?.organizationId === undefined
      ? { kind: 'personal' }
      : { kind: 'organization', organizationId: hold.organizationId },
  );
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
        onPaid: (): void => {
          current.paid = true;
        },
        onComplete: (): void => void afterCheckout(current),
        onClose: (): void => void afterCheckout(current),
      },
    );
    if (begun.mode !== 'inline') {
      setStatus(current, 'closed');
      return undefined;
    }
    return (): void => begun.checkout.close();
  }, [accountKey, afterCheckout, checkoutHoldId, setStatus]);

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
