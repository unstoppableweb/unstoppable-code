'use client';

import {
  parseBillingTopUpIntent,
  type BillingTopUpIntent,
} from '@canopy/protocol/billing';

/** Every query key a top-up intent may carry; all are removed once read. */
const TOP_UP_INTENT_PARAMS: readonly string[] = [
  'topUp',
  'amountUsd',
  'reason',
  'source',
  'modelId',
  'chatId',
  'requestId',
  'webReturnPath',
];

export interface TakenBillingTopUpIntent {
  /** The intent, or `null` when the link carried none or a malformed one. */
  readonly intent: BillingTopUpIntent | null;
  /** The URL without the intent, or `null` when there was nothing to remove. */
  readonly strippedUrl: string | null;
}

/**
 * Read a top-up intent out of a URL and say what the URL is without it.
 *
 * The intent keys are removed whenever the link claims one (`topUp` present),
 * valid or not: a malformed or repeated parameter opens nothing, and leaving
 * it in the bar would only have the next reload try it again. Every other
 * parameter, and the hash, is kept.
 */
export function takeBillingTopUpIntent(href: string): TakenBillingTopUpIntent {
  const url = new URL(href);
  if (!url.searchParams.has('topUp')) {
    return { intent: null, strippedUrl: null };
  }
  const intent = parseBillingTopUpIntent(url.searchParams);
  for (const key of TOP_UP_INTENT_PARAMS) url.searchParams.delete(key);
  return { intent, strippedUrl: `${url.pathname}${url.search}${url.hash}` };
}
