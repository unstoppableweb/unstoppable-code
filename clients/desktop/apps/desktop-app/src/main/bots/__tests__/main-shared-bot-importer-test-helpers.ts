import { createFilePendingImportStore } from '@canopy/core-runtime/node/bots/registry-store';
import type {
  PendingImportStore,
  SharedBotImporter,
} from '@canopy/core-runtime/node/bots/share/inspect-import';
import { checkSharedBotDocumentInstallable } from '@canopy/pipeline-interop/shared-bot-installable';
import { APP_ADVISOR_BOT_ID, type BotId } from '@canopy/protocol/chat-targets';
import type { SharedBotSource } from '@canopy/protocol/bots/share-desktop';
import { readPersonCredential } from '../../canopy-cloud/person-credential';
import { reportShareHandoffEvent } from '../../canopy-cloud/share-handoff-events';
import { withCanopyCloudAccountFence } from '../../lib/canopy-cloud-account-store';
import { writeStoreFileDurably } from '../../lib/durable-store-write';
import { getBotImportsPendingFilePath } from '../../lib/paths';
import {
  getBotSettingsStore,
  readBotSettingsForArchive,
} from '../bot-settings';
import { isBotsExperimentEnabled } from '../gate';
import { sharedBotCloudId } from '../share/import-shared-bot';
import {
  createSharedBotRoutine,
  currentPersonAccount,
  fetchSharedBot,
  installSharedBotPlugins,
  resolveSharedBotPluginsCacheOnly,
  sharedWorkflowStores,
} from '../share/main-bot-share-import';
import { readVisibleBots } from '../visibility';
import {
  createSharedBotImporter,
  type SharedBotImportDependencies,
} from './shared-bot-importer-test-helpers';

const reportInstalled: SharedBotImportDependencies['reportInstalled'] = async ({
  source,
  audience,
  account,
}) => {
  const credential = await readPersonCredential();
  if (credential === null || credential.account !== account) return;
  await reportShareHandoffEvent(
    {
      entity: 'bot',
      externalId: sharedBotCloudId(source),
      eventType: 'INSTALLED',
      audience,
    },
    credential.context,
  );
};

const pendingImports = createFilePendingImportStore({
  filePath: getBotImportsPendingFilePath,
  writeAtomically: writeStoreFileDurably,
}) satisfies PendingImportStore;

async function botResumable(botId: BotId): Promise<boolean> {
  return (await readVisibleBots()).some(
    (bot) => bot.botId === botId && bot.archive === undefined,
  );
}

export async function listInstalledFrom(): Promise<
  Array<{ botId: BotId; source: SharedBotSource; archived: boolean }>
> {
  const copies: Array<{
    botId: BotId;
    source: SharedBotSource;
    archived: boolean;
  }> = [];
  for (const bot of await readVisibleBots()) {
    if (bot.kind !== 'custom' || bot.botId === APP_ADVISOR_BOT_ID) continue;
    const { installedFrom } = await readBotSettingsForArchive(bot.botId, {
      strictRead: true,
      strictProvenance: true,
    });
    if (installedFrom !== null)
      copies.push({
        botId: bot.botId,
        source: installedFrom.source,
        archived: bot.archive !== undefined,
      });
  }
  return copies;
}

export function createMainSharedBotImporter(
  person: Pick<
    SharedBotImportDependencies,
    'createBot' | 'readInstructions' | 'saveInstructions' | 'flushInstructions'
  >,
): SharedBotImporter {
  return createSharedBotImporter({
    isEnabled: isBotsExperimentEnabled,
    currentAccount: currentPersonAccount,
    withAccountFence: withCanopyCloudAccountFence,
    pendingImports,
    botResumable,
    fetch: fetchSharedBot,
    checkInstallable: checkSharedBotDocumentInstallable,
    listInstalledFrom,
    ...person,
    updateSettings: (botId, patch) =>
      getBotSettingsStore().update(botId, patch, { durable: true }),
    createRoutine: createSharedBotRoutine,
    workflowRoutines: sharedWorkflowStores,
    reportInstalled,
    now: () => new Date(),
    resolvePlugins: resolveSharedBotPluginsCacheOnly,
    recordSharedRefs: async (refs) =>
      (await import('../../plugins/plugin-service')).recordSharedPluginRefs(
        refs,
      ),
    installPlugins: installSharedBotPlugins,
  });
}
