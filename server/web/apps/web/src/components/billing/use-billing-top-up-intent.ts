'use client';

import {
  parseBillingTopUpIntent,
  type BillingTopUpIntent,
} from '@canopy/protocol/billing';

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
  readonly intent: BillingTopUpIntent | null;
  readonly strippedUrl: string | null;
}

export function takeBillingTopUpIntent(href: string): TakenBillingTopUpIntent {
  const url = new URL(href);
  if (!url.searchParams.has('topUp')) {
    return { intent: null, strippedUrl: null };
  }
  const intent = parseBillingTopUpIntent(url.searchParams);
  for (const key of TOP_UP_INTENT_PARAMS) url.searchParams.delete(key);
  return { intent, strippedUrl: `${url.pathname}${url.search}${url.hash}` };
}
