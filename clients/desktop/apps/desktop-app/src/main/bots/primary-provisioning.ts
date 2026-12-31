import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import {
  APP_ADVISOR_BOT_ID,
  BOT_PRIMARY_SCOPE_ID,
  projectIdForBotId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import type { BotRecord } from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '@canopy/core-runtime';
import { isAgentDaemonHostingRequired } from '@canopy/core-runtime/node/agent/hosting';
import { writeFileAtomically } from '../lib/atomic-file';
import {
  createWorkEntry,
  notifyWorkEntryListChanged,
  probeWorkEntryRegistryInstalled,
  workEntryRegistryExists,
} from '../lib/cowork-work-entries';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { getBotFirstTaskRecordFilePath } from '../lib/paths';
import { isErrnoException } from '../lib/type-guards';
import { validateId } from '../lib/validation';
import { DiscoveryError } from '../project-discovery/errors';
import { assertChatStateConstructionAllowed } from '../services/chat-state-construction-gate';
import {
  admitBotEffect,
  captureLocalBotEffectAdmission,
  type BotEffectAdmission,
} from './bot-effect-admission';
import { isBotsExperimentEnabled } from './gate';
import { writeBotPrimary } from './primary-writer';
import { getBotRegistryStore, type BotRegistryStore } from './store-runtime';

const provisioningByBot = new Map<BotId, Promise<number | null>>();
const readyByBotRevision = new Map<BotId, Map<number, Promise<void>>>();
const chatReadyWithoutTask = new Map<BotId, number>();

function queueProvisioning(
  botId: BotId,
  operation: () => Promise<number | null>,
): Promise<number | null> {
  const previous = provisioningByBot.get(botId) ?? Promise.resolve();
  const run = previous.catch((): void => undefined).then(operation);
  let settled = Promise.resolve<number | null>(null);
  settled = run.finally((): void => {
    if (provisioningByBot.get(botId) === settled)
      provisioningByBot.delete(botId);
  });
  provisioningByBot.set(botId, settled);
  return settled;
}

async function readCurrentBot(
  store: BotRegistryStore,
  botId: BotId,
): Promise<BotRecord | null> {
  if (!isBotsExperimentEnabled()) return null;
  await store.load();
  if (!isBotsExperimentEnabled()) return null;
  const record = store
    .snapshot()
    .find((candidate) => candidate.botId === botId);
  if (record === undefined || record.deletedAt !== null) return null;
  return record.kind === (botId === APP_ADVISOR_BOT_ID ? 'default' : 'custom')
    ? record
    : null;
}

function gated(assertCurrent: () => true): () => true {
  return (): true => {
    assertCurrent();
    if (!isBotsExperimentEnabled())
      throw new DiscoveryError('not_found', 'Bot was not found.');
    return true;
  };
}

function hasCurrentPrimary(
  record: BotRecord | null,
  primaryRevision: number,
  primaryChatId: string,
): record is BotRecord {
  return (
    record !== null &&
    record.primaryRevision === primaryRevision &&
    record.primaryChatId === primaryChatId
  );
}

async function readyPrimaryRevision(
  store: BotRegistryStore,
  botId: BotId,
): Promise<number | null> {
  const record = await readCurrentBot(store, botId);
  if (record === null || record.primaryChatId === null) return null;
  const { getChatStateService } =
    await import('../services/chat-state-service');
  const { tabs } = await getChatStateService().getCompatibilityTabs({
    projectId: projectIdForBotId(botId),
    worktreeId: BOT_PRIMARY_SCOPE_ID,
  });
  if (!isBotsExperimentEnabled()) return null;
  const currentRecord = await readCurrentBot(store, botId);
  if (
    !hasCurrentPrimary(
      currentRecord,
      record.primaryRevision,
      record.primaryChatId,
    )
  )
    return null;
  const currentPrimaryExists = tabs.some(
    (tab) =>
      tab.id === currentRecord.primaryChatId &&
      tab.kind !== 'file' &&
      tab.role === 'primary',
  );
  const anotherPrimaryExists = tabs.some(
    (tab) => tab.id !== currentRecord.primaryChatId && tab.role === 'primary',
  );
  return currentPrimaryExists && !anotherPrimaryExists
    ? currentRecord.primaryRevision
    : null;
}

async function wasFirstTaskCommitted(projectId: string): Promise<boolean> {
  try {
    if (await workEntryRegistryExists(projectId)) return true;
    await stat(getBotFirstTaskRecordFilePath(projectId));
    return true;
  } catch {
    return false;
  }
}

async function provision(
  botId: BotId,
  options: { createFirstTask: boolean },
  admission: BotEffectAdmission,
): Promise<number | null> {
  if (botId === APP_ADVISOR_BOT_ID && options.createFirstTask) return null;

  const incomplete = (): null => {
    if (options.createFirstTask)
      throw new DiscoveryError('not_found', 'Bot was not found.');
    return null;
  };

  const store = getBotRegistryStore();
  const initial = await readCurrentBot(store, botId);
  if (initial === null) return incomplete();

  const { getAdmittedChatStateService } =
    await import('../services/chat-state-service');
  const chatState = getAdmittedChatStateService();
  if (!chatState && !isAgentDaemonHostingRequired())
    assertChatStateConstructionAllowed();
  const projectId = projectIdForBotId(botId);
  const primaryChatId = initial.primaryChatId ?? randomUUID();
  const primaryRevision =
    initial.primaryChatId === null
      ? initial.primaryRevision + 1
      : initial.primaryRevision;

  if (initial.primaryChatId === null || !chatState) {
    const assignment = admission.withBot(botId, {
      chatId: initial.primaryChatId,
      revision: initial.primaryRevision,
    });
    const assigned = await admitBotEffect(assignment, (assertCurrent) =>
      writeBotPrimary(
        botId,
        primaryRevision - 1,
        primaryChatId,
        gated(assertCurrent),
      ),
    );
    if (!hasCurrentPrimary(assigned, primaryRevision, primaryChatId))
      return incomplete();
  }

  const beforeEnsure = await readCurrentBot(store, botId);
  if (!hasCurrentPrimary(beforeEnsure, primaryRevision, primaryChatId))
    return incomplete();
  const primaryAdmission = admission.withBot(botId, {
    chatId: primaryChatId,
    revision: primaryRevision,
  });
  if (chatState) {
    const scope = { projectId, worktreeId: BOT_PRIMARY_SCOPE_ID };
    await admitBotEffect(primaryAdmission, (assertCurrent) =>
      chatState.ensurePrimaryTab(scope, primaryChatId, gated(assertCurrent)),
    );

    const beforeReadTabs = await readCurrentBot(store, botId);
    if (!hasCurrentPrimary(beforeReadTabs, primaryRevision, primaryChatId))
      return incomplete();
    const { tabs } = await chatState.getCompatibilityTabs(scope);
    for (const tab of tabs) {
      if (tab.id === primaryChatId || tab.role !== 'primary') continue;
      const beforeClear = await readCurrentBot(store, botId);
      if (!hasCurrentPrimary(beforeClear, primaryRevision, primaryChatId))
        return incomplete();
      await admitBotEffect(primaryAdmission, (assertCurrent) =>
        chatState.clearPrimaryRole(scope, tab.id, gated(assertCurrent)),
      );
    }

    if (!options.createFirstTask) return readyPrimaryRevision(store, botId);
  }
  if (!chatState) {
    if (botId === APP_ADVISOR_BOT_ID) return primaryRevision;
    if (!(await wasFirstTaskCommitted(projectId))) {
      chatReadyWithoutTask.set(botId, primaryRevision);
      return null;
    }
    chatReadyWithoutTask.delete(botId);
    notifyWorkEntryListChanged(projectId);
    return primaryRevision;
  }
  if (!options.createFirstTask) return primaryRevision;
  primaryAdmission.assertCurrent();
  const recordPath = getBotFirstTaskRecordFilePath(projectId);
  let recordExists = false;
  try {
    await stat(recordPath);
    recordExists = true;
  } catch (error) {
    if (!isErrnoException(error) || error.code !== 'ENOENT') throw error;
  }
  primaryAdmission.assertCurrent();
  if (recordExists) {
    const installed = await probeWorkEntryRegistryInstalled(projectId);
    await admitBotEffect(primaryAdmission, () => {
      if (!installed)
        logMainProcessWarn(
          'Bot Work Entry registry is missing after the first Task committed.',
          { botId, projectId },
        );
    });
    return primaryRevision;
  }
  const taskId = `task-${botId.slice('bot_'.length)}`;
  validateId(taskId, 'work entry id');
  await admitBotEffect(primaryAdmission, (assertCurrent) =>
    createWorkEntry(projectId, {
      id: taskId,
      createdAt: new Date().toISOString(),
      firstTask: true,
      assertCanCommit: assertCurrent,
      botAdmission: primaryAdmission,
    }),
  );
  await admitBotEffect(primaryAdmission, (assertCurrent) =>
    writeFileAtomically(recordPath, '', {
      durable: true,
      beforeInstall: () => {
        assertCurrent();
        return Promise.resolve();
      },
    }),
  );
  return primaryRevision;
}

function queueProvision(
  botId: BotId,
  options: { createFirstTask: boolean },
  admission: BotEffectAdmission,
): Promise<number | null> {
  return queueProvisioning(botId, () =>
    admitBotEffect(admission, () => provision(botId, options, admission)),
  );
}

export async function provisionBotPrimary(
  botId: BotId,
  admission: BotEffectAdmission = captureLocalBotEffectAdmission(),
): Promise<void> {
  await queueProvision(botId, { createFirstTask: true }, admission);
}

function isRefusal(error: unknown): boolean {
  if (error instanceof DiscoveryError) return true;
  return (
    error instanceof CanopyOperationError &&
    (error.payload.kind === 'not_found' || error.payload.kind === 'conflict')
  );
}

async function openReadyChatAnyway(
  checked: BotRecord,
  admission: BotEffectAdmission,
  error: unknown,
): Promise<void> {
  const { botId, primaryChatId, primaryRevision } = checked;
  if (chatReadyWithoutTask.get(botId) !== primaryRevision || isRefusal(error))
    throw error;
  await readCurrentBot(getBotRegistryStore(), botId);
  const same = { chatId: primaryChatId, revision: primaryRevision };
  await admitBotEffect(admission.withBot(botId, same), () => {
    logMainProcessWarn(
      "A Bot's chat opened without another check; its first Task is still missing.",
      {
        botId,
        error: error instanceof Error ? error.message : String(error),
      },
    );
  });
}

export async function ensureBotPrimaryReady(
  botId: BotId,
  admission: BotEffectAdmission,
): Promise<void> {
  if (!isBotsExperimentEnabled()) return;
  const store = getBotRegistryStore();
  const current = await readCurrentBot(store, botId);
  if (current === null) return;

  let byRevision = readyByBotRevision.get(botId);
  if (byRevision === undefined) {
    byRevision = new Map<number, Promise<void>>();
    readyByBotRevision.set(botId, byRevision);
  }
  const cached = byRevision.get(current.primaryRevision);
  if (cached !== undefined) return cached;

  const revisions = [current.primaryRevision];
  if (current.primaryChatId === null)
    revisions.push(current.primaryRevision + 1);
  let ready = Promise.resolve();
  ready = admitBotEffect(admission, () =>
    queueProvision(botId, { createFirstTask: false }, admission),
  )
    .then((provisionedRevision): void => {
      for (const revision of revisions) {
        if (byRevision.get(revision) === ready) byRevision.delete(revision);
      }
      if (provisionedRevision !== null)
        byRevision.set(provisionedRevision, ready);
    })
    .catch(async (error: unknown): Promise<void> => {
      try {
        await openReadyChatAnyway(current, admission, error);
      } finally {
        for (const revision of revisions) {
          if (byRevision.get(revision) === ready) byRevision.delete(revision);
        }
      }
    });
  for (const revision of revisions) byRevision.set(revision, ready);
  return ready;
}
