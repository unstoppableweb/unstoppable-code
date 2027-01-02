import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import { BotHomeUnavailableError } from '@canopy/core-runtime/node/bots/bot-home';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { ipcShowsRawErrorDetail } from '../ipc/app-error-policy';
import { ipcErrorChain } from '../ipc/error-chain';

const FACT = /^[\w.:-]{1,80}$/;

export const NOT_SENT_MESSAGE =
  'Something went wrong before your message was sent, so nothing was sent. Try again.';

const read = (value: unknown, key: string): unknown => {
  try {
    return typeof value === 'object' && value !== null
      ? Reflect.get(value, key)
      : undefined;
  } catch {
    return undefined;
  }
};

const fact = (value: unknown): string | undefined =>
  typeof value === 'string' && FACT.test(value) ? value : undefined;

export function sendFailureFacts(error: unknown): {
  readonly name: string;
  readonly code?: string;
} {
  const chain = [...ipcErrorChain(error)].reverse();
  const coded = chain
    .map((value) => ({
      value,
      code:
        fact(read(value, 'code')) ??
        fact(read(read(value, 'payload'), 'code')) ??
        fact(read(read(value, 'payload'), 'kind')),
    }))
    .find(({ code }) => code !== undefined);
  const name = fact(read(coded?.value ?? chain[0], 'name')) ?? 'Error';
  return { name, ...(coded?.code && { code: coded.code }) };
}

export const leavesSendUnknown = (error: unknown): boolean =>
  ipcErrorChain(error).some(
    (value) => value instanceof CanopyOutcomeUnknownError,
  );

export function notSentReason(error: unknown): string {
  const message = error instanceof Error ? error.message.trim() : '';
  return message &&
    (error instanceof CanopyOperationError ||
      error instanceof BotHomeUnavailableError ||
      ipcShowsRawErrorDetail())
    ? message
    : NOT_SENT_MESSAGE;
}
