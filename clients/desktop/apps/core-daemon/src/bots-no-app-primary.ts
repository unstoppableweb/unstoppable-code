import {
  BotRegistryError,
  readBotRegistryLoadState,
} from '@canopy/core-runtime/node/bots/registry-store';
import { PipelineHostUnavailableError } from '@canopy/core-runtime/node/pipeline';
import { isBotLive } from '@canopy/protocol/bot-liveness';
import type { BotId } from '@canopy/protocol/chat-targets';
import type { BotLocalHost } from './bots-no-app';

export async function ensurePrimaryWithoutApp(
  { core, local, check }: BotLocalHost,
  botId: BotId,
): Promise<void> {
  const { context } = local;
  if (!context || !local.chatHost?.()?.repository?.())
    throw new PipelineHostUnavailableError();
  await context.hold(async ({ snapshot, accountId }) => {
    const { record } = await readBotRegistryLoadState(core.store, botId, {
      readOnly: true,
    });
    check();
    if (!record || !isBotLive(record))
      throw new BotRegistryError('unknown_bot');
    const owner = record.ownerScope;
    if (
      owner?.kind === 'organization' &&
      (!accountId ||
        !snapshot.organizations.some((org) => org.id === owner.organizationId))
    )
      throw new BotRegistryError('unknown_bot');
    await core.completePrimary(botId);
  });
}
