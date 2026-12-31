import {
  BOT_ORGANIZATION_LEFT_MESSAGE,
  BOT_ORGANIZATION_UNREAD_MESSAGE,
} from '@canopy/protocol/canopy-core';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { readCanopyCloudAccountWithStatus } from '../lib/canopy-cloud-account-store';

export async function assertBotOrganizationKnown(
  projectId: string | undefined,
  owner: WorkOwner | null | undefined,
): Promise<void> {
  if (
    projectId === undefined ||
    !isBotProjectId(projectId) ||
    owner?.kind !== 'organization'
  )
    return;
  const account = await readCanopyCloudAccountWithStatus();
  if (account.status !== 'ok' || !account.entry)
    throw new Error(BOT_ORGANIZATION_UNREAD_MESSAGE);
  const id = owner.organizationId.toLowerCase();
  if (!account.entry.organizations?.some((org) => org.id.toLowerCase() === id))
    throw new Error(BOT_ORGANIZATION_LEFT_MESSAGE);
}
