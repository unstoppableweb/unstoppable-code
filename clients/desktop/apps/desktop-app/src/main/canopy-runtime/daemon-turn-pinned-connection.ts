import type {
  CoreChatPinnedResumeRefusal,
  WorkerAgentTurnCredentialBinding,
} from '@canopy/protocol/canopy-core';
import type * as PinnedUsageResumeModule from '../services/pinned-usage-resume';
import type {
  TurnCredentialChatContext,
  TurnCredentialRouteLease,
} from './daemon-turn-credentials';

const UNAVAILABLE = 'billing_pinned_connection_unavailable';

export class TurnPinnedConnectionError extends Error {
  constructor(readonly reason: CoreChatPinnedResumeRefusal) {
    super('This turn cannot run on the connection it has to stay on.');
    this.name = 'TurnPinnedConnectionError';
  }
}

export type PinnedConnectionRefusal = (
  binding: WorkerAgentTurnCredentialBinding,
  model: string | undefined,
  chat: TurnCredentialChatContext,
  connectionId: string,
) => Promise<CoreChatPinnedResumeRefusal | undefined>;

export async function pinnedConnectionRefusal(
  { provider, scope }: WorkerAgentTurnCredentialBinding,
  model: string | undefined,
  chat: TurnCredentialChatContext,
  connectionId: string,
  resume?: Pick<
    typeof PinnedUsageResumeModule,
    'pinnedResumeRefusal' | 'pinnedResumeRefusalCode'
  >,
): Promise<CoreChatPinnedResumeRefusal | undefined> {
  const { pinnedResumeRefusal, pinnedResumeRefusalCode } =
    resume ?? (await import('../services/pinned-usage-resume'));
  const refusal = await pinnedResumeRefusal(
    {
      projectId: scope.workspaceId,
      worktreeId: scope.worktreeId,
      chatId: scope.chatId,
      providerType: provider,
      model,
      aiCreditsRouting: chat.chatRouting,
      ...(chat.subscriptionBillingOverride === true && {
        subscriptionBillingOverride: true,
      }),
    },
    connectionId,
  );
  return refusal === undefined ? undefined : pinnedResumeRefusalCode(refusal);
}

export async function assertPinnedConnection(
  refusalOf: PinnedConnectionRefusal | undefined,
  binding: WorkerAgentTurnCredentialBinding,
  model: string | undefined,
  chat: TurnCredentialChatContext,
): Promise<void> {
  const connectionId = chat.requiredAccountProxyConnectionId;
  if (connectionId === undefined) return;
  if (binding.provider !== 'claude')
    throw new TurnPinnedConnectionError('billing_pinned_connection_unserved');
  const refusal =
    refusalOf === undefined || binding.route !== 'accountProxy'
      ? UNAVAILABLE
      : await refusalOf(binding, model, chat, connectionId);
  if (refusal !== undefined) throw new TurnPinnedConnectionError(refusal);
}

export function assertLeasedConnection(
  lease: TurnCredentialRouteLease,
  { requiredAccountProxyConnectionId }: TurnCredentialChatContext,
): void {
  if (
    requiredAccountProxyConnectionId === undefined ||
    lease.accountProxyConnectionId === requiredAccountProxyConnectionId
  )
    return;
  lease.release();
  throw new TurnPinnedConnectionError(UNAVAILABLE);
}
