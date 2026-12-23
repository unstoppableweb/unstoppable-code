import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import {
  APP_ADVISOR_BOT_ID,
  BOT_PRIMARY_SCOPE_ID,
  projectIdForBotId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import type { BotRecord } from '@canopy/protocol/canopy-core';
import { isAgentDaemonHostingRequired } from '@canopy/core-runtime/node/agent/hosting';
import { writeFileAtomically } from '../lib/atomic-file';
import {
  createWorkEntry,
  probeWorkEntryRegistryInstalled,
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

/**
 * The Bot's record while the Bots experiment is on: a live custom Bot, or the
 * default Bot (BOTS-20, owner decisions D15 and N1), else null.
 */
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

/**
 * Admission checks plus the Bots gate before every write. A custom Bot's
 * admission already refuses while Bots are off; the default Bot's does not,
 * so its Primary is never written once Bots turn off mid-way.
 */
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
  // Chat state imports Bot discovery; defer this edge to break that cycle.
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

async function provision(
  botId: BotId,
  options: { createFirstTask: boolean },
  admission: BotEffectAdmission,
): Promise<number | null> {
  // The default Bot's Tasks are the Orchestrator's existing Work Entries
  // (D15): its Primary is repaired here, and it never gets a first Task.
  if (botId === APP_ADVISOR_BOT_ID && options.createFirstTask) return null;

  const incomplete = (): null => {
    if (options.createFirstTask)
      throw new DiscoveryError('not_found', 'Bot was not found.');
    return null;
  };

  const store = getBotRegistryStore();
  const initial = await readCurrentBot(store, botId);
  if (initial === null) return incomplete();

  // Chat state imports Bot discovery; defer this edge to break that cycle.
  const { getAdmittedChatStateService } =
    await import('../services/chat-state-service');
  const chatState = getAdmittedChatStateService();
  // No main chat state means the daemon hosts chats, unless only one chat
  // writer row has moved. Then neither side may write the tab: refuse
  // before the registry write instead of reporting a Primary with no tab.
  if (!chatState && !isAgentDaemonHostingRequired())
    assertChatStateConstructionAllowed();
  const projectId = projectIdForBotId(botId);
  const primaryChatId = initial.primaryChatId ?? randomUUID();
  const primaryRevision =
    initial.primaryChatId === null
      ? initial.primaryRevision + 1
      : initial.primaryRevision;

  if (initial.primaryChatId === null || !chatState) {
    // When the daemon owns chats, even an already named Primary needs
    // its tab checked. Replay the exact assignment, including after a
    // crash between the registry and chat commits or a custom Bot create.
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
  // The daemon acknowledged only after reading and reconciling all roles
  // in its transaction. The registry still names that exact Primary above.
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

/**
 * Creation's step: the registry-named Primary tab, its role mirror and the
 * Bot's first Task. Each export passes its own literal option, because main's
 * bundle reaches this one only through a dynamic import. Rollup does not count
 * that call, so a caller-supplied option was folded to the repair path's
 * `false` and the first Task was dropped from the built app.
 */
export async function provisionBotPrimary(
  botId: BotId,
  admission: BotEffectAdmission = captureLocalBotEffectAdmission(),
): Promise<void> {
  await queueProvision(botId, { createFirstTask: true }, admission);
}

/**
 * Repairs a Bot's Primary chat without creating or changing its Tasks. For
 * the default Bot this creates the Orchestrator's Primary once, while Bots
 * are on (BOTS-20); its Work Entries, chats, watchers and automations are
 * never read or written here.
 */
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
    .catch((error: unknown): never => {
      for (const revision of revisions) {
        if (byRevision.get(revision) === ready) byRevision.delete(revision);
      }
      throw error;
    });
  for (const revision of revisions) byRevision.set(revision, ready);
  return ready;
}
