/**
 * CAN-10174: a Bot or Orchestrator chat stopped by a usage limit resumes on
 * its own. Arming creates the same usage check a notice's Resume click
 * creates (CAN-8505), bound to the interruption and marked as armed by the
 * Bot's setting; everything after that is the existing usage check.
 */
import {
  APP_ADVISOR_BOT_ID,
  botIdForProjectId,
  isBotProjectId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import { serializeWorkspaceContext } from '@canopy/protocol/workspace-context';
import { nextUsageLimitResumeCheckAt } from '@canopy/desktop-shared/lib/usage-limit-resume-outlook';
import { USAGE_LIMIT_RESUME_CONTINUE_PROMPT } from '@canopy/execution-engine/lib/usage-limit-resume-prompt';
import type {
  AutomationCreateRequest,
  AutomationDeleteRequest,
  AutomationMutationResponse,
  ScheduledActivity,
  UsageLimitedChatTarget,
} from '@canopy/desktop-shared/types';
import {
  desktopUsageResumeGate,
  findUsageResumeEntry,
  usageResumeBinding,
} from '../automations/usage-limit-resume-gate';
import type { AutomationTrustedCreate } from '../automations/service';
import {
  backgroundExecutionContextEnabled,
  resolveBackgroundWorkspaceTarget,
} from '../services/background-execution-context';
import { logMainProcessError } from '../lib/main-process-logging';
import { getBotSettingsStore } from './bot-settings';

/** Stops older than this are left to the notice's Resume. */
const AUTO_ARM_WINDOW_MS = 7 * 24 * 60 * 60_000;

/**
 * A custom Bot's stored Resume after usage limits, read strictly: a missing
 * file or value is on, and a file that can't be read or parsed is unknown.
 */
async function readBotUsageAutoResumeSetting(
  botId: BotId,
): Promise<'on' | 'off' | 'unknown'> {
  try {
    const settings = await getBotSettingsStore().readForArchive(botId, {
      strictRead: true,
      strictProvenance: true,
    });
    return settings.resumeAfterUsageLimits ? 'on' : 'off';
  } catch {
    return 'unknown';
  }
}

/**
 * Whether the chat's Bot resumes after usage limits. The Orchestrator always
 * does. A custom Bot whose setting is unknown reads as off.
 */
export async function botUsageAutoResumeOn(
  projectId: string,
): Promise<boolean> {
  const botId = botIdForProjectId(projectId);
  if (botId === null) return false;
  if (botId === APP_ADVISOR_BOT_ID) return true;
  return (await readBotUsageAutoResumeSetting(botId)) === 'on';
}

interface UsageCheckCreator {
  create(
    request: AutomationCreateRequest,
    trusted: AutomationTrustedCreate,
  ): Promise<AutomationMutationResponse>;
  wakeUsageResumeChecksIfClear(provider: string): Promise<void>;
}

/**
 * Arms each Bot chat's usage-limit stop once (or only `only`'s): a stop whose
 * binding is usable, from the last week, not yet armed, with its Bot's
 * setting on. Rule B: the stop is claimed, durably and inside the
 * registry's write chain, before its check is made, so only one pass makes
 * it and a check a person cancels is never made again. After a claim nothing
 * is retried: a lost check is left to the notice's Resume. Returns whether
 * something failed before its claim, for the caller to retry (rule D);
 * `retrying` leaves those failures unlogged.
 */
export async function reconcileBotUsageAutoResume(
  service: UsageCheckCreator,
  only?: UsageLimitedChatTarget,
  retrying = false,
): Promise<boolean> {
  let retry = false;
  let entries: Awaited<ReturnType<typeof desktopUsageResumeGate.readRegistry>>;
  try {
    entries = await desktopUsageResumeGate.readRegistry();
  } catch (error) {
    if (!retrying)
      logMainProcessError('Failed to arm Bot chats’ usage checks', error);
    return true;
  }
  const now = Date.now();
  for (const entry of only ? [findUsageResumeEntry(entries, only)] : entries) {
    const binding = usageResumeBinding(entry);
    if (
      !entry ||
      !binding ||
      !isBotProjectId(entry.projectId) ||
      entry.usageResumeAutoArmedAt !== undefined ||
      binding.detectedAt > now ||
      now - binding.detectedAt > AUTO_ARM_WINDOW_MS ||
      !(await botUsageAutoResumeOn(entry.projectId))
    )
      continue;
    const target = {
      projectId: entry.projectId,
      worktreeId: entry.worktreeId,
      chatId: entry.chatId,
    };
    let claimed = false;
    try {
      // The Bot's own owner, never the selected navigation.
      const executionContext = backgroundExecutionContextEnabled()
        ? serializeWorkspaceContext(
            (await resolveBackgroundWorkspaceTarget(entry.projectId))
              .workspaceOwner,
          )
        : undefined;
      const { claimUsageResumeAutoArm } =
        await import('../lib/usage-limited-chats-registry');
      claimed = await claimUsageResumeAutoArm(target, binding, now);
      if (!claimed) continue;
      const providerName = binding.provider === 'codex' ? 'Codex' : 'Claude';
      const created = await service.create(
        {
          name: `Resume chat when ${providerName} is back`,
          schedule: {
            kind: 'one_time',
            runAt: nextUsageLimitResumeCheckAt({
              now,
              createdAt: now,
              bannerResetAt: entry.resetsAt,
            }),
            timezone: 'local',
          },
          action: {
            type: 'worktree_session_prompt',
            workspaceId: target.projectId,
            worktreeId: target.worktreeId,
            chatId: target.chatId,
            // Main derives the prompt when the check runs.
            prompt: USAGE_LIMIT_RESUME_CONTINUE_PROMPT,
            inputMode: 'typed',
            purpose: 'usage_limit_resume',
            resumeWhen: 'provider_usage_clear',
            usageResumeInterruption: binding,
          },
          ...(executionContext === undefined ? {} : { executionContext }),
        },
        { usageResumeArmedBySetting: true },
      );
      // Rule C: a provider already clear never waits for the old reset.
      if (created.ok)
        await service.wakeUsageResumeChecksIfClear(binding.provider);
    } catch (error) {
      if (!claimed) retry = true;
      if (claimed || !retrying)
        logMainProcessError('Failed to arm a Bot chat’s usage check', error);
    }
  }
  return retry;
}

interface UsageCheckSettingTarget {
  listUsageChecksArmedBySetting(): Promise<ScheduledActivity[]>;
  delete(
    request: AutomationDeleteRequest,
    authorize: (activity: ScheduledActivity) => Promise<boolean>,
    callerContext: undefined,
    provenance: null,
  ): Promise<AutomationMutationResponse>;
  armBotUsageChecksForSetting(): Promise<void>;
}

/** A pending or stopped usage check this Bot's setting armed. */
function armedBySettingFor(activity: ScheduledActivity, botId: BotId): boolean {
  return (
    activity.action.type === 'worktree_session_prompt' &&
    activity.action.usageResumeArmedBy === 'bot_setting' &&
    botIdForProjectId(activity.action.workspaceId) === botId
  );
}

/**
 * CAN-10174 R2: applies a custom Bot's stored Resume after usage limits to
 * its usage checks. It reads the stored value, not the saved one, so rapid
 * or out-of-order saves end on what is stored, and an unknown value changes
 * nothing. Off deletes this Bot's pending checks the setting armed, each
 * read again inside the service's queue (never a person's own check, a
 * stopped one or a running one), then releases that exact stop's claim so
 * on arms it again. Delete first: a lost release leaves the claim, and the
 * stop keeps the notice's Resume. On runs the arm pass.
 */
export async function applyBotUsageResumeSetting(
  service: UsageCheckSettingTarget,
  botId: BotId,
): Promise<void> {
  if (botId === APP_ADVISOR_BOT_ID) return;
  const setting = await readBotUsageAutoResumeSetting(botId);
  if (setting === 'unknown') return;
  if (setting === 'on') {
    await service.armBotUsageChecksForSetting();
    return;
  }
  const { releaseUsageResumeAutoArm } =
    await import('../lib/usage-limited-chats-registry');
  for (const activity of await service.listUsageChecksArmedBySetting()) {
    const action = activity.action;
    if (
      action.type !== 'worktree_session_prompt' ||
      !armedBySettingFor(activity, botId) ||
      action.usageResumeInterruption === undefined
    )
      continue;
    const deleted = await service.delete(
      { id: activity.id, pendingUsageLimitResumeOnly: true },
      (current) => Promise.resolve(armedBySettingFor(current, botId)),
      undefined,
      // The setting removed it, not the person.
      null,
    );
    if (!deleted.ok) continue;
    await releaseUsageResumeAutoArm(
      {
        projectId: action.workspaceId,
        worktreeId: action.worktreeId,
        chatId: action.chatId,
      },
      action.usageResumeInterruption,
    );
  }
}

let settingFollowUps: Promise<void> = Promise.resolve();

/**
 * Applies a Bot's Resume after usage limits after a save settles, whatever
 * its outcome (a lost reply may still have saved it). Not awaited by the
 * save; follow-ups run one at a time, in order.
 */
export function followBotUsageResumeSetting(botId: BotId): void {
  settingFollowUps = settingFollowUps
    .then(async () => {
      const { getAutomationsService } = await import('../automations/service');
      await applyBotUsageResumeSetting(getAutomationsService(), botId);
    })
    .catch((error: unknown) => {
      logMainProcessError(
        'Failed to apply a Bot’s Resume after usage limits',
        error,
      );
    });
}
