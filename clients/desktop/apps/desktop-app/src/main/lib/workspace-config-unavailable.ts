import {
  W5AuthorityUnreachableError,
  W5RecordOverloadedError,
  w5UnreadableMessage,
  type W5NamedUnreadableError,
} from '@canopy/core-runtime/node/w5/file-store';
import { classifyError } from '@canopy/protocol/app-errors';

/**
 * The refusal of work that needs a project's settings when their read was
 * unreadable (CAN-7900). An unreadable read returns a default multi-repo
 * config, which must never be taken for the project's type. The refusal keeps
 * the store's named reason as its cause and uses that reason's read copy; an
 * unreachable or busy store presents as a retryable service failure.
 */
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
  // Only these pass on their own. An unserved class, or an unnamed read (a
  // malformed manifest or a local read error), stays until someone fixes it,
  // so it is deliberately not presented as worth retrying.
  return unserved instanceof W5AuthorityUnreachableError ||
    unserved instanceof W5RecordOverloadedError
    ? classifyError(error, 'external.service_unavailable')
    : error;
}
