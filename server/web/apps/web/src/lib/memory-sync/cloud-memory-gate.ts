import 'server-only';
import { getOwnedChat } from '@/lib/cloud/cloud-service';
import type { WebCoreSession } from '@/lib/web-core/connections';
import {
  cloudReadAdmission,
  trustedCloudReadAdmission,
} from './cloud-read-context';
import {
  isEncryptionConfigured,
  type EncryptionEnv,
} from '@/lib/crypto/envelope-encryption';
import { buildBrowserUserFeatureFlagContext } from '@/lib/feature-flags/context';
import { serverOnlyVariation } from '@/lib/feature-flags/server';
import { SERVER_ONLY_FEATURE_FLAGS } from '@/lib/feature-flags/server-only';
import { prisma } from '@/lib/prisma';
import { refuse } from '@/lib/web-core/operations';
import {
  resolveCloudMemoryScope,
  type CloudMemoryAdmission,
  type CloudMemoryDecision,
} from './cloud-memory-policy';

export type CloudMemorySwitch = 'reads' | 'writes' | 'delivery';
const SWITCHES = {
  reads: SERVER_ONLY_FEATURE_FLAGS.cloudAgentMemory.key,
  writes: SERVER_ONLY_FEATURE_FLAGS.cloudAgentMemoryWrites.key,
  delivery: SERVER_ONLY_FEATURE_FLAGS.cloudAgentMemoryDelivery.key,
};

/** No cached verdict: caller supplies fresh, server-owned admission for every use. */
export async function resolveCloudMemoryGate(
  operation: CloudMemorySwitch,
  admission: CloudMemoryAdmission,
  env?: EncryptionEnv,
): Promise<CloudMemoryDecision> {
  try {
    if (!isEncryptionConfigured(env) || admission.chatKind === 'unknown')
      return { kind: 'none', reason: 'disabled' };
    const user = await prisma.user.findUnique({
      where: { id: admission.ownerUserId },
    });
    if (user === null || user.isAnonymous || user.status !== 'ACTIVE')
      return { kind: 'none', reason: 'identity' };
    // Existing per-account LD targeting is the allowlist. Rules may qualify
    // normal and code independently, including both engines in either kind.
    const accountContext = await buildBrowserUserFeatureFlagContext(user);
    if (
      !('kind' in accountContext) ||
      accountContext.kind !== 'user' ||
      typeof accountContext.key !== 'string'
    )
      return { kind: 'none', reason: 'policy-unavailable' };
    const context = {
      ...accountContext,
      kind: 'user',
      key: accountContext.key,
      cloudMemoryChatKind: admission.chatKind,
    };
    if (!(await serverOnlyVariation(SWITCHES[operation], context)))
      return { kind: 'none', reason: 'disabled' };
    return await resolveCloudMemoryScope(admission);
  } catch {
    return { kind: 'none', reason: 'policy-unavailable' };
  }
}

/** Availability and execution share the same uncached, fail-closed policy. */
export async function cloudMemoryOperationAvailable(
  session: WebCoreSession,
  operation: CloudMemorySwitch,
): Promise<boolean> {
  if (session.auth.kind !== 'agent-chat') return false;
  try {
    const chat = await getOwnedChat(session.user.id, session.auth.chatId);
    if (chat === null) return false;
    const admit =
      operation === 'reads' ? trustedCloudReadAdmission : cloudReadAdmission;
    const admission = await admit(session, {
      workspaceId: chat.workspaceId,
      worktreeId: chat.taskId ?? chat.chatId,
      chatId: chat.chatId,
    });
    if (admission.ownerUserId !== session.user.id) return false;
    const decision = await resolveCloudMemoryGate(operation, admission);
    return decision.kind === 'allowed' && decision.scopes.length > 0;
  } catch {
    return false;
  }
}

/**
 * CAN-5640's required active-session hook: on every flag/consent change,
 * turn, restore, retry and child creation, fence generation before removing
 * provider/bridge context, memory files, snapshots and cached delivery copies.
 * Always replace the old delivery, including when only some scopes changed.
 * Withdrawal must cover all sibling sessions. Failure leaves the fence held;
 * only a newly qualified, clean generation may be resumed by the host.
 */
export async function reconcileCloudMemoryDelivery(input: {
  admission: CloudMemoryAdmission;
  fenceGeneration: () => Promise<void>;
  withdrawMemory: () => Promise<void>;
}): Promise<CloudMemoryDecision> {
  try {
    await input.fenceGeneration();
    await input.withdrawMemory();
  } catch {
    throw refuse(
      'unavailable',
      'Cloud memory withdrawal could not be completed.',
    );
  }
  return resolveCloudMemoryGate('delivery', input.admission);
}
