import { setTimeout as delay } from 'node:timers/promises';
import {
  CanopyOperationError,
  defineRuntimeModule,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  hasCloudAccountCredential,
  isGuestCloudAccount,
  type CloudAccountRecord,
  type CloudAccountRequestRefusal,
  type CloudAccountRequestResult,
  type DaemonCloudAccountServices,
  type DaemonCloudEndpoint,
} from '@canopy/core-runtime/node/cloud-account/daemon';
import {
  CORE_MEMORY_ORG_FEEDBACK_OPERATION,
  CORE_MEMORY_ORG_FEEDBACK_QUERY_DEFINITIONS,
  CoreMemoryOrgFeedbackGetResultSchema,
  ORG_MEMORY_FEEDBACK_CLOUD_ATTEMPT_TIMEOUT_MS,
  ORG_MEMORY_FEEDBACK_CLOUD_MAX_RETRY_AFTER_MS,
  ORG_MEMORY_FEEDBACK_CLOUD_RETRY_WAITS_MS,
  type CanopyErrorKind,
  type CoreMemoryOrgFeedbackGetResult,
} from '@canopy/protocol/canopy-core';
import {
  normalizeMemorySearchOrganizationExternalIds,
  normalizeOrganizationExternalId,
} from '@canopy/protocol/canopy-server/account-snapshot';
import { isOrgTeamsLapsed } from '@canopy/protocol/canopy-server/org-billing-state-parsing';
import { MEMORY_SEARCH_CAPABILITY } from '@canopy/protocol/memory';
import { normalizeUuid } from '@canopy/protocol/workspace-owner';

/*
 * CAN-9910: `core.memory.orgFeedback.get` on core-daemon. Cloud only: a
 * read-only GET to Canopy Cloud's `/api/v1/<brandNamespace>/memory/feedback`
 * over the daemon's own Cloud account custody (CAN-6997), pinned to the
 * account main names (`expectedCloudAccountId`) and its credential generation.
 * Enforces the organization memory capability, eligible organization list,
 * and per-organization Teams billing gate both before and after the Cloud GET,
 * with main's bounded GET retry on transient network/502/503/504 failures.
 * A validated 401 (or a 401 echoing the bearer credential in its body or
 * request ID) may persist credential rejection in `daemon_vault_store`
 * through the existing `CloudAccountAuthority` writer (`requireValidated401`);
 * nothing else is written to local storage.
 */

export const ORG_MEMORY_FEEDBACK_TIMEOUT_MS =
  ORG_MEMORY_FEEDBACK_CLOUD_ATTEMPT_TIMEOUT_MS;
// Mirrors main's bounded Cloud read retry (canopy-cloud/client.ts &
// chat-transfer-cloud.ts): two retries on unreachable/timeout/502/503/504,
// honoring Retry-After up to 5 seconds. Shared with Electron main's route
// deadline through the protocol package.
const READ_RETRY_MS = ORG_MEMORY_FEEDBACK_CLOUD_RETRY_WAITS_MS;
const MAX_RETRY_AFTER_MS = ORG_MEMORY_FEEDBACK_CLOUD_MAX_RETRY_AFTER_MS;
const RETRYABLE = new WeakSet<CanopyOperationError>();
const retryable = (error: CanopyOperationError): CanopyOperationError => {
  RETRYABLE.add(error);
  return error;
};

export interface DaemonOrgMemoryFeedbackOptions {
  readonly cloudAccount: DaemonCloudAccountServices;
  readonly cloud: DaemonCloudEndpoint;
}

const MESSAGES: Partial<Record<CanopyErrorKind, string>> = {
  unauthenticated: 'Sign in to view organization memory feedback.',
  failed_precondition: 'The signed-in account changed. Try again.',
  permission_denied: 'This account cannot view organization memory feedback.',
  invalid_argument: 'Invalid organization memory feedback query.',
  capability_unavailable:
    'This cloud does not support organization memory feedback.',
  cancelled: 'The organization memory feedback lookup was cancelled.',
  internal: 'Organization memory feedback returned an unexpected response.',
};

function failure(
  kind: CanopyErrorKind,
  delayMs?: number,
): CanopyOperationError {
  const retry =
    kind === 'unavailable' ||
    kind === 'resource_exhausted' ||
    kind === 'cancelled';
  return new CanopyOperationError({
    kind,
    message:
      MESSAGES[kind] ??
      'Organization memory feedback in the cloud could not be reached.',
    retry: retry
      ? {
          kind: 'same_request',
          ...(delayMs !== undefined && { delayMs: Math.min(delayMs, 60_000) }),
        }
      : { kind: 'never' },
  });
}

function cancelledFailure(cause?: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'cancelled',
      message:
        MESSAGES.cancelled ??
        'The organization memory feedback lookup was cancelled.',
      retry: { kind: 'same_request' },
    },
    cause,
  );
}

const REFUSALS: Partial<
  Record<CloudAccountRequestRefusal['reason'], CanopyErrorKind>
> = {
  signed_out: 'unauthenticated',
  session_expired: 'unauthenticated',
  rejected: 'unauthenticated',
  inactive: 'capability_unavailable',
  no_cloud: 'capability_unavailable',
  stale: 'failed_precondition',
  account_mismatch: 'failed_precondition',
  audience: 'internal',
  path: 'internal',
  invalid_request: 'internal',
  invalid_response: 'internal',
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Mirrors main's `isOrgMemoryRequestAllowed` over the daemon's custody record:
 * non-empty non-guest credential, `memorySearch` capability, explicit org
 * membership in `memorySearchOrganizationExternalIds` (with legacy single-org
 * fallback), and per-org Teams billing not lapsed.
 */
function isOrgMemoryAllowedForRecord(
  record: CloudAccountRecord,
  normalizedOrg: string,
): boolean {
  if (!hasCloudAccountCredential(record) || isGuestCloudAccount(record)) {
    return false;
  }
  const rawCapabilities: unknown = record.entry['capabilities'];
  if (
    !Array.isArray(rawCapabilities) ||
    !rawCapabilities.includes(MEMORY_SEARCH_CAPABILITY)
  ) {
    return false;
  }
  const allowedOrgs = normalizeMemorySearchOrganizationExternalIds(
    record.entry['memorySearchOrganizationExternalIds'],
    record.entry['memorySearchOrganizationExternalId'],
  );
  if (!allowedOrgs.includes(normalizedOrg)) {
    return false;
  }
  return !isOrgTeamsLapsed(record.orgBillingStates, normalizedOrg);
}

function parseOrgMemoryFeedbackResponse(
  body: unknown,
): CoreMemoryOrgFeedbackGetResult {
  if (
    !isRecord(body) ||
    typeof body['canSubmit'] !== 'boolean' ||
    !('feedback' in body)
  ) {
    throw failure('internal');
  }
  const rawFeedback: unknown = body['feedback'];
  let candidateFeedback: unknown;
  if (rawFeedback === null) {
    candidateFeedback = null;
  } else if (isRecord(rawFeedback)) {
    candidateFeedback = {
      ...(rawFeedback['rating'] !== undefined && rawFeedback['rating'] !== null
        ? { rating: rawFeedback['rating'] }
        : {}),
      ...(rawFeedback['comment'] !== undefined &&
      rawFeedback['comment'] !== null
        ? { comment: rawFeedback['comment'] }
        : {}),
      createdAt: rawFeedback['createdAt'],
    };
  } else {
    throw failure('internal');
  }

  const parsed = CoreMemoryOrgFeedbackGetResultSchema.safeParse({
    feedback: candidateFeedback,
    canSubmit: body['canSubmit'],
  });
  if (!parsed.success) {
    throw failure('internal');
  }
  return parsed.data;
}

const UNAVAILABLE_FEEDBACK: CoreMemoryOrgFeedbackGetResult = {
  feedback: null,
  canSubmit: false,
};

export function createDaemonOrgMemoryFeedbackModule(
  options: DaemonOrgMemoryFeedbackOptions,
): RuntimeModule {
  const { cloudAccount, cloud } = options;
  let stopped = false;

  const queryHandler = async (
    params: {
      readonly organizationExternalId: string;
      readonly searchId: string;
      readonly factId: string;
    },
    context: CanopyHandlerContext,
  ): Promise<CoreMemoryOrgFeedbackGetResult> => {
    if (stopped) throw failure('unavailable');
    if (context.signal.aborted) throw cancelledFailure(context.signal.reason);

    const expectedAccountId = context.metadata.expectedCloudAccountId;
    if (!expectedAccountId) {
      throw failure('failed_precondition');
    }

    const normalizedOrg = normalizeOrganizationExternalId(
      params.organizationExternalId,
    );
    const normalizedSearchId = normalizeUuid(params.searchId);
    const normalizedFactId = normalizeUuid(params.factId);
    if (
      normalizedOrg === null ||
      normalizedSearchId === null ||
      normalizedFactId === null
    ) {
      throw failure('invalid_argument');
    }

    const query = new URLSearchParams({
      organizationExternalId: normalizedOrg,
      searchId: normalizedSearchId,
      factId: normalizedFactId,
    });
    const path = `/api/v1/${cloud.apiNamespace}/memory/feedback?${query.toString()}`;

    // Pin the credential generation read on the first attempt across all
    // retries so a lookup never retries under a replacement credential.
    let pinnedGeneration: number | undefined;

    const attempt = async (): Promise<CoreMemoryOrgFeedbackGetResult> => {
      if (stopped) throw failure('unavailable');
      if (context.signal.aborted) throw cancelledFailure(context.signal.reason);

      const auth = await cloudAccount.authority.read();
      if (context.signal.aborted) throw cancelledFailure(context.signal.reason);
      if (auth.kind === 'inactive') throw failure('capability_unavailable');
      if (auth.kind === 'unavailable') throw failure('unavailable');
      if (
        !hasCloudAccountCredential(auth.record) ||
        isGuestCloudAccount(auth.record) ||
        auth.sessionExpired ||
        auth.credentialRefused
      ) {
        throw failure('unauthenticated');
      }
      if (auth.record.accountId !== expectedAccountId) {
        throw failure('failed_precondition');
      }
      if (pinnedGeneration === undefined) {
        pinnedGeneration = auth.credentialGeneration;
      } else if (auth.credentialGeneration !== pinnedGeneration) {
        throw failure('failed_precondition');
      }

      if (!isOrgMemoryAllowedForRecord(auth.record, normalizedOrg)) {
        return UNAVAILABLE_FEEDBACK;
      }

      let reply: CloudAccountRequestResult;
      try {
        reply = await cloudAccount.requests.request({
          audience: {
            operation: CORE_MEMORY_ORG_FEEDBACK_OPERATION,
            key: context.requestId,
          },
          method: 'GET',
          path,
          signal: context.signal,
          expectedAccountId,
          expectedCredentialGeneration: pinnedGeneration,
          timeoutMs: ORG_MEMORY_FEEDBACK_TIMEOUT_MS,
          requireValidated401: true,
        });
      } catch (error) {
        if (context.signal.aborted) throw cancelledFailure(error);
        throw retryable(failure('unavailable'));
      }

      if (context.signal.aborted) throw cancelledFailure(context.signal.reason);
      if (reply.kind === 'refused') {
        if (reply.reason === 'unreachable') {
          throw retryable(failure('unavailable', reply.retryAfterMs));
        }
        throw failure(
          REFUSALS[reply.reason] ?? 'unavailable',
          reply.retryAfterMs,
        );
      }

      // Re-check custody after the HTTP reply: neither an account/generation
      // change nor an in-flight org revocation or billing lapse may disclose
      // another account's or revoked org's feedback.
      const after = await cloudAccount.authority.read();
      if (context.signal.aborted) throw cancelledFailure(context.signal.reason);
      if (after.kind === 'unavailable') {
        throw failure('unavailable');
      }
      if (
        after.kind !== 'ok' ||
        !hasCloudAccountCredential(after.record) ||
        isGuestCloudAccount(after.record) ||
        after.sessionExpired ||
        after.credentialRefused ||
        after.record.accountId !== expectedAccountId ||
        after.credentialGeneration !== pinnedGeneration
      ) {
        throw failure('failed_precondition');
      }
      if (!isOrgMemoryAllowedForRecord(after.record, normalizedOrg)) {
        return UNAVAILABLE_FEEDBACK;
      }

      const { status } = reply;
      if (status === 400) throw failure('invalid_argument');
      if (status === 401) throw failure('unavailable', reply.retryAfterMs);
      if (status === 403) throw failure('permission_denied');
      if (status === 404) throw failure('capability_unavailable');
      if (status === 429)
        throw failure('resource_exhausted', reply.retryAfterMs);
      if (status === 502 || status === 503 || status === 504) {
        throw retryable(failure('unavailable', reply.retryAfterMs));
      }
      if (status !== 200) throw failure('unavailable', reply.retryAfterMs);

      return parseOrgMemoryFeedbackResponse(reply.body);
    };

    for (const waitMs of READ_RETRY_MS) {
      try {
        return await attempt();
      } catch (error) {
        if (
          !(error instanceof CanopyOperationError) ||
          !RETRYABLE.has(error) ||
          stopped ||
          context.signal.aborted
        ) {
          throw error;
        }
        const retryAfter = error.payload.retry;
        const ms =
          retryAfter.kind !== 'never' && retryAfter.delayMs !== undefined
            ? Math.min(retryAfter.delayMs, MAX_RETRY_AFTER_MS)
            : waitMs;
        await delay(ms, undefined, { signal: context.signal }).catch(() => {
          throw context.signal.aborted
            ? cancelledFailure(context.signal.reason)
            : error;
        });
      }
    }
    return attempt();
  };

  return defineRuntimeModule({
    name: 'core.memory.orgFeedback',
    plane: 'core',
    services: [
      {
        name: 'core.memory.orgFeedback',
        plane: 'core',
        stop: {
          3: (): void => {
            stopped = true;
          },
        },
      },
    ],
    definitions: {
      queries: CORE_MEMORY_ORG_FEEDBACK_QUERY_DEFINITIONS,
      instructions: {},
      streams: {},
    },
    handlers: {
      queries: {
        'core.memory.orgFeedback.get': queryHandler,
      },
      instructions: {},
      streams: {},
    },
  });
}
