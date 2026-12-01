'use server';

import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import type { ConsentActionState } from './consent-types';
import { CONSENT_PATH } from './consent-types';
import { requireConsentAccess } from '@/lib/oauth-server/consent-guard';
import {
  consentDecisionSchema,
  type ValidatedAuthorizationRequest,
} from '@/lib/oauth-server/authorization-contract';
import { externalAgentLabelSchema } from '@canopy/protocol/external-agents';
import {
  authorizationRequestContext,
  validateAuthorizationRequest,
} from '@/lib/oauth-server/authorization-request';
import {
  openConsentSnapshot,
  sameAuthorization,
} from '@/lib/oauth-server/consent-envelope';
import {
  approveAuthorization,
  denyAuthorizationLocation,
} from '@/lib/oauth-server/consent-approval';
import type { ConsentAccess } from '@/lib/oauth-server/consent-guard';
import { withServerActionLog } from '@/lib/observability/server-action';

const LOG_SCOPE = 'consent/actions';

type ConsentActionError = Exclude<ConsentActionState, { status: 'idle' }>;

type ValidatedSubmission =
  | { ok: true; access: ConsentAccess; request: ValidatedAuthorizationRequest }
  | { ok: false; state: ConsentActionError };

async function validateSubmission(
  formData: FormData,
  requestHeaders: Headers,
  currentPath: string,
  now: Date,
): Promise<ValidatedSubmission> {
  const access = await requireConsentAccess({ requestHeaders, currentPath });
  const snapshotToken = formData.get('snapshot');
  if (typeof snapshotToken !== 'string') {
    return { ok: false, state: { status: 'expired' } };
  }

  const snapshot = openConsentSnapshot(snapshotToken, now);
  if (
    snapshot === null ||
    snapshot.userExternalId !== access.user.externalId ||
    snapshot.sessionHash !== access.sessionHash
  ) {
    return { ok: false, state: { status: 'expired' } };
  }

  const validationContext = authorizationRequestContext(requestHeaders, now);
  const outcome = await validateAuthorizationRequest(
    new URLSearchParams(snapshot.query),
    access.identity,
    validationContext,
  );
  if (!outcome.ok) {
    if (outcome.delivery === 'redirect') {
      redirect(outcome.location);
    }
    if (outcome.delivery === 'page') {
      return {
        ok: false,
        state: { status: 'request_error', reason: outcome.reason },
      };
    }
    return {
      ok: false,
      state: {
        status: 'unavailable',
        retryAfterSeconds: outcome.retryAfterSeconds,
      },
    };
  }

  if (!sameAuthorization(snapshot, outcome.request)) {
    redirect(`${CONSENT_PATH}?${snapshot.query}`);
  }

  return { ok: true, access, request: outcome.request };
}

async function runApproveConsent(
  _previous: ConsentActionState,
  formData: FormData,
): Promise<ConsentActionState> {
  const requestHeaders = await headers();
  const currentPath = requestHeaders.get('x-canopy-pathname') ?? CONSENT_PATH;
  const now = new Date();
  const validation = await validateSubmission(
    formData,
    requestHeaders,
    currentPath,
    now,
  );
  if (!validation.ok) return validation.state;

  const decisionField = formData.get('decision');
  if (typeof decisionField !== 'string') {
    return { status: 'invalid_decision' };
  }

  let decisionValue: unknown;
  try {
    decisionValue = JSON.parse(decisionField);
  } catch {
    return { status: 'invalid_decision' };
  }
  const parsedDecision = consentDecisionSchema.safeParse(decisionValue);
  if (!parsedDecision.success) {
    return { status: 'invalid_decision' };
  }

  // A blank or missing field means no label.
  const labelField = formData.get('label');
  const trimmedLabel = typeof labelField === 'string' ? labelField.trim() : '';
  const parsedLabel = externalAgentLabelSchema.safeParse(
    trimmedLabel === '' ? null : trimmedLabel,
  );
  if (!parsedLabel.success) {
    return { status: 'invalid_decision' };
  }

  const result = await approveAuthorization({
    user: {
      id: validation.access.user.id,
      externalId: validation.access.user.externalId,
    },
    request: validation.request,
    decision: parsedDecision.data,
    label: parsedLabel.data,
    remoteControlEnabled: validation.access.remoteControlEnabled,
    now,
  });
  if (result.ok) redirect(result.location);
  if (result.error === 'invalid_policy') {
    return { status: 'invalid_policy' };
  }
  return { status: 'conflict' };
}

async function runCancelConsent(
  _previous: ConsentActionState,
  formData: FormData,
): Promise<ConsentActionState> {
  const requestHeaders = await headers();
  const currentPath = requestHeaders.get('x-canopy-pathname') ?? CONSENT_PATH;
  const now = new Date();
  const validation = await validateSubmission(
    formData,
    requestHeaders,
    currentPath,
    now,
  );
  if (!validation.ok) return validation.state;

  redirect(denyAuthorizationLocation(validation.request));
}

// `redirect()` is how both actions finish; `withServerActionLog` rethrows it
// untouched and only logs a genuine failure before it reaches Next.
export async function approveConsent(
  previous: ConsentActionState,
  formData: FormData,
): Promise<ConsentActionState> {
  return withServerActionLog(LOG_SCOPE, () =>
    runApproveConsent(previous, formData),
  );
}

export async function cancelConsent(
  previous: ConsentActionState,
  formData: FormData,
): Promise<ConsentActionState> {
  return withServerActionLog(LOG_SCOPE, () =>
    runCancelConsent(previous, formData),
  );
}
