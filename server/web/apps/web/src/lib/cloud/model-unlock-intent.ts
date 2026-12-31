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

export interface PendingModelUnlock {
  readonly modelId?: string;
  readonly harness?: AgentExecutionHarness;
  readonly chatId?: string;
}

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
  readonly pending: PendingModelUnlock | null;
  readonly strippedUrl: string | null;
}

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
