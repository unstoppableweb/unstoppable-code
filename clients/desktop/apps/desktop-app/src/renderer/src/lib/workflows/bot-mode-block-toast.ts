import type { BotModeStepBlock } from '@canopy/protocol/bots/bot-mode-step-block';
import type { ExecutionEvent } from '@canopy/execution-engine/types/pipeline';
import {
  botModeBlockCanReview,
  botModeBlockHeadline,
  botModeBlockReason,
  botModeBlockTitle,
} from '@canopy/ui-app/bots';
import { addToast, type ToastMeta } from '@/stores/toastStore';
import { botNameForId } from '@/stores/chat/bot-chat-names';
import { requestBotModeReview } from '@/lib/bots/bot-mode-review';

export function botModeBlockToastPrefix(event: ExecutionEvent): string {
  const { state } = event;
  return `bot-mode-block:${state.project_id ?? ''}/${state.worktree_id ?? ''}/${state.pipeline_id}\u0000`;
}

export function botModeBlockToastKey(
  event: ExecutionEvent,
  block: BotModeStepBlock,
): string {
  return `${botModeBlockToastPrefix(event)}${block.botId ?? ''}\u0000${block.mode ?? ''}\u0000${block.reason}`;
}

function startedBeforeBlock(event: ExecutionEvent): boolean {
  return Object.values(event.state.jobs).some((job) =>
    Object.values(job.steps).some((step) => step.status === 'success'),
  );
}

function blockDetails(event: ExecutionEvent): string {
  const lines: string[] = [];
  for (const [jobId, job] of Object.entries(event.state.jobs))
    for (const [stepId, step] of Object.entries(job.steps))
      if (step.bot_mode_block !== undefined && step.error !== undefined)
        lines.push(`${jobId} / ${stepId}: ${step.error}`);
  return lines.join('\n');
}

function sinceLabel(since: string): string {
  const at = new Date(since);
  if (Number.isNaN(at.getTime())) return '';
  const time = at.toLocaleTimeString([], {
    hour: 'numeric',
    minute: '2-digit',
  });
  return at.toDateString() === new Date().toDateString()
    ? ` since ${time}`
    : ` since ${at.toLocaleDateString([], { month: 'short', day: 'numeric' })}, ${time}`;
}

export function addBotModeBlockToast({
  event,
  block,
  key,
  count,
  since,
  open,
  meta,
}: {
  readonly event: ExecutionEvent;
  readonly block: BotModeStepBlock;
  readonly key: string;
  readonly count: number;
  readonly since: string;
  readonly open: () => void;
  readonly meta: ToastMeta;
}): void {
  const workflowName = event.state.pipeline_snapshot.name;
  const botName = block.botId === null ? null : botNameForId(block.botId);
  const headline = botModeBlockHeadline({
    workflowName,
    botName,
    block,
    started: startedBeforeBlock(event),
  });
  const repeats =
    count > 1
      ? `Stopped ${String(count)} times${sinceLabel(since)}.`
      : undefined;
  const { botId } = block;
  const rest: ToastMeta = { ...meta };
  delete rest.agentCompletion;
  addToast(
    block.reason === 'needs_approval'
      ? `${headline} A run in the background can’t ask you first.`
      : headline,
    'warning',
    open,
    {
      ...rest,
      key,
      title: botModeBlockTitle(block),
      blockMessageFromReplay: true,
      ...(repeats === undefined ? {} : { messageContext: repeats }),
      copyDetails: `${botModeBlockReason({ botName, block })}\n\n${blockDetails(event)}`,
      ...(botId !== null && botModeBlockCanReview(block)
        ? {
            action: {
              label: 'Review Bot mode',
              testId: 'toast-review-bot-mode',
              onClick: (): void =>
                requestBotModeReview({ botId, workflowName }),
            },
          }
        : {}),
      ...(count > 1 ? { suppressOsNotification: true } : {}),
    },
  );
}
