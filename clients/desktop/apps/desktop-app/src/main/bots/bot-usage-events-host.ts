/**
 * Electron main's wiring for anonymous Bot usage events (CAN-10679): reads
 * the Bot registry and settings read-only, keeps the inventory's last-sent
 * UTC day in `userData`, and follows registry changes and the PostHog
 * capture gate. See `bot-usage-events.ts` for the privacy contract.
 */
import { app } from 'electron';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { captureDesktopPostHogEvent } from '@canopy/desktop-instrumentation/node';
import type { BotRecord } from '@canopy/protocol/canopy-core';
import { APP_ADVISOR_BOT_ID, isBotId } from '@canopy/protocol/chat-targets';
import { writeFileAtomically } from '../lib/atomic-file';
import { subscribeDaemonBotEvents } from '../lib/daemon-bots-route';
import {
  getPostHogOperationCaptureState,
  subscribePostHogOperationCaptureChanges,
} from '../lib/posthog-operation-capture-gate';
import { getWorkspaceScopingContext } from '../lib/workspace-context-service';
import {
  readBotSettingsForArchive,
  type BotSettingsFile,
} from './bot-settings';
import {
  createBotUsageEvents,
  setActiveBotUsageEvents,
  type BotUsageDayRead,
} from './bot-usage-events';
import { getLabsExperimentsService } from '../services/labs-experiments-runtime';
import { isBotsExperimentEnabled } from './gate';
import { getBotRegistryStore, readBotRegistryLoadState } from './store-runtime';

const DAY_FILE_NAME = 'bot-usage-analytics-last-sent.json';
const INVENTORY_CHECK_MS = 60 * 60 * 1000;

function captureEnabled(): boolean {
  return getPostHogOperationCaptureState()?.enabled === true;
}

function dayFilePath(): string {
  return path.join(app.getPath('userData'), DAY_FILE_NAME);
}

async function readDay(): Promise<BotUsageDayRead> {
  let text: string;
  try {
    text = await readFile(dayFilePath(), 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
      return { kind: 'missing' };
    throw error;
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      'version' in parsed &&
      parsed.version === 1 &&
      'lastSentUtcDate' in parsed &&
      typeof parsed.lastSentUtcDate === 'string' &&
      /^\d{4}-\d{2}-\d{2}$/.test(parsed.lastSentUtcDate)
    )
      return { kind: 'day', day: parsed.lastSentUtcDate };
  } catch {
    // A damaged marker is rewritten by the next inventory.
  }
  return { kind: 'corrupt' };
}

async function writeDay(day: string): Promise<void> {
  const target = dayFilePath();
  await mkdir(path.dirname(target), { recursive: true });
  await writeFileAtomically(
    target,
    JSON.stringify({ version: 1, lastSentUtcDate: day }),
  );
}

function isRegistryReadable(status: string): boolean {
  return status === 'loaded' || status === 'healthy-absent';
}

/**
 * Starts following registry changes and the capture gate. The first
 * registry run only records a baseline, so nothing that happened before
 * this launch is reported as a change.
 */
export function startBotUsageEvents(): () => void {
  let disposed = false;
  const created = createBotUsageEvents({
    capture: (event, properties): void => {
      // A pass still running at quit sends nothing.
      if (!disposed) captureDesktopPostHogEvent(event, properties);
    },
    captureEnabled,
    botsEnabled: isBotsExperimentEnabled,
    readRegistry: async (): Promise<readonly BotRecord[] | null> => {
      const store = getBotRegistryStore();
      const read = (): Promise<{ status: string }> =>
        readBotRegistryLoadState(store, APP_ADVISOR_BOT_ID, { readOnly: true });
      // An unreadable file reads as the default Bot alone: never diff that.
      if (!isRegistryReadable((await read()).status)) return null;
      const records = store.snapshot();
      return isRegistryReadable((await read()).status) ? records : null;
    },
    readSettings: async (botId: string): Promise<BotSettingsFile> => {
      if (!isBotId(botId)) throw new Error('Not a Bot id');
      return readBotSettingsForArchive(botId, { strictRead: true });
    },
    workspaceContext: getWorkspaceScopingContext,
    dayStore: { read: readDay, write: writeDay },
    now: Date.now,
    appVersion: app.getVersion(),
  });
  setActiveBotUsageEvents(created);
  const active = (): boolean => captureEnabled() && isBotsExperimentEnabled();
  let wasActive = active();
  // Capture or the Bots experiment turning on starts a fresh baseline; off
  // forgets what was seen.
  const follow = (): void => {
    const now = active();
    if (now && !wasActive) {
      void created.rebaseline();
      void created.maybeSendInventory();
    }
    if (!now) created.clear();
    wasActive = now;
  };
  void created.rebaseline();
  void created.maybeSendInventory();
  const stopRegistry = subscribeDaemonBotEvents((event): void => {
    if (event.kind === 'registry_changed') void created.reconcile();
  });
  const stopCapture = subscribePostHogOperationCaptureChanges(follow);
  const stopLabs = getLabsExperimentsService().onSnapshotChanged(follow);
  const timer = setInterval(() => {
    void created.maybeSendInventory();
  }, INVENTORY_CHECK_MS);
  timer.unref();
  return (): void => {
    disposed = true;
    clearInterval(timer);
    stopLabs();
    stopCapture();
    stopRegistry();
    setActiveBotUsageEvents(undefined, created);
  };
}
