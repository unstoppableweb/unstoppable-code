/**
 * CAN-10162 R5: the toast for a workflow run a Bot's mode stopped. It is a
 * warning, not an error: nothing failed, a step needs approval a background
 * run can't ask for. It names the workflow and the Bot, opens the Bot's mode
 * from its action, and opens the run from the card, where Try again runs
 * the stopped step and the ones after it once the mode allows them (steps
 * that already ran are kept, never run twice). One cause is one toast: a
 * schedule that fires again under the same mode updates the count on the
 * same card and raises no second native banner.
 */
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

/** Every grouped warning of one workflow in one place starts with this. */
export function botModeBlockToastPrefix(event: ExecutionEvent): string {
  const { state } = event;
  return `bot-mode-block:${state.project_id ?? ''}/${state.worktree_id ?? ''}/${state.pipeline_id}\u0000`;
}

/** One cause: the workflow, the Bot, its mode and why. */
export function botModeBlockToastKey(
  event: ExecutionEvent,
  block: BotModeStepBlock,
): string {
  return `${botModeBlockToastPrefix(event)}${block.botId ?? ''}\u0000${block.mode ?? ''}\u0000${block.reason}`;
}

/** Whether a step ran before the stop, so the run "couldn't finish". */
function startedBeforeBlock(event: ExecutionEvent): boolean {
  return Object.values(event.state.jobs).some((job) =>
    Object.values(job.steps).some((step) => step.status === 'success'),
  );
}

/** The gate's own text, kept for Copy details: never on the card. */
function blockDetails(event: ExecutionEvent): string {
  const lines: string[] = [];
  for (const [jobId, job] of Object.entries(event.state.jobs))
    for (const [stepId, step] of Object.entries(job.steps))
      if (step.bot_mode_block !== undefined && step.error !== undefined)
        lines.push(`${jobId} / ${stepId}: ${step.error}`);
  return lines.join('\n');
}

/** ` since 9:00 AM`, with the date once the first stop isn't today. */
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
  // A finished run's toast is a completion; this one waits on the person.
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
      // The message names the person's Bot and workflow.
      blockMessageFromReplay: true,
      ...(repeats === undefined ? {} : { messageContext: repeats }),
      // The gate's own text, for Copy details; the run shows the reason.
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
      // A repeat updates the card; only the first raises a native banner.
      ...(count > 1 ? { suppressOsNotification: true } : {}),
    },
  );
}
