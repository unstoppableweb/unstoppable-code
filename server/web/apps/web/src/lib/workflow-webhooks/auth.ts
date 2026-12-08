// ---------------------------------------------------------------------------
// Workflow token checks. A workflow token is a personal webhook token whose
// purpose is `workflow`: it belongs to one binding, may start runs of that
// binding and read the runs it started, and nothing else. A message token is
// refused here as an invalid token, as a workflow token is at the message
// endpoints. Every check reads live:
//   1. the token exists, isn't revoked and is a workflow token (401);
//   2. for a start, both webhook flags are on for its account and this
//      deployment has a workflow worker (403 `not_available`); a status read
//      stays available with the gate off, so accepted work can settle;
//   3. an active, personal account (403 `account_inactive`);
//   4. for a start, its computer is still paired for agents (409).
// ---------------------------------------------------------------------------

import 'server-only';
import {
  WORKFLOW_WEBHOOK_ERROR_STATUS,
  WORKFLOW_WEBHOOK_UNAVAILABLE_MESSAGE,
  type WorkflowWebhookInputFieldError,
  type WorkflowWebhookPublicErrorCode,
} from '@canopy/protocol/workflow-webhooks';
import { evaluateWebhookToken } from '@/lib/messaging-channels/webhook/tokens';
import {
  hashWebhookToken,
  isWebhookTokenShape,
} from '@/lib/messaging-channels/webhook/token-secrets';
import { flagUserOfToken, type WorkflowWebhookGate } from './gate';
import type { WorkflowTokenRow, WorkflowWebhookStore } from './store';

/** An answer the route serializes as is. */
export interface WorkflowWebhookApiResponse {
  readonly status: number;
  readonly body: Record<string, unknown>;
  readonly headers?: Record<string, string>;
}

export function apiError(
  code: WorkflowWebhookPublicErrorCode,
  message: string,
  extra: {
    readonly headers?: Record<string, string>;
    readonly fields?: readonly WorkflowWebhookInputFieldError[];
  } = {},
): WorkflowWebhookApiResponse {
  return {
    status: WORKFLOW_WEBHOOK_ERROR_STATUS[code],
    body: {
      error: {
        code,
        message,
        ...(extra.fields === undefined ? {} : { fields: extra.fields }),
      },
    },
    ...(extra.headers === undefined ? {} : { headers: extra.headers }),
  };
}

export const INVALID_WORKFLOW_TOKEN = apiError(
  'invalid_token',
  'The token is missing, unknown, revoked or not a workflow token.',
);

export const NOT_AVAILABLE = apiError(
  'not_available',
  WORKFLOW_WEBHOOK_UNAVAILABLE_MESSAGE,
);

/** Whether the bearer could be a workflow token, before any lookup. */
export function isWorkflowBearerShape(bearer: string | null): bearer is string {
  return bearer !== null && isWebhookTokenShape(bearer);
}

export async function loadWorkflowToken(
  store: WorkflowWebhookStore,
  bearer: string,
): Promise<WorkflowTokenRow | null> {
  return store.loadTokenByHash(hashWebhookToken(bearer));
}

/** The live checks for one workflow token. */
export async function authorizeWorkflowToken(
  token: WorkflowTokenRow | null,
  gate: WorkflowWebhookGate,
  options: { readonly requireComputer: boolean },
): Promise<
  | { readonly ok: true; readonly token: WorkflowTokenRow }
  | { readonly ok: false; readonly response: WorkflowWebhookApiResponse }
> {
  if (
    token === null ||
    token.revokedAt !== null ||
    token.purpose !== 'workflow' ||
    token.workflowBindingId === null
  )
    return { ok: false, response: INVALID_WORKFLOW_TOKEN };
  // A start needs the gate; a status read doesn't, so turning the feature
  // off blocks new work but leaves accepted work readable while it settles.
  const gated = options.requireComputer;
  if (gated && !gate.isDeploymentReady())
    return { ok: false, response: NOT_AVAILABLE };
  const evaluation = await evaluateWebhookToken(token, {
    isGateOnFor: () =>
      gated ? gate.isOnFor(flagUserOfToken(token)) : Promise.resolve(true),
  });
  if (evaluation.ok) return { ok: true, token };
  switch (evaluation.reason) {
    case 'not_linked':
      return { ok: false, response: INVALID_WORKFLOW_TOKEN };
    case 'not_enabled':
    case 'client_disabled':
      return { ok: false, response: NOT_AVAILABLE };
    case 'account_inactive':
      return {
        ok: false,
        response: apiError(
          'account_inactive',
          "This account can't run workflows.",
        ),
      };
    case 'connection_invalid':
    case 'connection_revoked':
    case 'connection_expired':
    case 'connection_paused':
    case 'desktop_unpaired':
      if (!options.requireComputer) return { ok: true, token };
      return {
        ok: false,
        response: apiError(
          'computer_unavailable',
          "This binding's computer is no longer set up for agents.",
        ),
      };
  }
}
