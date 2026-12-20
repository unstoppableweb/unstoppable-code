/**
 * A custom Bot's schedules for web Remote Control's read-only Bot settings
 * (CAN-10512): `bots:schedules:read`, a thin projection over main's
 * authorized target read, the one the Bots count and the Library use.
 *
 * - Only a browser controller's bridge is served, as the host admits only
 *   browsers to the channel (`controller-profile.ts`). This computer's own
 *   windows read schedules through the automations store.
 * - "Runs in this Bot" is `workflowTargetsBot` over that read, in the
 *   computer's selected context; rows are the shared `BotScheduleRow`s,
 *   copied key by key, so a prompt, a run's message and inputs stay here.
 * - It never throws, so no error text leaves: `off` while Bots are off
 *   (checked again after the read), `unreadable` for anything else.
 */
import {
  botScheduleRows,
  type BotScheduleSource,
} from '@canopy/protocol/bots/bot-schedules';
import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import {
  RemoteBotSchedulesReadRequestSchema,
  remoteBotScheduleRow,
  type RemoteBotSchedulesReadReply,
} from '@canopy/protocol/remote-control/bot-schedules-read';
import {
  workflowTargetsBot,
  type WorkflowTarget,
} from '@canopy/pipeline-interop/workflow-target';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { registerIpcHandler } from './register';

/** What the read looks at in an IPC event: its sender. */
interface ReadEvent {
  readonly sender: { readonly id: number };
}

/** A stored schedule with the target main's read resolved for it. */
export type TargetedBotScheduleSource = BotScheduleSource & {
  readonly target?: WorkflowTarget;
};

export interface BotSchedulesBrowserReadDependencies {
  /** Whether the call comes from a browser controller's bridge. */
  readonly isBrowserBridge: (event: ReadEvent) => boolean;
  readonly isBotsEnabled: () => boolean;
  /** Every schedule in the selected context, with its target. */
  readonly listSchedules: () => Promise<readonly TargetedBotScheduleSource[]>;
  /** The computer's IANA time zone, which every schedule runs in. */
  readonly timeZone: () => string;
  readonly now: () => Date;
}

const UNREADABLE: RemoteBotSchedulesReadReply = { status: 'unreadable' };

/**
 * Main's target read, as the Library and the Bots count take it, routed
 * through core-daemon's `core.automation.manage.list` (CAN-9910 W625).
 */
export async function listBotScheduleSources(): Promise<
  readonly TargetedBotScheduleSource[]
> {
  const { automationManageDaemon } =
    await import('../automations/daemon-automation-manage-route');
  return (
    await automationManageDaemon.list({
      includeWorkflowTargets: true,
      scope: 'selected-context',
    })
  ).activities;
}

/** This computer's IANA zone, read per call. */
export function computerTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

export function createBotSchedulesBrowserRead(
  dependencies: BotSchedulesBrowserReadDependencies,
): (
  event: ReadEvent,
  request: unknown,
) => Promise<RemoteBotSchedulesReadReply> {
  return async (event, request) => {
    if (!dependencies.isBrowserBridge(event)) return UNREADABLE;
    const parsed = RemoteBotSchedulesReadRequestSchema.safeParse(request);
    if (!parsed.success || parsed.data.botId === APP_ADVISOR_BOT_ID)
      return UNREADABLE;
    const { botId } = parsed.data;
    if (!dependencies.isBotsEnabled()) return { status: 'off' };
    try {
      const sources = (await dependencies.listSchedules()).filter((source) =>
        workflowTargetsBot(source.target, botId),
      );
      const rows = botScheduleRows(sources, dependencies.now()).map(
        remoteBotScheduleRow,
      );
      const timeZone = dependencies.timeZone();
      // Bots may have turned off while the read ran.
      if (!dependencies.isBotsEnabled()) return { status: 'off' };
      if (timeZone.length === 0) return UNREADABLE;
      return { status: 'ok', rows, timeZone };
    } catch {
      return UNREADABLE;
    }
  };
}

export function registerBotSchedulesBrowserReadHandler(
  dependencies: BotSchedulesBrowserReadDependencies,
): void {
  const read = createBotSchedulesBrowserRead(dependencies);
  registerIpcHandler<[unknown], RemoteBotSchedulesReadReply>(
    IPC_CHANNELS.botsSchedulesRead,
    (event, request) => read(event, request),
  );
}
