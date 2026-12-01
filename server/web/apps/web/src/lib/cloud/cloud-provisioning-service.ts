import { prisma } from '@/lib/prisma';
import { CoreApiError, getCoreFacade } from '@/lib/agentic-core/core-facade';
import { loggerFor } from '@/lib/logger';
import { CloudNotFoundError } from './cloud-errors';
import {
  completeCloudProvisioningLocked,
  lockCloudWorkspace,
} from './cloud-lifecycle-service';
import { parseCloudProvisioningClaim } from './cloud-provisioning-claim';

/** Record returned identities even after purge, before retiring their claims. */
export async function recordCloudProvisioningSession(
  chatId: number,
  coreAgentSessionId: string,
  token: string,
): Promise<void> {
  await prisma.$transaction(async (tx): Promise<void> => {
    const initial = await tx.cloudChat.findUnique({
      where: { id: chatId },
      select: { workspaceId: true },
    });
    if (!initial) throw new CloudNotFoundError('chat not found');
    await lockCloudWorkspace(tx, initial.workspaceId);
    const row = await tx.cloudChat.findUnique({ where: { id: chatId } });
    if (!row) throw new CloudNotFoundError('chat not found');
    if (
      row.coreAgentSessionId &&
      row.coreAgentSessionId !== coreAgentSessionId
    ) {
      await tx.cloudChatCoreSession.upsert({
        where: { chatId_coreAgentSessionId: { chatId, coreAgentSessionId } },
        create: { chatId, coreAgentSessionId, supersededAt: new Date() },
        update: {},
      });
    } else {
      await tx.cloudChat.update({
        where: { id: chatId },
        data: { coreAgentSessionId },
      });
    }
    await completeCloudProvisioningLocked(tx, row.workspaceId, token, true);
  });
}

/** A tombstone proves neither billing settlement nor completed cleanup. Retire
 * only claims for recorded, settled identities whose chats cannot be restored;
 * the purge worker still requires the deletion endpoint's completion proof.
 */
async function recoverDeletedProvisioningSession(
  chatId: number,
  coreAgentSessionId: string,
  token: string,
): Promise<void> {
  await prisma.$transaction(async (tx): Promise<void> => {
    const initial = await tx.cloudChat.findUnique({
      where: { id: chatId },
      select: { workspaceId: true },
    });
    if (!initial) throw new CloudNotFoundError('chat not found');
    await lockCloudWorkspace(tx, initial.workspaceId);
    const chat = await tx.cloudChat.findUnique({ where: { id: chatId } });
    if (!chat || chat.purgedAt === null)
      throw new Error('Deleted provisioning session requires a purged chat');
    const current = chat.coreAgentSessionId === coreAgentSessionId;
    const session = current
      ? chat
      : await tx.cloudChatCoreSession.findUnique({
          where: { chatId_coreAgentSessionId: { chatId, coreAgentSessionId } },
        });
    if (!session || session.usageSettledAt === null)
      throw new Error('Deleted provisioning session lacks billing settlement');
    await completeCloudProvisioningLocked(tx, chat.workspaceId, token, true);
  });
}

/** Read-only Core lookups retry the queue committed BEFORE dispatch. A lookup
 * failure (including 404) never invents absence or releases an in-flight mint
 * here. The claims whose lookup Core answered with a typed session not-found
 * are reported (`notFound`), so a caller with its own proof that no start can
 * still land (a worktree chat's purge past its quiet window, REG-3022 R77) may
 * settle them; every other caller ignores the report.
 */
export async function reconcileCloudSessionProvisioning(
  workspace: {
    id: number;
    coreProvisioningClaims: readonly string[];
    account: { coreContextAccountId: string };
  },
  signal: AbortSignal,
): Promise<{ readonly notFound: readonly string[] }> {
  const notFound: string[] = [];
  const visited = new Set<string>();
  for (const token of workspace.coreProvisioningClaims) {
    const claim = parseCloudProvisioningClaim(token);
    if (claim?.kind !== 'session') continue;
    const identity = JSON.stringify([claim.chatId, claim.key]);
    if (visited.has(identity)) continue;
    if (visited.size >= 25) break;
    visited.add(identity);
    signal.throwIfAborted();
    try {
      const recovered =
        await getCoreFacade().findAgentSessionByClientIdempotencyKey(
          workspace.account.coreContextAccountId,
          claim.key,
          { signal },
        );
      if (recovered.deleted) {
        await recoverDeletedProvisioningSession(
          claim.chatId,
          recovered.id,
          token,
        );
      } else {
        await recordCloudProvisioningSession(claim.chatId, recovered.id, token);
      }
    } catch (error) {
      if (
        error instanceof CoreApiError &&
        error.status === 404 &&
        error.code === 'AGENT_SESSION_NOT_FOUND'
      ) {
        notFound.push(token);
      }
      loggerFor('cloud-provisioning').warn(
        'queued provisioning recovery deferred',
        {
          workspaceId: workspace.id,
          chatId: claim.chatId,
          clientIdempotencyKey: claim.key,
          error: error instanceof Error ? error.message : String(error),
        },
      );
    }
  }
  return { notFound };
}
