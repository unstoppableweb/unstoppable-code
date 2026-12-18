import { app } from 'electron';
import {
  createCoreFeedbackHandlers,
  type CoreFeedbackHandlers,
  type CoreFeedbackHost,
} from '@canopy/core-runtime/feedback';
import { AI_CREDITS_WORK_OWNER_HEADER } from '@canopy/protocol/llm-gateway';
import { serializeWorkspaceContext } from '@canopy/protocol/workspace-context';
import { isGuestAccount } from '@canopy/desktop-shared/lib/guest-account';
import {
  CanopyCloudClientError,
  requestCanopyCloudJson,
} from '../canopy-cloud/client';
import { isCanopyCloudOffInLocalOnlyBuild } from '../canopy-cloud/config';
import { loadCanopyCloudAccount } from '../lib/canopy-cloud-account-store';
import { resolveAiCreditsScopeOwner } from '../agents/work-owner';
import { submitOrgMemoryFeedback } from '../memory/memory-client';
import {
  amendQueuedTurnFeedback,
  enqueueTurnFeedback,
  readTurnFeedbackOutbox,
  removeQueuedTurnFeedback,
  removeQueuedTurnFeedbackBatch,
} from '../feedback/turn-feedback-outbox';
import { RENDERER_RELAY_LIMITS } from './renderer-relay/relay';

/*
 * Serves `core.feedback.*` (CAN-4171 B3a) over Electron main's Canopy Cloud
 * client, account store, outbox file and memory client. One handler set serves
 * every caller, so the outbox flush stays single-flight.
 */

const TURN_FEEDBACK_TIMEOUT_MS = 10_000;

/**
 * Whether a failed call keeps the rating queued. Queue on signed out, cloud not
 * configured, offline, and an HTTP 401: a rotated key answers 401, and dropping
 * it would lose every rating made after the rotation. Drop any other 4xx except
 * 429: the payload will never be accepted.
 */
function retryable(error: unknown): boolean {
  if (!(error instanceof CanopyCloudClientError)) return true;
  switch (error.code) {
    case 'missing-api-key':
    case 'cloud-not-configured':
    case 'network-error':
      return true;
    case 'http-error': {
      const status = error.status;
      if (status === undefined || status === 401 || status === 429) return true;
      return status < 400 || status >= 500;
    }
    default:
      return false;
  }
}

/**
 * The real signed-in account a queued rating binds to. A minted guest stays
 * unbound: its id becomes the user's on sign-in and the guest row is then
 * deleted, so a bound entry could never flush (the rate-as-guest flow).
 */
async function accountId(): Promise<string | undefined> {
  try {
    const entry = await loadCanopyCloudAccount();
    return entry === null || isGuestAccount(entry)
      ? undefined
      : entry.account?.id;
  } catch {
    return undefined;
  }
}

function desktopFeedbackHost(): CoreFeedbackHost {
  return {
    localOnly: isCanopyCloudOffInLocalOnlyBuild,
    appVersion: () => {
      try {
        const version = app.getVersion();
        return version.length > 0 ? version : undefined;
      } catch {
        // `app` is unavailable outside a live Electron main process.
        return undefined;
      }
    },
    accountId,
    workOwner: async (turn) => {
      if (turn.projectId === undefined) return undefined;
      try {
        const owner = await resolveAiCreditsScopeOwner({
          kind: 'work',
          projectId: turn.projectId,
          worktreeId: turn.worktreeId,
          chatId: turn.clientChatId,
        });
        return owner === undefined
          ? undefined
          : serializeWorkspaceContext(owner);
      } catch {
        return undefined;
      }
    },
    cloud: (path, init) =>
      requestCanopyCloudJson<unknown>(path, {
        method: init.method,
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        timeoutMs: TURN_FEEDBACK_TIMEOUT_MS,
        ...(init.signal === undefined ? {} : { signal: init.signal }),
        ...(init.workOwner === undefined
          ? {}
          : { headers: { [AI_CREDITS_WORK_OWNER_HEADER]: init.workOwner } }),
      }),
    retryable,
    gone: (error) =>
      error instanceof CanopyCloudClientError &&
      error.code === 'http-error' &&
      error.status === 404,
    outbox: {
      read: readTurnFeedbackOutbox,
      enqueue: enqueueTurnFeedback,
      amend: amendQueuedTurnFeedback,
      remove: removeQueuedTurnFeedback,
      removeBatch: removeQueuedTurnFeedbackBatch,
    },
    // The main window's relay carries the list to the renderer.
    listReplyBytes: RENDERER_RELAY_LIMITS.maxReplyBytes,
    submitMemoryFeedback: submitOrgMemoryFeedback,
  };
}

let handlers: CoreFeedbackHandlers | null = null;
const desktopHandlers = (): CoreFeedbackHandlers =>
  (handlers ??= createCoreFeedbackHandlers(desktopFeedbackHost()));

export function createCoreFeedbackAdapter(): Pick<
  CoreFeedbackHandlers,
  'queries' | 'instructions'
> {
  // Each operation is named here, where the backend-surface census finds it.
  return {
    queries: {
      'core.feedback.turn.list': (params, context) =>
        desktopHandlers().queries['core.feedback.turn.list'](params, context),
    },
    instructions: {
      'core.feedback.turn.rate': (params, context) =>
        desktopHandlers().instructions['core.feedback.turn.rate'](
          params,
          context,
        ),
      'core.feedback.turn.update': (params, context) =>
        desktopHandlers().instructions['core.feedback.turn.update'](
          params,
          context,
        ),
      'core.feedback.turn.delete': (params, context) =>
        desktopHandlers().instructions['core.feedback.turn.delete'](
          params,
          context,
        ),
      'core.feedback.submit': (params, context) =>
        desktopHandlers().instructions['core.feedback.submit'](params, context),
    },
  };
}

/** Uploads the queued ratings the signed-in account may send. */
export function flushCoreFeedbackOutbox(): Promise<void> {
  return desktopHandlers().flush();
}
