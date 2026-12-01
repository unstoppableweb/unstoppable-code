// ---------------------------------------------------------------------------
// The one place that decides whether a web send is paid for.
//
// A web send bills the owner's AI Credits, or, at 0 credits with the own-key
// compute allowance, the person's own key or gateway (CAN-7502). Every
// pre-send funding check (the handoff draft, New Task, follow-ups, Try it)
// reads and decides through this module. The server's 402 (`assertSpendableBalance`) stays
// the enforcement; this only lets the client hold a send it knows will fail.
// ---------------------------------------------------------------------------

import {
  BILLING_TOP_UP_MAX_USD,
  BILLING_TOP_UP_MIN_USD,
} from '@canopy/protocol/billing';
import { fetchBackendUrl } from '@/lib/backend-api/base';
import { cloudExternalIdOf, cloudWorkspaceLocalId } from './cloud-snapshot';

/**
 * The own-key compute allowance as the recovery read reports it (CAN-7502).
 * A body without it reads as not available.
 */
export interface SendFundingOwnKeyCompute {
  /** The allowance flag is on, the cap is valid, and the owner is Personal. */
  readonly available: boolean;
  /** This month's usage is at or over the cap. */
  readonly limitReached: boolean;
  /** ISO start of the next UTC month. */
  readonly resetsAt: string;
  /** Own sources the person can use now. */
  readonly connected: {
    readonly anthropic: boolean;
    readonly openai: boolean;
    readonly gateway: boolean;
  };
}

/** Exactly the `/cloud/credits/recovery` body. */
export interface SendFundingRead {
  readonly funded: boolean;
  readonly canPurchase: boolean;
  /** Set when the send bills an organization's pool. */
  readonly organizationId?: string;
  readonly ownKeyCompute?: SendFundingOwnKeyCompute;
}

/**
 * How the send's model is paid for: AI Credits (the persona default, or any
 * row without a funding mark), the person's own key, or their gateway.
 */
export type SendFundingModelFunding =
  | 'ai-credits'
  | 'org-gateway'
  | 'provider-key'
  | undefined;

/** The viewer's personal wallet, from the shared balance store. */
export interface SendFundingWallet {
  /** Last settled balance, negatives kept. `null` until a read answers. */
  readonly balanceCredits: number | null;
  /** The owner's sale price per credit, when the summary carried one. */
  readonly creditPriceUsd: number | null;
}

export interface SendFundingShortfall {
  /** Shown in the row, rounded up to the cent. */
  readonly owedUsd: number;
  /** Checkout prefill, in whole dollars: leaves a balance above zero. */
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
  /**
   * A send on the person's own key or gateway at 0 credits, past this
   * month's compute allowance: only credits can pay for compute.
   */
  | { readonly kind: 'own_key_limit_reached'; readonly resetsAt: string }
  /**
   * A credits model at 0 credits while connecting a key or gateway would
   * fund the send: the person chooses a provider instead of buying.
   */
  | { readonly kind: 'needs_provider' }
  /** The read failed or timed out. */
  | { readonly kind: 'unknown' };

/**
 * The day the own-key compute allowance resets, as the cap notice names it,
 * or null without a usable time. The allowance resets at the start of a UTC
 * month, so the day is read in UTC.
 */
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

/**
 * Whether a billing source other than AI Credits can carry a web send, before
 * the account's funding read answers (and when it fails). Once it answers,
 * `otherBillingSourceReadyOf` decides.
 */
export const OTHER_BILLING_SOURCE_READY = false;

/**
 * Whether the own-key compute allowance can pay for this owner's work now
 * (CAN-7502): Personal, available, under its cap. Only then can a key or
 * gateway row fund a send at 0 credits, connected yet or not.
 */
export function ownSourcesCanFundOf(read: SendFundingRead): boolean {
  const own = read.ownKeyCompute;
  return (
    read.organizationId === undefined &&
    own?.available === true &&
    !own.limitReached
  );
}

/**
 * Whether the account's own key or gateway can carry a send at 0 credits
 * (CAN-7502): one is connected and the own-key compute allowance is
 * available and under its cap. Past the cap only credits pay, so the purchase
 * stays offered. An organization's pool never takes the allowance. Without a
 * read, `OTHER_BILLING_SOURCE_READY`.
 */
export function otherBillingSourceReadyOf(
  read: SendFundingRead | null,
): boolean {
  if (read === null) return OTHER_BILLING_SOURCE_READY;
  const own = read.ownKeyCompute;
  if (read.organizationId !== undefined || own === undefined) return false;
  const { anthropic, openai, gateway } = own.connected;
  return own.available && !own.limitReached && (anthropic || openai || gateway);
}

/**
 * Upper bound on the handoff draft's funding read, so a hung request settles
 * as a failed read and hands the prompt back instead of blocking Send.
 */
export const FUNDING_READ_TIMEOUT_MS = 15_000;

/**
 * Upper bound on the pre-send gate's read. A first read that misses it sends,
 * with the server's 402 as the fallback.
 */
export const SEND_FUNDING_GATE_TIMEOUT_MS = 3_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The allowance, or `undefined` for a missing or malformed field. */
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

/** `null` when the body is not a recovery response. */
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

/**
 * Scoped to the target workspace's owner when it is a known cloud workspace
 * (CAN-3463), so an org-funded member is not sent to checkout. Otherwise the
 * account's own wallet.
 */
export function sendFundingPath(workspaceLocalId: string | undefined): string {
  const externalId = workspaceLocalId
    ? cloudExternalIdOf(workspaceLocalId)
    : undefined;
  return externalId && cloudWorkspaceLocalId(externalId) === workspaceLocalId
    ? `/cloud/credits/recovery?workspaceId=${encodeURIComponent(externalId)}`
    : '/cloud/credits/recovery';
}

/**
 * Read whether the send's owner can pay for it. `null` when the read failed,
 * timed out, was aborted, or answered something other than a recovery body.
 * The timeout aborts the request, so a late answer can't act on a send that
 * has already gone.
 */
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
/** Absorbs float noise such as 320.00000000000006 cents before rounding up. */
const CENT_EPSILON = 1e-6;

/**
 * What an overdrawn personal wallet owes, and the top-up that clears it.
 * `null` when there is no debt, no known price, or one top-up can't clear it:
 * the copy then names no amount and the checkout opens without a prefill.
 * Never guesses a price.
 */
export function computeSendFundingShortfall(
  wallet: SendFundingWallet | null,
): SendFundingShortfall | null {
  const balance = wallet?.balanceCredits ?? null;
  const price = wallet?.creditPriceUsd ?? null;
  if (balance === null || !Number.isFinite(balance) || balance >= 0)
    return null;
  if (price === null || !Number.isFinite(price) || price <= 0) return null;
  // Integer cents, so floating point can't shift a rounding.
  const owedCents = Math.ceil(
    -balance * price * CENTS_PER_DOLLAR - CENT_EPSILON,
  );
  if (owedCents <= 0) return null;
  // The extra dollar leaves the balance above zero: funded means `> 0`, so a
  // top-up equal to the debt would land on exactly 0 and still be refused.
  const prefillUsd = Math.max(
    Math.ceil((owedCents + CENTS_PER_DOLLAR) / CENTS_PER_DOLLAR),
    BILLING_TOP_UP_MIN_USD,
  );
  if (prefillUsd > BILLING_TOP_UP_MAX_USD) return null;
  return { owedUsd: owedCents / CENTS_PER_DOLLAR, prefillUsd };
}

/** The credits-only decision for an unfunded read: buy, or nobody can. */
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

/**
 * The funding decision for one send, in rule order: no read is `unknown`, a
 * funded read is `funded`, an owner the viewer can't buy for is
 * `purchase_unavailable`, and anything else needs a purchase. The shortfall is
 * set only for the personal wallet; an organization's pool is not the
 * viewer's wallet.
 *
 * CAN-7502, Personal sends at 0 credits only (an organization's pool never
 * takes the allowance):
 *
 * | Model                     | allowance, under cap | cap reached              | no allowance    |
 * | ------------------------- | -------------------- | ------------------------ | --------------- |
 * | own key or gateway        | `funded`             | `own_key_limit_reached`  | buy (as above)  |
 * | credits, `providerApiKeys`| `needs_provider`     | buy                      | buy             |
 *
 * `needs_provider` is returned only when choosing a provider could fund the
 * send, so a provider list never loops back to a purchase.
 */
export function decideSendFunding(input: {
  readonly read: SendFundingRead | null;
  readonly wallet: SendFundingWallet | null;
  readonly send: {
    readonly modelId: string | null;
    readonly modelFunding?: SendFundingModelFunding;
  };
  /** The host's `providerApiKeys` capability. */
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

/**
 * No network: a Personal cloud target with a settled balance above 0. A stale
 * cache can pass a send the server then refuses; the 402 is the fallback.
 */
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

/** How long a `funded` answer for an organization's pool is trusted. */
export const SEND_FUNDING_MEMO_TTL_MS = 60_000;

const fundedMemo = new Map<string, number>();

/**
 * The memo key: account, auth generation and owner, so a new sign-in never
 * inherits the last account's answer.
 */
export function sendFundingMemoKey(input: {
  readonly accountKey: string;
  readonly authGeneration: number | string;
  readonly ownerId: string;
}): string {
  return `${input.accountKey}|${input.authGeneration}|${input.ownerId}`;
}

/**
 * Remember a read for `key`. Only a `funded` answer is memoized; an unfunded
 * or failed answer clears the entry so the next send reads again.
 */
export function rememberSendFunding(
  key: string,
  read: SendFundingRead | null,
  now: number = Date.now(),
): void {
  if (read?.funded === true)
    fundedMemo.set(key, now + SEND_FUNDING_MEMO_TTL_MS);
  else fundedMemo.delete(key);
}

/** A fresh memoized `funded` answer for `key`. */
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

/**
 * Forget memoized answers: one key (a 402 or a `credit.pool` event for that
 * owner), or every key whose prefix matches (an account change or sign-out).
 */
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
