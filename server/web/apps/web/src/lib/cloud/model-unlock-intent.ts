// ---------------------------------------------------------------------------
// The model a visitor reached for while it was locked, and how it survives the
// way to unlocking it.
//
// Isomorphic and free of React: the composer, the sign-in prompt and the chat
// page all read the same mapping and the same return-path shape from here.
// ---------------------------------------------------------------------------

import {
  isBillingIntentIdentifier,
  isBillingWebReturnPath,
} from '@canopy/protocol/billing';
import type {
  AgentExecutionHarness,
  ModelLibraryAccess,
} from '@canopy/protocol/models';
import { CHAT_PAGE } from '@/lib/account-api-contracts';
import { chatRoutePath } from '@/lib/chat-route';

/** The model, and the chat it was picked in; no chat means New Task. */
export interface PendingModelUnlock {
  readonly modelId?: string;
  readonly harness?: AgentExecutionHarness;
  readonly chatId?: string;
}

/**
 * What a locked row does when it is activated:
 *
 * - `sign_in`: sign in, refresh, apply the pending model.
 * - `sign_in_then_purchase`: sign in, refresh, open checkout only if the
 *   account that comes back still needs it.
 * - `purchase`: open checkout in place.
 */
export type ModelLibraryRecoveryAction =
  | 'sign_in'
  | 'sign_in_then_purchase'
  | 'purchase';

export function modelLibraryRecoveryAction(
  access: ModelLibraryAccess | undefined,
): ModelLibraryRecoveryAction | null {
  switch (access) {
    case 'needs_sign_in':
      return 'sign_in';
    case 'needs_sign_in_then_purchase':
      return 'sign_in_then_purchase';
    case 'needs_purchase':
      return 'purchase';
    case 'unlocked':
    case undefined:
      return null;
  }
}

const MODEL_PARAM = 'unlockModel';
const CHAT_PARAM = 'unlockChat';
const HARNESS_PARAM = 'unlockHarness';

function isUnlockHarness(value: string): value is AgentExecutionHarness {
  return (
    value === 'claude' ||
    value === 'codex' ||
    value === 'cursor' ||
    value === 'opencode' ||
    value === 'copilot'
  );
}

/**
 * Where sign-in returns to so the pending model can be applied: the chat it
 * was picked in, by its route id (New Task when there is none), carrying the
 * model and chat as query parameters. `undefined` when an id is not one this
 * build would read back, in which case sign-in falls back to its default
 * destination and nothing is applied.
 */
export function buildModelUnlockReturnPath(
  pending: PendingModelUnlock,
  chatRouteId?: string,
): string | undefined {
  const { modelId, chatId, harness } = pending;
  if (
    harness !== undefined &&
    (modelId === undefined || !isUnlockHarness(harness))
  ) {
    return undefined;
  }
  if (modelId !== undefined && !isBillingIntentIdentifier(modelId)) {
    return undefined;
  }
  if (chatId !== undefined && !isBillingIntentIdentifier(chatId)) {
    return undefined;
  }
  const params = new URLSearchParams();
  if (modelId !== undefined) params.set(MODEL_PARAM, modelId);
  if (chatId !== undefined) params.set(CHAT_PARAM, chatId);
  if (harness !== undefined) params.set(HARNESS_PARAM, harness);
  const base =
    chatRouteId === undefined ? CHAT_PAGE : chatRoutePath(chatRouteId);
  const query = params.toString();
  const path = query.length > 0 ? `${base}?${query}` : base;
  return isBillingWebReturnPath(path) ? path : undefined;
}

export interface TakenModelUnlockReturn {
  /** The pending model, or `null` when the URL carried none it could read. */
  readonly pending: PendingModelUnlock | null;
  /** The URL without the parameters, or `null` when it carried neither. */
  readonly strippedUrl: string | null;
}

/**
 * Read the pending model back out of a return URL. A repeated or malformed
 * parameter reads as no intent. The URL only ever names what to try: whether
 * the model may be used is decided by the access read that follows.
 */
export function takeModelUnlockReturn(href: string): TakenModelUnlockReturn {
  const url = new URL(href);
  const { searchParams } = url;
  if (
    !searchParams.has(MODEL_PARAM) &&
    !searchParams.has(CHAT_PARAM) &&
    !searchParams.has(HARNESS_PARAM)
  ) {
    return { pending: null, strippedUrl: null };
  }
  const models = searchParams.getAll(MODEL_PARAM);
  const chats = searchParams.getAll(CHAT_PARAM);
  const harnesses = searchParams.getAll(HARNESS_PARAM);
  searchParams.delete(MODEL_PARAM);
  searchParams.delete(CHAT_PARAM);
  searchParams.delete(HARNESS_PARAM);
  const strippedUrl = `${url.pathname}${url.search}${url.hash}`;
  const [modelId] = models;
  const [chatId] = chats;
  const [harness] = harnesses;
  if (
    models.length !== 1 ||
    chats.length > 1 ||
    harnesses.length > 1 ||
    (harness !== undefined && !isUnlockHarness(harness)) ||
    !isBillingIntentIdentifier(modelId) ||
    (chatId !== undefined && !isBillingIntentIdentifier(chatId))
  ) {
    return { pending: null, strippedUrl };
  }
  return {
    pending: {
      modelId,
      ...(chatId === undefined ? {} : { chatId }),
      ...(harness === undefined ? {} : { harness }),
    },
    strippedUrl,
  };
}
