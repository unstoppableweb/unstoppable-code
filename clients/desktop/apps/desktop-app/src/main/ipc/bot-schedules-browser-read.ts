import {
  botScheduleRows,
  type BotScheduleSource,
} from '@canopy/protocol/bots/bot-schedules';
import {
  RemoteBotSchedulesReadRequestSchema,
  remoteBotScheduleRow,
  type RemoteBotSchedulesReadWireReply,
} from '@canopy/protocol/remote-control/bot-schedules-read';
import {
  workflowTargetsBot,
  type WorkflowTarget,
} from '@canopy/pipeline-interop/workflow-target';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { registerIpcHandler } from './register';

interface ReadEvent {
  readonly sender: { readonly id: number };
}

export type TargetedBotScheduleSource = BotScheduleSource & {
  readonly target?: WorkflowTarget;
};

export interface BotSchedulesBrowserReadDependencies {
  readonly isBrowserBridge: (event: ReadEvent) => boolean;
  readonly isBotsEnabled: () => boolean;
  readonly listSchedules: () => Promise<readonly TargetedBotScheduleSource[]>;
  readonly timeZone: () => string;
  readonly now: () => Date;
}

const UNREADABLE: RemoteBotSchedulesReadWireReply = { status: 'unreadable' };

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

export function computerTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

export function createBotSchedulesBrowserRead(
  dependencies: BotSchedulesBrowserReadDependencies,
): (
  event: ReadEvent,
  request: unknown,
) => Promise<RemoteBotSchedulesReadWireReply> {
  return async (event, request) => {
    if (!dependencies.isBrowserBridge(event)) return UNREADABLE;
    const parsed = RemoteBotSchedulesReadRequestSchema.safeParse(request);
    if (!parsed.success) return UNREADABLE;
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
  registerIpcHandler<[unknown], RemoteBotSchedulesReadWireReply>(
    IPC_CHANNELS.botsSchedulesRead,
    (event, request) => read(event, request),
  );
}
