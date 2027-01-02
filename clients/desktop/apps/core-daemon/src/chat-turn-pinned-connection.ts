import { CanopyOperationError } from '@canopy/core-runtime';
import {
  CORE_CHAT_PINNED_RESUME_BUSY_MESSAGE,
  CORE_CHAT_RESUME_ACCOUNT_UNKNOWN_MESSAGE,
  pinnedResumeRefusalNamed,
  type CoreChatPinnedResumeRefusal,
  type WorkerAgentTurnCredentialAttestation,
  type WorkerAgentTurnCredentialRoute,
  type WorkerAgentTurnLaunch,
} from '@canopy/protocol/canopy-core';

export interface PinnedConnection {
  readonly requiredAccountProxyConnectionId?: string;
  readonly expectedAccount?: string;
}

type Lease = WorkerAgentTurnCredentialAttestation['lease'];
type Routing = NonNullable<WorkerAgentTurnLaunch['routing']>;

export function pinnedConnectionOf({
  requiredAccountProxyConnectionId,
  expectedAccount,
}: PinnedConnection): PinnedConnection {
  return {
    ...(requiredAccountProxyConnectionId !== undefined && {
      requiredAccountProxyConnectionId,
    }),
    ...(expectedAccount !== undefined && { expectedAccount }),
  };
}

export const runsOnlyHere = ({
  requiredAccountProxyConnectionId,
  expectedAccount,
}: PinnedConnection): boolean =>
  requiredAccountProxyConnectionId !== undefined ||
  expectedAccount !== undefined;

export function pinnedRouteRefusal(
  { requiredAccountProxyConnectionId }: PinnedConnection,
  route: WorkerAgentTurnCredentialRoute,
  ownLogin: boolean,
): CoreChatPinnedResumeRefusal | undefined {
  if (
    requiredAccountProxyConnectionId === undefined ||
    route === 'accountProxy'
  )
    return undefined;
  if (route === 'aiCredits') return 'billing_pinned_connection_ai_credits';
  return ownLogin
    ? 'billing_pinned_connection_own_login'
    : 'billing_pinned_connection_unavailable';
}

export function pinnedAgentRefusal(
  { requiredAccountProxyConnectionId }: PinnedConnection,
  provider: unknown,
): CoreChatPinnedResumeRefusal | undefined {
  return requiredAccountProxyConnectionId === undefined ||
    provider === undefined ||
    provider === 'claude'
    ? undefined
    : 'billing_pinned_connection_unserved';
}

export function pinnedLeaseRefusal(
  reason: string,
): CoreChatPinnedResumeRefusal {
  return (
    pinnedResumeRefusalNamed(reason) ?? 'billing_pinned_connection_unavailable'
  );
}

export function isPersonsPinnedChoice(reason: string): boolean {
  const refusal = pinnedResumeRefusalNamed(reason);
  return (
    refusal !== undefined && refusal !== 'billing_pinned_connection_unavailable'
  );
}

export function leaseNamesConnection(
  {
    binding,
    lease,
    claudeRouting,
  }: Pick<
    WorkerAgentTurnCredentialAttestation,
    'binding' | 'lease' | 'claudeRouting'
  >,
  { requiredAccountProxyConnectionId }: PinnedConnection,
): boolean {
  return (
    claudeRouting?.accountProxyConnectionId === undefined &&
    lease?.accountProxyConnectionId === requiredAccountProxyConnectionId &&
    (requiredAccountProxyConnectionId === undefined ||
      (binding.provider === 'claude' && binding.route === 'accountProxy'))
  );
}

export function launchKeepsLeasedConnection(
  launch: Pick<WorkerAgentTurnLaunch, 'billing'> | undefined,
  lease: Lease,
): boolean {
  const leased = lease?.accountProxyConnectionId;
  return (
    leased === undefined ||
    launch?.billing.requiredAccountProxyConnectionId === leased
  );
}

export function withLeasedConnection(routing: Routing, lease: Lease): Routing {
  const accountProxyConnectionId = lease?.accountProxyConnectionId;
  return accountProxyConnectionId === undefined
    ? routing
    : { ...routing, accountProxyConnectionId };
}

export function resumeAccountUnnamed(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    message: CORE_CHAT_RESUME_ACCOUNT_UNKNOWN_MESSAGE,
    details: { reason: 'resume_account_unnamed' },
    retry: { kind: 'never' },
  });
}

export function pinnedResumeQueueUnserved(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: CORE_CHAT_PINNED_RESUME_BUSY_MESSAGE,
    details: { reason: 'pinned_resume_queue_unserved' },
    retry: { kind: 'never' },
  });
}
