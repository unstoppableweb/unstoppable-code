import { CanopyClientError, toCanopyClientError } from '@canopy/core-client';
import {
  CanopyOperationError,
  translateCanopyHandlerError,
} from '@canopy/core-runtime';
import { CORE_INSTRUCTION_DEFINITIONS } from '@canopy/protocol/canopy-core';

const SEND = 'core.chat.message.send';

export function asTheAppReceives(
  operation: string,
  error: unknown,
): CanopyClientError {
  const { payload } = toCanopyClientError(error);
  return new CanopyClientError(
    operation === SEND
      ? translateCanopyHandlerError(
          CORE_INSTRUCTION_DEFINITIONS[SEND],
          new CanopyOperationError(payload),
        ).payload
      : payload,
  );
}
