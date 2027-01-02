import {
  aiCreditsConfirmationBalanceLoader,
  personalBalanceReading,
  readAiCreditsConfirmationBalance,
  type PersonalBalanceReading,
} from '@/lib/aiCreditsConfirmationBalance';
import { useCallback } from 'react';
import {
  creditsBillingOwnerKey,
  resolveCreditsCoverage,
  type CreditsCoverage,
} from '@canopy/app-state/billing/credits';
import type {
  AiCreditsScopeRequest,
  NativeAiCreditsAvailability,
} from '@canopy/desktop-shared/types';
import { CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT } from '@canopy/desktop-shared/constants/canopy-cloud';
import {
  cloudAccountIdentityKey,
  isGuestAccount,
} from '@canopy/desktop-shared/lib/guest-account';
import { settingsPaymentHandoffResultSchema } from '@canopy/protocol/settings/payment-handoff';
import { settingsActionErrorCopy } from '@canopy/ui-app/settings/errors';
import { useGitHubStore } from '@/stores/githubStore';
import {
  buildBillingTopUpIntentPath,
  isBillingIntentIdentifier,
  resolveCreditsBillingTarget,
  type ModelLibraryUnlockSource,
} from '@canopy/protocol/billing';
import {
  AI_CREDITS_GUEST_PURCHASE_LABEL,
  CONTACT_ORG_ADMIN_COPY,
  MODEL_LIBRARY_UNLOCK_COPY,
} from '@canopy/ui-shared/components';
import { hostedSettingsOpenable } from '@/components/settings/hosted/hosted-settings-availability';
import { registeredCreditsHandoffClient } from '@/client/hosted-settings-client-registry';
import { announceAiCreditsChanged } from '@/lib/aiCreditsChanged';
import { rereadAiCreditsWhenSettingsCloses } from '@/lib/aiCreditsSettingsCloseReread';
import { brandText } from '@/lib/brand';
import { isCanopyCloudConnected } from '@/lib/canopy-cloud';
import { openAuthenticatedCloudPageReported } from '@/lib/openAuthenticatedCloudPage';
import {
  aiCreditsScopeKey,
  readNavigationScopeKey,
} from '@/lib/aiCreditsScope';
import {
  useCloudConnectGateStore,
  type CloudConnectGateContext,
} from '@/stores/cloudConnectGateStore';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';
import { resolveCreditsBillingPath } from '@/lib/contextBillingTarget';
import { refreshWorkModelLibraryAccess } from '@/lib/modelLibraryAccess';
import {
  openSettingsPathOrWebReported,
  type SettingsOpenResult,
} from '@/lib/navigation/settings-destinations';
import {
  beginModelUnlockIntent,
  type ModelUnlockIntentHandlers,
} from '@/lib/modelUnlockIntent';

export { CONTACT_ORG_ADMIN_COPY };

export type AiCreditsCoverage = CreditsCoverage;

export { announceAiCreditsChanged };

const SHARED_READ_MAX_AGE_MS = 60_000;

type SharedAvailabilityEntry = {
  readonly epoch: number;
  settledAt: number | null;
  readonly value: Promise<NativeAiCreditsAvailability | null>;
};
const sharedAvailability = new Map<string, SharedAvailabilityEntry>();
let currentAccountEpoch = 0;

export function invalidateSharedAiCreditsRead(): void {
  currentAccountEpoch += 1;
  sharedAvailability.clear();
}

if (
  typeof window !== 'undefined' &&
  typeof window.addEventListener === 'function'
) {
  window.addEventListener(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT, (): void => {
    invalidateSharedAiCreditsRead();
  });
}

export function readSharedAiCreditsAvailability(
  options: {
    readonly fresh?: boolean;
    readonly scope?: AiCreditsScopeRequest;
  } = {},
): Promise<NativeAiCreditsAvailability | null> {
  const key = aiCreditsScopeKey(options.scope, readNavigationScopeKey());
  const retained = sharedAvailability.get(key);
  if (options.fresh === true) {
    invalidateSharedAiCreditsRead();
  } else if (
    retained?.epoch === currentAccountEpoch &&
    (retained.settledAt === null ||
      Date.now() - retained.settledAt < SHARED_READ_MAX_AGE_MS)
  ) {
    return retained.value;
  }
  let started: Promise<NativeAiCreditsAvailability | null>;
  try {
    started = window.api
      .loadNativeAiCreditsAvailability(options.scope)
      .catch((): NativeAiCreditsAvailability | null => null);
  } catch {
    return Promise.resolve(null);
  }
  const epochAtStart = currentAccountEpoch;
  const entry: SharedAvailabilityEntry = {
    epoch: epochAtStart,
    settledAt: null,
    value: started.then((value) =>
      epochAtStart === currentAccountEpoch ? value : null,
    ),
  };
  void started.finally((): void => {
    if (sharedAvailability.get(key) === entry) {
      entry.settledAt = Date.now();
    }
  });
  sharedAvailability.set(key, entry);
  return entry.value;
}

export function resolveAiCreditsCoverage(
  availability: NativeAiCreditsAvailability | null,
): AiCreditsCoverage {
  return resolveCreditsCoverage(availability);
}

function creditsBillingPath(
  availability: NativeAiCreditsAvailability | null,
  scope?: AiCreditsScopeRequest,
): string {
  try {
    const { context, organizations } =
      useWorkspaceContextStore.getState().state;
    if (availability?.ownerOrganization) {
      return resolveCreditsBillingPath(
        {
          kind: 'organization',
          organizationId: availability.ownerOrganization.id,
        },
        organizations,
      );
    }
    if (scope?.kind === 'work') return '/account/billing';
    return resolveCreditsBillingPath(context, organizations);
  } catch {
    return '/account/billing';
  }
}

async function openUnauthenticatedBillingPage(
  availability: NativeAiCreditsAvailability | null,
): Promise<boolean> {
  const url = availability?.pricingUrl;
  if (!url) return false;
  try {
    await window.api.browser.openExternal({ url });
    return true;
  } catch {
    return false;
  }
}

export type BillingPageOpenResult = SettingsOpenResult | 'failed';

export type BillingDestination = 'auto' | 'browser';

export interface OpenBillingPageOptions {
  destination?: BillingDestination;
  topUpSource?: ModelLibraryUnlockSource;
}

function withCreditsTopUpIntent(
  path: string,
  source: ModelLibraryUnlockSource,
): string {
  try {
    return buildBillingTopUpIntentPath(path, { reason: 'credits', source });
  } catch {
    return path;
  }
}

async function openBillingInBrowser(
  path: string,
): Promise<BillingPageOpenResult> {
  return (await openAuthenticatedCloudPageReported(path)) ? 'web' : 'failed';
}

export async function openBillingPage(
  availability: NativeAiCreditsAvailability | null,
  scope?: AiCreditsScopeRequest,
  options: OpenBillingPageOptions = {},
): Promise<BillingPageOpenResult> {
  const ownerPath = creditsBillingPath(availability, scope);
  const path = options.topUpSource
    ? withCreditsTopUpIntent(ownerPath, options.topUpSource)
    : ownerPath;
  const result =
    options.destination === 'browser'
      ? await openBillingInBrowser(path)
      : await openSettingsPathOrWebReported(path);
  if (result === 'settings') rereadAiCreditsWhenSettingsCloses();
  if (result !== 'failed') return result;
  return (await openUnauthenticatedBillingPage(availability))
    ? 'web'
    : 'failed';
}

export function getAiCreditsConnectContext(
  options: { destination?: BillingDestination } = {},
): CloudConnectGateContext {
  const opensSettings =
    options.destination !== 'browser' && hostedSettingsOpenable();
  return {
    title: AI_CREDITS_GUEST_PURCHASE_LABEL,
    subtitle: `Credits are kept on your ${brandText.appName} account.`,
    toastMessage: opensSettings
      ? "You're signed in. Opening Billing in Settings."
      : "You're signed in. Opening your billing page.",
  };
}

export function useGetAiCreditsAction(
  scope?: AiCreditsScopeRequest,
): (availability?: NativeAiCreditsAvailability | null) => void {
  const requestConnect = useCloudConnectGateStore((s) => s.requestConnect);
  return useCallback(
    (availability: NativeAiCreditsAvailability | null = null): void => {
      requestConnect(getAiCreditsConnectContext(), async () => {
        const scopedAvailability =
          availability ??
          (scope ? await readSharedAiCreditsAvailability({ scope }) : null);
        return openBillingPage(scopedAvailability, scope);
      });
    },
    [requestConnect, scope],
  );
}

function billingOwnerKey(
  availability: NativeAiCreditsAvailability | null,
): string | null {
  return creditsBillingOwnerKey(availability);
}

export async function readBillingOwnerKey(
  scope?: AiCreditsScopeRequest,
): Promise<string | null> {
  const options = scope ? { scope } : {};
  const epoch = currentAccountEpoch;
  const availability = await readSharedAiCreditsAvailability(options);
  if (availability === null && epoch !== currentAccountEpoch) {
    return billingOwnerKey(await readSharedAiCreditsAvailability(options));
  }
  return billingOwnerKey(availability);
}

function canFundOrganization(organizationId: string): boolean {
  try {
    const { organizations } = useWorkspaceContextStore.getState().state;
    return (
      resolveCreditsBillingTarget(
        { kind: 'organization', organizationId },
        organizations,
      ).kind === 'organization'
    );
  } catch {
    return false;
  }
}

export interface UnlockModelsRequest {
  readonly source: 'desktop';
  readonly modelId?: string;
  readonly chatId?: string;
  readonly apply?: ModelUnlockIntentHandlers['apply'];
  readonly isStillWanted?: ModelUnlockIntentHandlers['isStillWanted'];
  readonly onResumed?: (result: UnlockModelsResult) => void;
}

export type UnlockModelsResult =
  | { readonly outcome: 'opened'; readonly requestId?: string }
  | { readonly outcome: 'sign-in' }
  | { readonly outcome: 'unlocked' }
  | { readonly outcome: 'contact-admin' }
  | { readonly outcome: 'failed' };

function readStartingBalance(scope: AiCreditsScopeRequest | undefined): {
  readonly current: () => PersonalBalanceReading | null;
} {
  const load = aiCreditsConfirmationBalanceLoader();
  if (load === null || scope === undefined) return { current: () => null };
  let reading: PersonalBalanceReading | null = null;
  let closed = false;
  void readAiCreditsConfirmationBalance(load, scope).then((read): void => {
    if (!closed) reading = personalBalanceReading(read.response);
  });
  return {
    current: (): PersonalBalanceReading | null => {
      closed = true;
      return reading;
    },
  };
}

async function openUnlockCheckout(
  scope: AiCreditsScopeRequest | undefined,
  request: UnlockModelsRequest,
  {
    joinCurrentEpisode = false,
  }: { readonly joinCurrentEpisode?: boolean } = {},
): Promise<UnlockModelsResult> {
  const scopeKey = aiCreditsScopeKey(scope, readNavigationScopeKey());
  const epochBeforeAccount = currentAccountEpoch;
  let account;
  try {
    account = await window.api.loadCanopyCloudAccount();
  } catch {
    return { outcome: 'failed' };
  }
  const accountId = account?.account?.id;
  const accountKey = cloudAccountIdentityKey(account);
  if (
    !account?.hasApiKey ||
    isGuestAccount(account) ||
    !accountId ||
    !accountKey ||
    epochBeforeAccount !== currentAccountEpoch ||
    scopeKey !== aiCreditsScopeKey(scope, readNavigationScopeKey())
  ) {
    return { outcome: 'failed' };
  }
  const pendingAvailability = readSharedAiCreditsAvailability({
    fresh: !joinCurrentEpisode,
    ...(scope ? { scope } : {}),
  });
  const startingBalance = readStartingBalance(scope);
  const epoch = currentAccountEpoch;
  const isCurrent = (expectedEpoch: number): boolean =>
    expectedEpoch === currentAccountEpoch &&
    scopeKey === aiCreditsScopeKey(scope, readNavigationScopeKey());
  const sameAccount = async (): Promise<boolean> => {
    const current = await window.api.loadCanopyCloudAccount();
    return (
      current.hasApiKey &&
      !isGuestAccount(current) &&
      current.account?.id === accountId &&
      cloudAccountIdentityKey(current) === accountKey
    );
  };
  const availability = await pendingAvailability;
  if (!availability || availability.inconclusive === true || !isCurrent(epoch))
    return { outcome: 'failed' };
  const ownerOrganization = availability.ownerOrganization;
  if (ownerOrganization && !canFundOrganization(ownerOrganization.id))
    return { outcome: 'contact-admin' };
  const owner = billingOwnerKey(availability);
  const read = await refreshWorkModelLibraryAccess(scope);
  if (
    read !== null &&
    (read.accountKey !== accountKey || read.ownerKey !== owner)
  )
    return { outcome: 'failed' };
  try {
    if (!(await sameAccount()) || !isCurrent(epoch))
      return { outcome: 'failed' };
    if (read?.authoritative === true && read.access === 'unlocked')
      return { outcome: 'unlocked' };
    if (ownerOrganization && !canFundOrganization(ownerOrganization.id))
      return { outcome: 'contact-admin' };
  } catch {
    return { outcome: 'failed' };
  }
  const startingBalanceAtOpen = startingBalance.current();
  const handoff = registeredCreditsHandoffClient();
  if (handoff === null) return { outcome: 'failed' };
  const result = settingsPaymentHandoffResultSchema.safeParse(
    await handoff.open({
      accountId,
      owner: ownerOrganization
        ? { kind: 'organization', organizationId: ownerOrganization.id }
        : { kind: 'personal' },
      intent: {
        kind: 'top-up',
        reason: 'unlock_models',
        source: request.source,
        ...(isBillingIntentIdentifier(request.modelId)
          ? { modelId: request.modelId }
          : {}),
        ...(isBillingIntentIdentifier(request.chatId)
          ? { chatId: request.chatId }
          : {}),
      },
    }),
  );
  if (!result.success || !result.data.ok) return { outcome: 'failed' };
  const requestId = result.data.requestId;
  if (!requestId || !read || read.access === undefined || !isCurrent(epoch))
    return { outcome: 'opened' };
  try {
    const pendingOwner = readSharedAiCreditsAvailability({
      fresh: true,
      ...(scope ? { scope } : {}),
    });
    const trackingEpoch = currentAccountEpoch;
    const freshOwner = billingOwnerKey(await pendingOwner);
    if (
      freshOwner === null ||
      freshOwner !== owner ||
      !(await sameAccount()) ||
      !isCurrent(trackingEpoch)
    )
      return { outcome: 'opened' };
    beginModelUnlockIntent(
      {
        requestId,
        accountId: accountKey,
        owner: freshOwner,
        chatId: request.chatId ?? null,
        ...(scope?.kind === 'work' ? { scope } : {}),
        modelId: request.modelId ?? null,
        startedAt: Date.now(),
        source: request.source,
        ...(startingBalanceAtOpen !== null
          ? { startingBalance: startingBalanceAtOpen }
          : {}),
      },
      {
        ...(request.apply ? { apply: request.apply } : {}),
        ...(request.isStillWanted
          ? { isStillWanted: request.isStillWanted }
          : {}),
        resolveOwner: () => readBillingOwnerKey(scope),
        refreshAccess: () => refreshWorkModelLibraryAccess(scope),
      },
    );
    return { outcome: 'opened', requestId };
  } catch {
    return { outcome: 'opened' };
  }
}

export async function unlockModels(
  scope: AiCreditsScopeRequest | undefined,
  request: UnlockModelsRequest,
): Promise<UnlockModelsResult> {
  const scopeKey = aiCreditsScopeKey(scope, readNavigationScopeKey());
  let needsAccount = false;
  try {
    const account = await window.api.loadCanopyCloudAccount();
    needsAccount = !isCanopyCloudConnected(account) || isGuestAccount(account);
  } catch {
    return { outcome: 'failed' };
  }
  if (scopeKey !== aiCreditsScopeKey(scope, readNavigationScopeKey()))
    return { outcome: 'failed' };
  if (!needsAccount) return openUnlockCheckout(scope, request);
  useCloudConnectGateStore.getState().requestConnect(
    {
      title: MODEL_LIBRARY_UNLOCK_COPY.title,
      subtitle: MODEL_LIBRARY_UNLOCK_COPY.guestBody,
    },
    (): void => {
      const report = (result: UnlockModelsResult): void => {
        if (request.onResumed) {
          request.onResumed(result);
          return;
        }
        if (result.outcome === 'failed' || result.outcome === 'contact-admin') {
          useGitHubStore.getState().addToast(
            result.outcome === 'contact-admin'
              ? CONTACT_ORG_ADMIN_COPY
              : settingsActionErrorCopy(null, {
                  action: 'open this payment page',
                }),
            'error',
            undefined,
            { forceInApp: true },
          );
        }
      };
      void openUnlockCheckout(scope, request, {
        joinCurrentEpisode: true,
      }).then(report, (): void => report({ outcome: 'failed' }));
    },
  );
  return { outcome: 'sign-in' };
}

export function useUnlockModelsAction(
  scope?: AiCreditsScopeRequest,
): (request: UnlockModelsRequest) => Promise<UnlockModelsResult> {
  return useCallback(
    (request: UnlockModelsRequest): Promise<UnlockModelsResult> =>
      unlockModels(scope, request),
    [scope],
  );
}
