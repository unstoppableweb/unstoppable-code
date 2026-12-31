import {
  W5AuthorityUnreachableError,
  W5RecordOverloadedError,
  w5UnreadableMessage,
  type W5NamedUnreadableError,
} from '@canopy/core-runtime/node/w5/file-store';
import { classifyError } from '@canopy/protocol/app-errors';

export function workspaceConfigUnavailable<RefusalError extends Error>(
  unserved: W5NamedUnreadableError | undefined,
  fallbackMessage: string,
  refusal: (
    message: string,
    cause: W5NamedUnreadableError | undefined,
  ) => RefusalError,
): RefusalError {
  const error = refusal(
    w5UnreadableMessage(fallbackMessage, unserved, 'read'),
    unserved,
  );
  return unserved instanceof W5AuthorityUnreachableError ||
    unserved instanceof W5RecordOverloadedError
    ? classifyError(error, 'external.service_unavailable')
    : error;
}
