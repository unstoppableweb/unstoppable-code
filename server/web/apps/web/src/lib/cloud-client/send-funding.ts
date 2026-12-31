import {
  BILLING_TOP_UP_MAX_USD,
  BILLING_TOP_UP_MIN_USD,
} from '@canopy/protocol/billing';
import { fetchBackendUrl } from '@/lib/backend-api/base';
import { cloudExternalIdOf, cloudWorkspaceLocalId } from './cloud-snapshot';

export interface SendFundingOwnKeyCompute {
  readonly available: boolean;
  readonly limitReached: boolean;
  readonly resetsAt: string;
  readonly connected: {
    readonly anthropic: boolean;
    readonly openai: boolean;
    readonly gateway: boolean;
  };
}

export interface SendFundingRead {
  readonly funded: boolean;
  readonly canPurchase: boolean;
  readonly organizationId?: string;
  readonly ownKeyCompute?: SendFundingOwnKeyCompute;
}

export type SendFundingModelFunding =
  | 'ai-credits'
  | 'org-gateway'
  | 'provider-key'
  | undefined;

export interface SendFundingWallet {
  readonly balanceCredits: number | null;
  readonly creditPriceUsd: number | null;
}

export interface SendFundingShortfall {
  readonly owedUsd: number;
  readonly prefillUsd: number;
}

export type SendFundingDecision =
  | { readonly kind: 'funded' }
  | {
      readonly kind: 'needs_purchase';
      readonly shortfall: SendFundingShortfall | null;
      readonly organizationId?: string;
    }
  | {
      readonly kind: 'purchase_unavailable';
      readonly owner: 'personal' | 'organization';
      readonly organizationId?: string;
    }
  | { readonly kind: 'own_key_limit_reached'; readonly resetsAt: string }
  | { readonly kind: 'needs_provider' }
  | { readonly kind: 'unknown' };

export function ownKeyResetDayLabel(
  resetsAt: string | null | undefined,
): string | null {
  if (resetsAt === null || resetsAt === undefined) return null;
  const date = new Date(resetsAt);
  return Number.isNaN(date.getTime())
    ? null
    : date.toLocaleDateString(undefined, {
        month: 'long',
        day: 'numeric',
        timeZone: 'UTC',
      });
}

export const OTHER_BILLING_SOURCE_READY = false;

export function ownSourcesCanFundOf(read: SendFundingRead): boolean {
  const own = read.ownKeyCompute;
  return (
    read.organizationId === undefined &&
    own?.available === true &&
    !own.limitReached
  );
}

export function otherBillingSourceReadyOf(
  read: SendFundingRead | null,
): boolean {
  if (read === null) return OTHER_BILLING_SOURCE_READY;
  const own = read.ownKeyCompute;
  if (read.organizationId !== undefined || own === undefined) return false;
  const { anthropic, openai, gateway } = own.connected;
  return own.available && !own.limitReached && (anthropic || openai || gateway);
}

export const FUNDING_READ_TIMEOUT_MS = 15_000;

export const SEND_FUNDING_GATE_TIMEOUT_MS = 3_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseOwnKeyCompute(
  value: unknown,
): SendFundingOwnKeyCompute | undefined {
  if (
    !isRecord(value) ||
    typeof value.available !== 'boolean' ||
    typeof value.limitReached !== 'boolean' ||
    typeof value.resetsAt !== 'string' ||
    !isRecord(value.connected)
  )
    return undefined;
  const { connected } = value;
  return {
    available: value.available,
    limitReached: value.limitReached,
    resetsAt: value.resetsAt,
    connected: {
      anthropic: connected.anthropic === true,
      openai: connected.openai === true,
      gateway: connected.gateway === true,
    },
  };
}

function parseSendFundingRead(body: unknown): SendFundingRead | null {
  if (
    !isRecord(body) ||
    typeof body.funded !== 'boolean' ||
    typeof body.canPurchase !== 'boolean'
  )
    return null;
  const ownKeyCompute = parseOwnKeyCompute(body.ownKeyCompute);
  return {
    funded: body.funded,
    canPurchase: body.canPurchase,
    ...(typeof body.organizationId === 'string'
      ? { organizationId: body.organizationId }
      : {}),
    ...(ownKeyCompute === undefined ? {} : { ownKeyCompute }),
  };
}

export function sendFundingPath(workspaceLocalId: string | undefined): string {
  const externalId = workspaceLocalId
    ? cloudExternalIdOf(workspaceLocalId)
    : undefined;
  return externalId && cloudWorkspaceLocalId(externalId) === workspaceLocalId
    ? `/cloud/credits/recovery?workspaceId=${encodeURIComponent(externalId)}`
    : '/cloud/credits/recovery';
}

export async function readSendFunding(
  workspaceLocalId?: string,
  options?: { readonly timeoutMs?: number; readonly signal?: AbortSignal },
): Promise<SendFundingRead | null> {
  const controller = new AbortController();
  const outer = options?.signal;
  if (outer?.aborted) return null;
  const abort = (): void => controller.abort();
  outer?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(
    abort,
    options?.timeoutMs ?? FUNDING_READ_TIMEOUT_MS,
  );
  try {
    const response = await fetchBackendUrl(sendFundingPath(workspaceLocalId), {
      cache: 'no-store',
      signal: controller.signal,
    });
    if (!response.ok) return null;
    const body: unknown = await response.json();
    if (controller.signal.aborted) return null;
    return parseSendFundingRead(body);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    outer?.removeEventListener('abort', abort);
  }
}

const CENTS_PER_DOLLAR = 100;
const CENT_EPSILON = 1e-6;

export function computeSendFundingShortfall(
  wallet: SendFundingWallet | null,
): SendFundingShortfall | null {
  const balance = wallet?.balanceCredits ?? null;
  const price = wallet?.creditPriceUsd ?? null;
  if (balance === null || !Number.isFinite(balance) || balance >= 0)
    return null;
  if (price === null || !Number.isFinite(price) || price <= 0) return null;
  const owedCents = Math.ceil(
    -balance * price * CENTS_PER_DOLLAR - CENT_EPSILON,
  );
  if (owedCents <= 0) return null;
  const prefillUsd = Math.max(
    Math.ceil((owedCents + CENTS_PER_DOLLAR) / CENTS_PER_DOLLAR),
    BILLING_TOP_UP_MIN_USD,
  );
  if (prefillUsd > BILLING_TOP_UP_MAX_USD) return null;
  return { owedUsd: owedCents / CENTS_PER_DOLLAR, prefillUsd };
}

function purchaseDecision(
  read: SendFundingRead,
  wallet: SendFundingWallet | null,
): SendFundingDecision {
  const organizationId = read.organizationId;
  if (!read.canPurchase)
    return organizationId === undefined
      ? { kind: 'purchase_unavailable', owner: 'personal' }
      : { kind: 'purchase_unavailable', owner: 'organization', organizationId };
  return organizationId === undefined
    ? { kind: 'needs_purchase', shortfall: computeSendFundingShortfall(wallet) }
    : { kind: 'needs_purchase', shortfall: null, organizationId };
}

export function decideSendFunding(input: {
  readonly read: SendFundingRead | null;
  readonly wallet: SendFundingWallet | null;
  readonly send: {
    readonly modelId: string | null;
    readonly modelFunding?: SendFundingModelFunding;
  };
  readonly providerApiKeys?: boolean;
}): SendFundingDecision {
  const { read, wallet } = input;
  if (read === null) return { kind: 'unknown' };
  if (read.funded) return { kind: 'funded' };
  const own = read.ownKeyCompute;
  if (read.organizationId === undefined && own?.available === true) {
    const funding = input.send.modelFunding;
    if (funding === 'provider-key' || funding === 'org-gateway')
      return own.limitReached
        ? { kind: 'own_key_limit_reached', resetsAt: own.resetsAt }
        : { kind: 'funded' };
    if (input.providerApiKeys === true && !own.limitReached)
      return { kind: 'needs_provider' };
  }
  return purchaseDecision(read, wallet);
}

export function isKnownFunded(
  wallet: SendFundingWallet | null,
  target: { readonly personal: boolean },
): boolean {
  const balance = wallet?.balanceCredits ?? null;
  return (
    target.personal &&
    balance !== null &&
    Number.isFinite(balance) &&
    balance > 0
  );
}

export const SEND_FUNDING_MEMO_TTL_MS = 60_000;

const fundedMemo = new Map<string, number>();

export function sendFundingMemoKey(input: {
  readonly accountKey: string;
  readonly authGeneration: number | string;
  readonly ownerId: string;
}): string {
  return `${input.accountKey}|${input.authGeneration}|${input.ownerId}`;
}

export function rememberSendFunding(
  key: string,
  read: SendFundingRead | null,
  now: number = Date.now(),
): void {
  if (read?.funded === true)
    fundedMemo.set(key, now + SEND_FUNDING_MEMO_TTL_MS);
  else fundedMemo.delete(key);
}

export function isMemoizedFunded(
  key: string,
  now: number = Date.now(),
): boolean {
  const expiresAt = fundedMemo.get(key);
  if (expiresAt === undefined) return false;
  if (now < expiresAt) return true;
  fundedMemo.delete(key);
  return false;
}

export function clearSendFundingMemo(match?: {
  readonly key?: string;
  readonly prefix?: string;
}): void {
  if (match?.key !== undefined) {
    fundedMemo.delete(match.key);
    return;
  }
  if (match?.prefix !== undefined) {
    const prefix = match.prefix;
    for (const key of fundedMemo.keys())
      if (key.startsWith(prefix)) fundedMemo.delete(key);
    return;
  }
  fundedMemo.clear();
}
