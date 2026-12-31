import {
  COPILOT_VAULT_REFUSAL_CODES,
  copilotServiceRefusal,
  type CopilotServiceRefusalText,
} from '@canopy/desktop-shared/lib/copilot-vault-refusals';
import { MessageRefusedBeforeSaveError } from '../lib/message-refusal';
import { isRecord } from '../lib/type-guards';

export function copilotServiceRefusalOf(
  error: unknown,
): CopilotServiceRefusalText | undefined {
  if (!(error instanceof Error)) return undefined;
  const payload: unknown = Reflect.get(error, 'payload');
  return copilotServiceRefusal(
    isRecord(payload) ? payload.code : undefined,
    error.message,
  );
}

export async function readCopilotServiceRefusal(): Promise<
  CopilotServiceRefusalText | undefined
> {
  const { copilotConnectionStatus } = await import('./connection');
  return copilotConnectionStatus().then(
    () => undefined,
    copilotServiceRefusalOf,
  );
}

function refusedSend({
  message,
  repair,
}: CopilotServiceRefusalText): MessageRefusedBeforeSaveError {
  return new MessageRefusedBeforeSaveError(
    message,
    { title: message },
    COPILOT_VAULT_REFUSAL_CODES[repair],
  );
}

export async function assertCopilotServiceTakesSends(): Promise<void> {
  const refusal = await readCopilotServiceRefusal();
  if (refusal) throw refusedSend(refusal);
}

export function copilotSendRefusal(error: unknown): unknown {
  const refusal = copilotServiceRefusalOf(error);
  return refusal ? refusedSend(refusal) : error;
}
