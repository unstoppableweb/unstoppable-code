// The desktop supplies wake events, the native connector reader and the
// existing single-writer trigger ledger. Only core-daemon plans searches,
// joins polls, applies cooldown, and commits the cursor and status.
import type {
  BotGmailAnswer,
  BotGmailCommand,
  BotGmailPage,
  BotGmailTask,
} from '@canopy/protocol/canopy-core';
import type { GmailTriggerStatus } from '@canopy/protocol/bots/gmail-trigger-status';
import { APP_ADVISOR_PROJECT_ID } from '@canopy/protocol/chat-targets';
import { whenProviderUsageLockStarted } from '../agents/provider-usage-lock';
import { whenQuotaSettled } from '../agents/ai-credits-quota-state';
import { logMainProcessWarn } from '../lib/main-process-logging';
import type { GmailReadInput, GmailReadOutcome } from './gmail-trigger-reader';
import type { BotTriggerDeliveryResult } from './bot-trigger-delivery';
import { isBotsExperimentEnabled } from './gate';

type Reader = (
  input: Omit<GmailReadInput, 'workOwner'>,
) => Promise<GmailReadOutcome>;
const read: Reader = async (input) => {
  const [{ readGmailTriggerMail }, { resolveHelperWorkOwner }] =
    await Promise.all([
      import('./gmail-trigger-reader'),
      import('../ollama/helper-invocation'),
    ]);
  const workOwner = await resolveHelperWorkOwner({
    workspaceId: APP_ADVISOR_PROJECT_ID,
  });
  return readGmailTriggerMail({ ...input, workOwner: workOwner ?? null });
};
function settled(result: BotTriggerDeliveryResult): boolean {
  return (
    result.kind === 'accepted' ||
    result.kind === 'duplicate' ||
    (result.kind === 'dropped' && result.reason !== 'trigger_off')
  );
}

function connectorPage(result: GmailReadOutcome): BotGmailPage {
  switch (result.kind) {
    case 'ok':
      return {
        kind: result.kind,
        messages: [...result.messages],
        nextPageToken: result.nextPageToken,
        skipped: result.skipped,
      };
    case 'not_connected':
      return { kind: result.kind, reason: result.reason };
    case 'error':
      return { kind: result.kind, reason: result.reason };
    default:
      return { kind: result.kind };
  }
}

export async function answerGmailTask(
  task: BotGmailTask,
  signal: AbortSignal,
  reader: Reader = read,
): Promise<BotGmailAnswer> {
  if (signal.aborted) return { kind: 'failed' };
  if (task.kind === 'read') {
    const result = await reader({
      search: task.search,
      observedAt: new Date(task.observedAt),
      disallowedTools: task.disallowedTools,
      signal,
    });
    // Only the connector result crosses this boundary. Host accounting
    // stays with the helper invocation.
    const page = connectorPage(result);
    return { kind: 'read', page, disallowedTools: [...result.disallowedTools] };
  }
  const delivery = await import('./bot-trigger-delivery');
  if (task.kind === 'lookup') {
    const keys = await delivery.unrecordedBotTriggerKeys(
      task.botId,
      'gmail',
      task.keys,
    );
    return { kind: 'lookup', keys: keys ? [...keys] : null };
  }
  const batch = await delivery.deliverBotTriggerBatch(
    task.caughtUp
      ? { live: [], caughtUp: task.events }
      : { live: task.events, caughtUp: [] },
  );
  const dropped = task.over.length
    ? await delivery.recordDroppedBotTriggerEvents(task.over)
    : [];
  return {
    kind: 'deliver',
    settled: [...batch.live, ...batch.caughtUp, ...dropped].every(settled),
  };
}

let controller: AbortController | undefined;
let wakeTimer: ReturnType<typeof setTimeout> | undefined;

async function syncGate(): Promise<void> {
  await whenProviderUsageLockStarted();
  await whenQuotaSettled();
  const { syncBotsGateForDaemon } = await import('../lib/daemon-bots-route');
  if (!(await syncBotsGateForDaemon()))
    throw new Error('Bots gate unavailable');
}
export async function readGmailTriggerStatus(): Promise<GmailTriggerStatus> {
  await syncGate();
  const { readStatus } = await import('./daemon-gmail-route');
  return readStatus();
}

function timer(signal: AbortSignal, ms: number): void {
  if (signal.aborted) return;
  clearTimeout(wakeTimer);
  wakeTimer = setTimeout(tick, ms);
  wakeTimer.unref();
}
async function run(kind: 'check' | 'tick'): Promise<GmailTriggerStatus> {
  const signal = controller?.signal;
  if (!signal || signal.aborted) throw new Error('Gmail polling unavailable');
  await syncGate();
  const { advanceCheck } = await import('./daemon-gmail-route');
  let command: BotGmailCommand = { kind };
  for (;;) {
    signal.throwIfAborted();
    const result = await advanceCheck(command);
    if (result.kind === 'done') {
      if (result.intervalMs !== undefined) timer(signal, result.intervalMs);
      return result.status;
    }
    const answer: BotGmailAnswer = isBotsExperimentEnabled()
      ? await answerGmailTask(result.task, signal).catch(
          (): BotGmailAnswer => ({ kind: 'failed' }),
        )
      : { kind: 'failed' };
    await whenQuotaSettled();
    command = { kind: 'answer', id: result.id, answer };
  }
}
export function checkGmailTriggersNow(): Promise<GmailTriggerStatus> {
  return run('check');
}
function tick(): void {
  const signal = controller?.signal;
  if (!signal || signal.aborted) return;
  void run('tick').catch(() => {
    logMainProcessWarn('Gmail trigger service unavailable');
    timer(signal, 10 * 60_000);
  });
}
interface PowerEvents {
  on(event: 'resume', listener: () => void): unknown;
  removeListener(event: 'resume', listener: () => void): unknown;
}
export function startGmailTriggerPoller(power: PowerEvents): () => void {
  const mine = new AbortController();
  controller = mine;
  power.on('resume', tick);
  tick();
  return () => {
    mine.abort();
    power.removeListener('resume', tick);
    if (controller === mine) {
      clearTimeout(wakeTimer);
      controller = undefined;
    }
  };
}
