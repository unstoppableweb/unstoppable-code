'use client';

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
} from 'react';
import {
  isBillingIntentIdentifier,
  type ModelLibraryUnlockSource,
  type SettingsPaymentOwner,
} from '@canopy/protocol/billing';
import type { ModelLibraryAccess } from '@canopy/protocol/models';
import type { WorkspaceContextOrganization } from '@canopy/protocol/workspace-context';
import type { CreditsPromptOwner } from '@canopy/app-state/billing/credits';
import {
  UnlockDialog,
  useCreditsPurchase,
  type CreditsCheckoutHandle,
  type UnlockDialogProgress,
} from '@canopy/ui-app/credits';
import { useGuestGate } from '@/components/guest-gate';
import type { RemoteControlWorkspaceEntity } from '@/components/remote-control/remote-control-types';
import { cloudExternalIdOf } from '@/lib/cloud-client/cloud-snapshot';
import type { CloudModelCatalogOwner } from '@/lib/cloud-client/cloud-model-catalog-owner';
import {
  takeModelUnlockReturn,
  type PendingModelUnlock,
} from '@/lib/cloud/model-unlock-intent';
import type { CloudModelLibraryRefusal } from './use-cloud-workspaces';
import {
  recordModelLibraryEvent,
  type ModelLibraryHost,
  type PendingModel,
} from './model-library-host';
import {
  useCreditPoolSubscription,
  useUserCreditPoolSubscription,
} from '@/lib/realtime/credit-pool-subscription';

const RETURNED_MODEL_TTL_MS = 10 * 60 * 1000;

export type ModelUnlockOwner =
  | { readonly kind: 'personal' }
  | {
      readonly kind: 'organization';
      readonly organizationId: string;
      readonly canFund: boolean;
    };

export function modelUnlockOwnerOf(
  catalogOwner: CloudModelCatalogOwner | null,
  workspaces: readonly Pick<
    RemoteControlWorkspaceEntity,
    'localId' | 'owner'
  >[],
  organizations: readonly WorkspaceContextOrganization[],
): ModelUnlockOwner | null {
  if (catalogOwner === null) return null;
  let organizationId = catalogOwner.organizationId;
  if (organizationId === undefined && catalogOwner.workspaceId !== undefined) {
    const workspace = workspaces.find(
      (candidate) =>
        cloudExternalIdOf(candidate.localId) === catalogOwner.workspaceId,
    );
    if (workspace === undefined) return null;
    if (workspace.owner?.type === 'cloud-organization') {
      organizationId = workspace.owner.organizationId;
    }
  }
  if (organizationId === undefined) return { kind: 'personal' };
  return {
    kind: 'organization',
    organizationId,
    canFund:
      organizations.find((organization) => organization.id === organizationId)
        ?.role === 'OWNER',
  };
}

function paymentOwnerOf(
  owner: ModelUnlockOwner | null,
): SettingsPaymentOwner | null {
  if (owner === null) return null;
  return owner.kind === 'personal'
    ? { kind: 'personal' }
    : { kind: 'organization', organizationId: owner.organizationId };
}

function promptOwnerOf(owner: ModelUnlockOwner | null): CreditsPromptOwner {
  if (owner === null) return { kind: 'unknown' };
  return owner.kind === 'personal'
    ? { kind: 'personal' }
    : { kind: 'organization', canFund: owner.canFund, creditPool: false };
}

export function modelUnlockOwnerKey(
  accountKey: string | undefined,
  owner: ModelUnlockOwner | null,
): string | null {
  if (owner === null) return null;
  return `${accountKey ?? ''}|${
    owner.kind === 'personal' ? 'personal' : `org:${owner.organizationId}`
  }`;
}

export interface UseModelLibraryRecoveryInput {
  readonly consumeReturn?: boolean;
  readonly accountKey: string | undefined;
  readonly billingAccountKey: string | undefined;
  readonly access: ModelLibraryAccess | undefined;
  readonly owner: ModelUnlockOwner | null;
  readonly refreshAccess: () => Promise<ModelLibraryAccess | undefined>;
}

export interface ModelLibraryRecovery {
  readonly host: ModelLibraryHost;
  readonly onRefusal: (refusal: CloudModelLibraryRefusal) => void;
  readonly dialog: JSX.Element | null;
}

interface OpenCheckout {
  readonly source: ModelLibraryUnlockSource;
  readonly id: number;
  readonly ownerKey: string;
  readonly pending: PendingModelUnlock;
  readonly sheet: CreditsCheckoutHandle | null;
}

interface HeldPendingModel extends PendingModel {
  readonly accountKey: string | undefined;
  readonly ownerKey: string | null;
  readonly expiresAtMs: number | null;
}

export function useModelLibraryRecovery({
  consumeReturn = true,
  accountKey,
  billingAccountKey,
  access,
  owner,
  refreshAccess,
}: UseModelLibraryRecoveryInput): ModelLibraryRecovery {
  const guestGate = useGuestGate();
  const ownerKey = modelUnlockOwnerKey(accountKey, owner);
  const checkoutAccountKey = billingAccountKey ?? guestGate.accountKey;
  const [refreshSignal, setRefreshSignal] = useState(0);
  const refreshSignalRef = useRef(refreshSignal);
  useEffect(() => {
    refreshSignalRef.current = refreshSignal;
  }, [refreshSignal]);
  const refreshPending = useCallback((): void => {
    if (accountKey === undefined || ownerKey === null) return;
    void refreshAccess().catch(() => undefined);
    setRefreshSignal((value) => value + 1);
  }, [accountKey, ownerKey, refreshAccess]);
  const [held, setHeld] = useState({ accountKey, owner });
  if (
    held.accountKey !== accountKey ||
    (owner !== null &&
      modelUnlockOwnerKey(accountKey, owner) !==
        modelUnlockOwnerKey(accountKey, held.owner))
  ) {
    setHeld({ accountKey, owner });
  }
  const streamOwner = held.accountKey === accountKey ? held.owner : null;
  const streamEnabled =
    guestGate.modelLibraryPurchaseGate === true &&
    accountKey !== undefined &&
    !guestGate.isGuest;
  useUserCreditPoolSubscription({
    identityKey: accountKey,
    enabled: streamEnabled && streamOwner?.kind === 'personal',
    onSignal: refreshPending,
    onReconnect: refreshPending,
  });
  useCreditPoolSubscription({
    identityKey: accountKey,
    orgId:
      streamOwner?.kind === 'organization' ? streamOwner.organizationId : '',
    enabled: streamEnabled && streamOwner?.kind === 'organization',
    onSignal: refreshPending,
    onReconnect: refreshPending,
  });
  useEffect(() => {
    window.addEventListener('focus', refreshPending);
    return (): void => window.removeEventListener('focus', refreshPending);
  }, [refreshPending]);
  const [checkout, setCheckout] = useState<OpenCheckout | null>(null);
  const checkoutRef = useRef<OpenCheckout | null>(null);
  const writeCheckout = useCallback((next: OpenCheckout | null): void => {
    checkoutRef.current = next;
    setCheckout(next);
  }, []);
  const [pendingModel, setPendingModel] = useState<HeldPendingModel | null>(
    null,
  );
  const sequenceRef = useRef(0);
  const claimedTokenRef = useRef<number | null>(null);
  const applyingTokenRef = useRef<number | null>(null);
  const [selectionRetry, setSelectionRetry] = useState<{
    token: number;
    select: () => void | Promise<boolean>;
  } | null>(null);
  const pendingModelRef = useRef(pendingModel);
  useLayoutEffect(() => {
    pendingModelRef.current = pendingModel;
    return (): void => {
      pendingModelRef.current = null;
    };
  }, [pendingModel]);
  const nextId = useCallback((): number => {
    sequenceRef.current += 1;
    return sequenceRef.current;
  }, []);

  const [recoveryContext, setRecoveryContext] = useState({
    accountKey,
    ownerKey,
  });
  if (
    recoveryContext.accountKey !== accountKey ||
    recoveryContext.ownerKey !== ownerKey
  ) {
    setRecoveryContext({ accountKey, ownerKey });
    if (checkout !== null && checkout.ownerKey !== ownerKey) setCheckout(null);
    if (pendingModel !== null) {
      if (
        pendingModel.accountKey !== accountKey ||
        (pendingModel.ownerKey !== null && pendingModel.ownerKey !== ownerKey)
      ) {
        setPendingModel(null);
      } else if (pendingModel.ownerKey === null && ownerKey !== null) {
        setPendingModel({ ...pendingModel, ownerKey });
      }
    }
  }
  useLayoutEffect(() => {
    checkoutRef.current = checkout;
    return (): void => {
      checkoutRef.current = null;
    };
  }, [checkout]);

  useEffect(() => {
    if (pendingModel === null || pendingModel.expiresAtMs === null) return;
    const token = pendingModel.token;
    const timeout = window.setTimeout(
      () => {
        setPendingModel((current) =>
          current?.token === token ? null : current,
        );
      },
      Math.max(0, pendingModel.expiresAtMs - Date.now()),
    );
    return (): void => window.clearTimeout(timeout);
  }, [pendingModel]);

  useEffect(() => {
    if (!consumeReturn) return;
    const taken = takeModelUnlockReturn(window.location.href);
    if (taken.strippedUrl !== null) {
      window.history.replaceState(window.history.state, '', taken.strippedUrl);
    }
    const modelId = taken.pending?.modelId;
    if (modelId === undefined) return;
    setPendingModel({
      accountKey,
      ownerKey,
      token: nextId(),
      kind: 'returned',
      modelId,
      chatId: taken.pending?.chatId,
      ...(taken.pending?.harness === undefined
        ? {}
        : { harness: taken.pending.harness }),
      expiresAtMs: Date.now() + RETURNED_MODEL_TTL_MS,
    });
  }, [accountKey, consumeReturn, nextId, ownerKey]);

  const openCheckout =
    checkout !== null && checkout.ownerKey === ownerKey ? checkout : null;
  const selectionFailed =
    selectionRetry !== null &&
    pendingModel?.token === selectionRetry.token &&
    pendingModel.application === 'failed';
  const shownSheet =
    !selectionFailed &&
    openCheckout !== null &&
    owner !== null &&
    (owner.kind === 'personal' || owner.canFund)
      ? openCheckout.sheet
      : null;
  useEffect(() => (): void => shownSheet?.close(), [shownSheet]);
  const openSource = openCheckout?.source;
  const openPending = openCheckout?.pending;
  useEffect(() => {
    if (shownSheet === null || openSource === undefined) return;
    shownSheet.update({
      accountKey: checkoutAccountKey,
      intent: { reason: 'unlock_models', source: openSource, ...openPending },
      refreshSignal,
      fetchAccess: refreshAccess,
    });
  }, [
    checkoutAccountKey,
    openPending,
    openSource,
    refreshAccess,
    refreshSignal,
    shownSheet,
  ]);
  const closeCheckout = useCallback((): void => {
    writeCheckout(null);
    setPendingModel(null);
  }, [writeCheckout]);
  const unlockedCheckoutId = useRef<number | null>(null);
  const handleUnlocked = useCallback(
    (checkoutId: number): void => {
      const current = checkoutRef.current;
      if (
        current === null ||
        unlockedCheckoutId.current === checkoutId ||
        current.id !== checkoutId ||
        current.ownerKey !== ownerKey
      ) {
        return;
      }
      unlockedCheckoutId.current = checkoutId;
      recordModelLibraryEvent(
        'billing:model_access_update',
        'unlocked',
        current.source,
        current.pending.modelId,
      );
      const { modelId, chatId, harness } = current.pending;
      if (modelId === undefined) return;
      setPendingModel({
        accountKey,
        ownerKey,
        token: nextId(),
        kind: 'unlocked',
        modelId,
        chatId,
        ...(harness === undefined ? {} : { harness }),
        expiresAtMs: Date.now() + RETURNED_MODEL_TTL_MS,
      });
    },
    [accountKey, nextId, ownerKey, writeCheckout],
  );

  const openPurchase = useCallback(
    (
      id: number,
      pending: PendingModelUnlock,
      source: ModelLibraryUnlockSource,
      sheet: CreditsCheckoutHandle | null,
    ): void => {
      if (ownerKey === null) return;
      setPendingModel(null);
      setSelectionRetry(null);
      writeCheckout({ id, ownerKey, pending, source, sheet });
      recordModelLibraryEvent(
        'billing:model_recovery_view',
        access,
        source,
        pending.modelId,
      );
    },
    [access, ownerKey, writeCheckout],
  );
  const purchase = useCreditsPurchase(paymentOwnerOf(owner));
  const cannotFund = owner?.kind === 'organization' && !owner.canFund;
  const startPurchase = useCallback(
    (pending: PendingModelUnlock, source: ModelLibraryUnlockSource): void => {
      if (ownerKey === null) return;
      const id = nextId();
      if (cannotFund && purchase.mode === 'inline') {
        openPurchase(id, pending, source, null);
        return;
      }
      const begun = purchase.start(
        {
          kind: 'top-up',
          reason: 'unlock_models',
          source,
          ...(isBillingIntentIdentifier(pending.modelId)
            ? { modelId: pending.modelId }
            : {}),
          ...(isBillingIntentIdentifier(pending.chatId)
            ? { chatId: pending.chatId }
            : {}),
        },
        {
          accountKey: checkoutAccountKey,
          intent: { reason: 'unlock_models', source, ...pending },
          testIdPrefix: 'model-unlock-',
          refreshSignal: refreshSignalRef.current,
          fetchAccess: refreshAccess,
          onUnlocked: () => handleUnlocked(id),
          onComplete: () => {
            if (checkoutRef.current?.id === id) writeCheckout(null);
          },
          onClose: closeCheckout,
        },
      );
      if (begun.mode === 'inline')
        openPurchase(id, pending, source, begun.checkout);
    },
    [
      cannotFund,
      checkoutAccountKey,
      closeCheckout,
      handleUnlocked,
      nextId,
      openPurchase,
      ownerKey,
      purchase,
      refreshAccess,
      writeCheckout,
    ],
  );
  const requestPurchase = useCallback(
    (pending: PendingModelUnlock): void => startPurchase(pending, 'picker'),
    [startPurchase],
  );

  const confirmedReturnToken = useRef<number | null>(null);
  const confirmReturnedAccess = useCallback(
    (pending: PendingModel): void => {
      if (
        pending.kind !== 'returned' ||
        access !== 'unlocked' ||
        confirmedReturnToken.current === pending.token
      )
        return;
      confirmedReturnToken.current = pending.token;
      recordModelLibraryEvent(
        'billing:model_access_update',
        access,
        'picker',
        pending.modelId,
      );
    },
    [access],
  );

  const claimPendingModel = useCallback(
    (token: number): boolean => {
      if (
        pendingModel === null ||
        pendingModel.accountKey !== accountKey ||
        ownerKey === null ||
        pendingModel.ownerKey !== ownerKey ||
        pendingModel.token !== token ||
        claimedTokenRef.current === token
      ) {
        return false;
      }
      claimedTokenRef.current = token;
      setPendingModel(null);
      const valid =
        pendingModel.expiresAtMs === null ||
        Date.now() <= pendingModel.expiresAtMs;
      if (valid) confirmReturnedAccess(pendingModel);
      return valid;
    },
    [accountKey, confirmReturnedAccess, ownerKey, pendingModel],
  );

  const noteSelection = useCallback(
    (chatId: string | undefined): void => {
      setPendingModel((current) =>
        current !== null && current.chatId === chatId ? null : current,
      );
      const current = checkoutRef.current;
      if (
        current !== null &&
        current.pending.chatId === chatId &&
        current.pending.modelId !== undefined
      ) {
        writeCheckout({
          ...current,
          pending: chatId === undefined ? {} : { chatId },
        });
      }
    },
    [writeCheckout],
  );

  const applyPendingModel = useCallback(
    (token: number, select: () => void | Promise<boolean>): void => {
      const pending = pendingModelRef.current;
      if (
        pending === null ||
        pending.token !== token ||
        pending.accountKey !== accountKey ||
        pending.ownerKey !== ownerKey ||
        applyingTokenRef.current === token ||
        ownerKey === null ||
        pending.application === 'applying' ||
        (pending.expiresAtMs !== null && Date.now() > pending.expiresAtMs)
      )
        return;
      confirmReturnedAccess(pending);
      applyingTokenRef.current = token;
      setSelectionRetry(null);
      setPendingModel((current) =>
        current?.token === token
          ? { ...current, application: 'applying' }
          : current,
      );
      const stillPending = (): boolean => {
        const current = pendingModelRef.current;
        return (
          current?.token === token &&
          current.accountKey === accountKey &&
          current.ownerKey === ownerKey &&
          (current.expiresAtMs === null || Date.now() <= current.expiresAtMs)
        );
      };
      const fail = (): void => {
        if (!stillPending()) return;
        setPendingModel((current) =>
          current?.token === token
            ? { ...current, application: 'failed' }
            : current,
        );
        setSelectionRetry({ token, select });
      };
      void (async (): Promise<void> => {
        try {
          const success = await select();
          if (success === false) {
            fail();
            return;
          }
          if (!stillPending()) return;
          setPendingModel((current) =>
            current?.token === token ? null : current,
          );
        } catch {
          fail();
        } finally {
          if (applyingTokenRef.current === token)
            applyingTokenRef.current = null;
        }
      })();
    },
    [accountKey, confirmReturnedAccess, ownerKey],
  );

  const onRefusal = useCallback(
    (refusal: CloudModelLibraryRefusal): void => {
      const pending: PendingModelUnlock = {
        ...(refusal.modelId === undefined ? {} : { modelId: refusal.modelId }),
        ...(refusal.chatId === undefined ? {} : { chatId: refusal.chatId }),
      };
      void refreshAccess().catch(() => undefined);
      startPurchase(pending, 'proxy_error');
    },
    [refreshAccess, startPurchase],
  );

  const host = useMemo<ModelLibraryHost>(
    () => ({
      identityKey: accountKey,
      billingAccountKey,
      access,
      requestPurchase,
      pendingModel:
        pendingModel !== null &&
        pendingModel.accountKey === accountKey &&
        ownerKey !== null &&
        (pendingModel.ownerKey === null || pendingModel.ownerKey === ownerKey)
          ? pendingModel
          : null,
      claimPendingModel,
      applyPendingModel,
      noteSelection,
    }),
    [
      access,
      accountKey,
      billingAccountKey,
      applyPendingModel,
      claimPendingModel,
      noteSelection,
      ownerKey,
      pendingModel,
      requestPurchase,
    ],
  );

  const retrySelection = useCallback((): void => {
    if (selectionRetry !== null)
      applyPendingModel(selectionRetry.token, selectionRetry.select);
  }, [applyPendingModel, selectionRetry]);
  const dialogProgress: UnlockDialogProgress | null =
    selectionFailed && selectionRetry !== null
      ? { kind: 'apply-failed', busy: false }
      : openCheckout !== null && openCheckout.sheet === null && cannotFund
        ? { kind: 'offer' }
        : null;
  const dialog: JSX.Element | null =
    dialogProgress === null ? null : (
      <UnlockDialog
        owner={promptOwnerOf(owner)}
        purchase={{ mode: purchase.mode ?? 'unavailable' }}
        progress={dialogProgress}
        onRetrySelection={retrySelection}
        onDismiss={closeCheckout}
        dataTestId="model-unlock-dialog"
        testIdPrefix="model-library"
      />
    );

  return { host, onRefusal, dialog };
}
