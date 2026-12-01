import {
  buildAgentWatcherFiredMessage,
  CHAT_WATCHER_DEFAULT_FOLLOW_UP_INSTRUCTION,
  type AgentChatWatcherTarget,
  type AgentWatcherFiredMessage,
} from '@canopy/agent-actions';
import { getDefaultBrand, resolveBrandById } from '@/lib/brand';
import {
  CloudChatActorInputError,
  type CloudChatActor,
} from '@/lib/cloud/cloud-chat-actor';
import { sendCloudChatMessageForActor } from '@/lib/cloud/cloud-chat-send-for-actor';
import { sendCloudConversationTurnForActor } from '@/lib/cloud/cloud-conversation-turn-for-actor';
import { CloudNotFoundError } from '@/lib/cloud/cloud-errors';
import {
  CLOUD_HIDDEN_CONTEXT_MAX_CHARS,
  CLOUD_WATCHER_EVENT_CONTEXT_KIND,
  type CloudHiddenContextItem,
} from '@/lib/cloud/cloud-hidden-context';
import { getOwnedChat } from '@/lib/cloud/cloud-service';
import { getCanopyApiUserById } from '@/lib/plans/plan-web-session';
import {
  ProductActivitySurface,
  ProductActivitySurfaceSource,
} from '../../../../generated/client';
import { watcherDeliveryRequestId } from './delivery-request-id';
import {
  CLOUD_CHAT_WATCHER_TRIGGER,
  CLOUD_PIPELINE_WATCHER_TRIGGER,
  CLOUD_PROJECT_CHAT_WATCHER_TRIGGER,
  CLOUD_PROJECT_NEW_CHAT_WATCHER_TRIGGER,
  CLOUD_SCHEDULED_WAKEUP_TRIGGER,
} from './service';

/** How the watched chat's turn ended, as the fired payload reports it. */
export type CloudAgentWatcherOutcome =
  | 'completed'
  | 'failed'
  | 'interrupted'
  | 'cancelled'
  | 'deleted';

export interface CloudAgentWatcherFiredEvent {
  readonly scope: 'worktree';
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly outcome: CloudAgentWatcherOutcome;
  readonly status: string;
  readonly turnId?: string;
  readonly receivedAt: string;
  readonly finalMessage?: string;
  readonly finalMessageTruncated?: true;
}

/** How a watched cloud run paused or ended, as a pipeline watcher reports it. */
export interface CloudPipelineWatcherFiredEvent {
  readonly scope: 'global';
  readonly executionId: string;
  readonly pipelineId: string;
  readonly pipelineName: string;
  /**
   * The run's terminal status; `paused` when it paused, which leaves the
   * watcher armed (CAN-6391); or `unavailable` when it can no longer be
   * read (its record is gone, or its owner no longer reaches it).
   */
  readonly status:
    | 'paused'
    | 'success'
    | 'failure'
    | 'cancelled'
    | 'unavailable';
  /** A paused run's checkpoints a resume may answer. */
  readonly pendingPauseCount?: number;
  /**
   * The pause reported (`cloudRunPauseKey`), kept on the stored event so
   * the watcher records it once delivered; never part of the notification.
   */
  readonly pauseKey?: string;
  readonly error?: string;
  /** The error was cut to fit the notification. */
  readonly errorTruncated?: true;
  readonly completedAt?: string;
  readonly receivedAt: string;
}

/** A chat that started in a new-chat watcher's scope (CAN-6310). */
export interface CloudProjectChatStartedEvent {
  readonly scope: 'project';
  readonly kind: 'started';
  readonly projectId: string;
  /** The task the chat belongs to: its root chat's id. */
  readonly taskId: string;
  readonly chatId: string;
  /**
   * The project, or task, the watcher watched when it fired. Stored with the
   * event, so every delivery of one arm names the same scope, even after a
   * combine moves the task to another project.
   */
  readonly watched: { readonly projectId: string; readonly taskId?: string };
  readonly receivedAt: string;
}

/** A scheduled wakeup that came due (CAN-6311). */
export interface CloudScheduledWakeupFiredEvent {
  readonly kind: 'wakeup';
  readonly delaySeconds: number;
  /** When it was due. */
  readonly scheduledFor: string;
  readonly receivedAt: string;
}

/**
 * What a watcher fired on: a chat's turn, by the trigger it was armed with,
 * a chat starting in a project (CAN-6310), a cloud run (CAN-6339), or a
 * scheduled wakeup coming due (CAN-6311).
 */
export type CloudAgentWatcherFired =
  | {
      readonly trigger:
        | typeof CLOUD_CHAT_WATCHER_TRIGGER
        | typeof CLOUD_PROJECT_CHAT_WATCHER_TRIGGER;
      readonly target: AgentChatWatcherTarget;
      readonly event: CloudAgentWatcherFiredEvent;
    }
  | {
      readonly trigger: typeof CLOUD_PROJECT_NEW_CHAT_WATCHER_TRIGGER;
      readonly event: CloudProjectChatStartedEvent;
    }
  | {
      readonly trigger: typeof CLOUD_PIPELINE_WATCHER_TRIGGER;
      readonly event: CloudPipelineWatcherFiredEvent;
    }
  | {
      readonly trigger: typeof CLOUD_SCHEDULED_WAKEUP_TRIGGER;
      readonly event: CloudScheduledWakeupFiredEvent;
    };

/** The follow-up a fired run watcher carries when none was configured. */
const PIPELINE_WATCHER_DEFAULT_FOLLOW_UP_INSTRUCTION =
  'Review the workflow run outcome';

export interface CloudAgentWatcherDeliveryInput {
  readonly watcherId: string;
  readonly ownerUserId: number;
  readonly destinationChatId: string;
  readonly label: string;
  readonly followUpInstruction: string | null;
  readonly fired: CloudAgentWatcherFired;
  /** Deliveries already attempted for this watcher. */
  readonly attempts: number;
  /** The arm this delivery belongs to; a re-armed watcher posts anew. */
  readonly armGeneration: number;
  /** Notifications that left the watcher armed before this one. */
  readonly deliveryCount: number;
  /**
   * An earlier claim stopped after the watcher fired, so it may have posted
   * this delivery already.
   */
  readonly resumed?: boolean;
  /** Bounds the post; nothing is sent once it has aborted. */
  readonly signal?: AbortSignal;
}

export interface CloudAgentWatcherDeliveryReceipt {
  readonly clientRequestId: string;
  readonly replayed: boolean;
  readonly queued: boolean;
}

/** A delivery that no retry can complete. */
export class CloudAgentWatcherDeliveryError extends Error {
  constructor(
    message: string,
    readonly permanent: boolean,
  ) {
    super(message);
    this.name = 'CloudAgentWatcherDeliveryError';
  }
}

export { watcherDeliveryRequestId } from './delivery-request-id';

/**
 * The longest prefix of `text` whose rendering fits the hidden-context bound,
 * by binary search (a longer prefix never renders shorter). Undefined when
 * not even the empty prefix fits. A prefix never ends inside a surrogate pair.
 */
function longestFittingPrefix(
  text: string,
  render: (prefix: string) => AgentWatcherFiredMessage,
): AgentWatcherFiredMessage | undefined {
  const prefix = (length: number): string => {
    const code = text.charCodeAt(length - 1);
    return text.slice(
      0,
      length > 0 && code >= 0xd800 && code <= 0xdbff ? length - 1 : length,
    );
  };
  const fits = (length: number): boolean =>
    render(prefix(length)).hiddenContextText.length <=
    CLOUD_HIDDEN_CONTEXT_MAX_CHARS;
  if (!fits(0)) return undefined;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(middle)) low = middle;
    else high = middle - 1;
  }
  return render(prefix(low));
}

/**
 * The message a fired cloud watcher posts: the visible notice desktop shows,
 * and the instruction block the model reads, which rides the turn as hidden
 * context. The block fits Core's bound on one context item: the watched
 * agent's report is cut first, then the follow-up instruction, each marked
 * truncated. It is a function of the stored event alone, so every delivery
 * attempt of one arm sends the same bytes.
 */
export function cloudAgentWatcherFiredMessage(
  input: Pick<
    CloudAgentWatcherDeliveryInput,
    'watcherId' | 'label' | 'followUpInstruction' | 'fired'
  >,
  brand: { displayName: string; toolNamespace: string },
): AgentWatcherFiredMessage {
  const { fired } = input;
  if (fired.trigger === CLOUD_PIPELINE_WATCHER_TRIGGER)
    return cloudPipelineWatcherFiredMessage(input, fired.event, brand);
  if (fired.trigger === CLOUD_PROJECT_NEW_CHAT_WATCHER_TRIGGER)
    return cloudNewChatWatcherFiredMessage(input, fired, brand);
  if (fired.trigger === CLOUD_SCHEDULED_WAKEUP_TRIGGER)
    return cloudWakeupFiredMessage(input, fired.event, brand);
  // A watcher armed by canonical project ids names its target by them.
  const target =
    fired.trigger === CLOUD_PROJECT_CHAT_WATCHER_TRIGGER
      ? {
          kind: 'project_task_chat',
          projectId: fired.target.workspaceId,
          taskId: fired.target.worktreeId,
          chatId: fired.target.chatId,
        }
      : {
          kind: 'worktree_chat',
          projectId: fired.target.workspaceId,
          worktreeId: fired.target.worktreeId,
          chatId: fired.target.chatId,
        };
  const render = (
    event: CloudAgentWatcherFiredEvent,
    followUpInstruction: string,
    followUpInstructionTruncated: boolean,
  ): AgentWatcherFiredMessage =>
    buildAgentWatcherFiredMessage({
      brand,
      label: input.label,
      payload: {
        watcherId: input.watcherId,
        label: input.label,
        trigger: fired.trigger,
        target,
        event,
        followUpInstruction,
        ...(followUpInstructionTruncated
          ? { followUpInstructionTruncated: true }
          : {}),
      },
      carriesFinalMessage: event.finalMessage !== undefined,
    });
  const followUp =
    input.followUpInstruction ?? CHAT_WATCHER_DEFAULT_FOLLOW_UP_INSTRUCTION;
  const whole = render(fired.event, followUp, false);
  if (whole.hiddenContextText.length <= CLOUD_HIDDEN_CONTEXT_MAX_CHARS) {
    return whole;
  }
  const report = fired.event.finalMessage;
  const cutReport = (finalMessage: string): CloudAgentWatcherFiredEvent => ({
    ...fired.event,
    finalMessage,
    finalMessageTruncated: true,
  });
  const fitted =
    (report === undefined
      ? undefined
      : longestFittingPrefix(report, (prefix) =>
          render(cutReport(prefix), followUp, false),
        )) ??
    longestFittingPrefix(followUp, (prefix) =>
      render(report === undefined ? fired.event : cutReport(''), prefix, true),
    );
  if (fitted === undefined) {
    throw new CloudAgentWatcherDeliveryError(
      'The watcher notification is too large to deliver.',
      true,
    );
  }
  return fitted;
}

/** The follow-up a fired new-chat watcher carries when none was configured. */
const NEW_CHAT_WATCHER_DEFAULT_FOLLOW_UP_INSTRUCTION = 'Review the new chat';

/**
 * A fired new-chat watcher's message: the scope it watched and the chat that
 * started there. Only the follow-up instruction is long enough to need
 * cutting, which is marked truncated as a chat watcher's is.
 */
function cloudNewChatWatcherFiredMessage(
  input: Pick<
    CloudAgentWatcherDeliveryInput,
    'watcherId' | 'label' | 'followUpInstruction'
  >,
  fired: Extract<
    CloudAgentWatcherFired,
    { trigger: typeof CLOUD_PROJECT_NEW_CHAT_WATCHER_TRIGGER }
  >,
  brand: { displayName: string; toolNamespace: string },
): AgentWatcherFiredMessage {
  const render = (
    followUpInstruction: string,
    followUpInstructionTruncated: boolean,
  ): AgentWatcherFiredMessage =>
    buildAgentWatcherFiredMessage({
      brand,
      label: input.label,
      payload: {
        watcherId: input.watcherId,
        label: input.label,
        trigger: CLOUD_PROJECT_NEW_CHAT_WATCHER_TRIGGER,
        target: { kind: 'project_chat_scope', ...fired.event.watched },
        event: {
          kind: fired.event.kind,
          address: {
            projectId: fired.event.projectId,
            taskId: fired.event.taskId,
            chatId: fired.event.chatId,
          },
          receivedAt: fired.event.receivedAt,
        },
        followUpInstruction,
        ...(followUpInstructionTruncated
          ? { followUpInstructionTruncated: true }
          : {}),
      },
    });
  const followUp =
    input.followUpInstruction ?? NEW_CHAT_WATCHER_DEFAULT_FOLLOW_UP_INSTRUCTION;
  const whole = render(followUp, false);
  if (whole.hiddenContextText.length <= CLOUD_HIDDEN_CONTEXT_MAX_CHARS)
    return whole;
  const fitted = longestFittingPrefix(followUp, (prefix) =>
    render(prefix, true),
  );
  if (fitted === undefined)
    throw new CloudAgentWatcherDeliveryError(
      'The watcher notification is too large to deliver.',
      true,
    );
  return fitted;
}

/** The follow-up a wakeup carries when none was given, as desktop words it. */
const WAKEUP_DEFAULT_FOLLOW_UP_INSTRUCTION =
  'Continue the task for which this wakeup was scheduled';

/**
 * A wakeup's message: when it was due and the follow-up instruction, which
 * alone can be long enough to need cutting, marked truncated as a chat
 * watcher's is.
 */
function cloudWakeupFiredMessage(
  input: Pick<
    CloudAgentWatcherDeliveryInput,
    'watcherId' | 'label' | 'followUpInstruction'
  >,
  event: CloudScheduledWakeupFiredEvent,
  brand: { displayName: string; toolNamespace: string },
): AgentWatcherFiredMessage {
  const render = (
    followUpInstruction: string,
    followUpInstructionTruncated: boolean,
  ): AgentWatcherFiredMessage =>
    buildAgentWatcherFiredMessage({
      brand,
      label: input.label,
      payload: {
        watcherId: input.watcherId,
        label: input.label,
        trigger: CLOUD_SCHEDULED_WAKEUP_TRIGGER,
        target: {
          kind: 'scheduled_wakeup',
          delaySeconds: event.delaySeconds,
          scheduledFor: event.scheduledFor,
        },
        event: { kind: event.kind, receivedAt: event.receivedAt },
        followUpInstruction,
        ...(followUpInstructionTruncated
          ? { followUpInstructionTruncated: true }
          : {}),
      },
    });
  const followUp =
    input.followUpInstruction ?? WAKEUP_DEFAULT_FOLLOW_UP_INSTRUCTION;
  const whole = render(followUp, false);
  if (whole.hiddenContextText.length <= CLOUD_HIDDEN_CONTEXT_MAX_CHARS)
    return whole;
  const fitted = longestFittingPrefix(followUp, (prefix) =>
    render(prefix, true),
  );
  if (fitted === undefined)
    throw new CloudAgentWatcherDeliveryError(
      'The watcher notification is too large to deliver.',
      true,
    );
  return fitted;
}

/** The run event as a notification shows it: without its pause key. */
function notifiedRunEvent(
  event: CloudPipelineWatcherFiredEvent,
): Omit<CloudPipelineWatcherFiredEvent, 'pauseKey'> {
  const { pauseKey: _pauseKey, ...shown } = event;
  return shown;
}

/**
 * A fired run watcher's message: the run's identity and outcome. It fits
 * Core's bound as a chat watcher's does: the run's error is cut first, then
 * the follow-up instruction, each marked truncated.
 */
function cloudPipelineWatcherFiredMessage(
  input: Pick<
    CloudAgentWatcherDeliveryInput,
    'watcherId' | 'label' | 'followUpInstruction'
  >,
  event: CloudPipelineWatcherFiredEvent,
  brand: { displayName: string; toolNamespace: string },
): AgentWatcherFiredMessage {
  const render = (
    fired: CloudPipelineWatcherFiredEvent,
    followUpInstruction: string,
    followUpInstructionTruncated: boolean,
  ): AgentWatcherFiredMessage =>
    buildAgentWatcherFiredMessage({
      brand,
      label: input.label,
      payload: {
        watcherId: input.watcherId,
        label: input.label,
        trigger: CLOUD_PIPELINE_WATCHER_TRIGGER,
        target: { kind: 'cloud_pipeline_run', executionId: fired.executionId },
        event: notifiedRunEvent(fired),
        followUpInstruction,
        ...(followUpInstructionTruncated
          ? { followUpInstructionTruncated: true }
          : {}),
      },
    });
  const followUp =
    input.followUpInstruction ?? PIPELINE_WATCHER_DEFAULT_FOLLOW_UP_INSTRUCTION;
  const whole = render(event, followUp, false);
  if (whole.hiddenContextText.length <= CLOUD_HIDDEN_CONTEXT_MAX_CHARS)
    return whole;
  const { error } = event;
  const cutError = (prefix: string): CloudPipelineWatcherFiredEvent => ({
    ...event,
    error: prefix,
    errorTruncated: true,
  });
  const fitted =
    (error === undefined
      ? undefined
      : longestFittingPrefix(error, (prefix) =>
          render(cutError(prefix), followUp, false),
        )) ??
    longestFittingPrefix(followUp, (prefix) =>
      render(error === undefined ? event : cutError(''), prefix, true),
    );
  if (fitted === undefined)
    throw new CloudAgentWatcherDeliveryError(
      'The watcher notification is too large to deliver.',
      true,
    );
  return fitted;
}

/**
 * Post the fired notification into the destination chat as its owner. The
 * turn queues behind a running one, and a replay after an uncertain earlier
 * attempt (`attempts > 0`, or a `resumed` delivery an earlier claim may have
 * sent before it stopped) asks Core for the accepted copy first.
 */
export async function deliverCloudAgentWatcher(
  input: CloudAgentWatcherDeliveryInput,
): Promise<CloudAgentWatcherDeliveryReceipt> {
  const [user, chat] = await Promise.all([
    getCanopyApiUserById(input.ownerUserId),
    getOwnedChat(input.ownerUserId, input.destinationChatId),
  ]);
  if (user === null || chat === null || chat.ownerIsGuest) {
    throw new CloudAgentWatcherDeliveryError(
      'The destination chat or its active owner is no longer available.',
      true,
    );
  }
  const brand =
    (chat.catalogBrand === undefined || chat.catalogBrand === null
      ? null
      : resolveBrandById(chat.catalogBrand)) ?? getDefaultBrand();
  const actor: CloudChatActor = {
    kind: 'api',
    user,
    catalogBrand: brand.id,
    client: {
      surface: ProductActivitySurface.OTHER,
      surfaceSource: ProductActivitySurfaceSource.INFERRED,
      clientVersion: null,
    },
  };
  const clientRequestId = watcherDeliveryRequestId(
    input.watcherId,
    input.armGeneration,
    input.deliveryCount,
  );
  const message = cloudAgentWatcherFiredMessage(input, {
    displayName: brand.displayName,
    toolNamespace: brand.tools.namespace,
  });
  const text = message.text;
  const hiddenContext: readonly CloudHiddenContextItem[] = [
    {
      kind: CLOUD_WATCHER_EVENT_CONTEXT_KIND,
      modelContent: message.hiddenContextText,
      placement: 'instruction',
    },
  ];
  const uncertain = input.attempts > 0 || input.resumed === true;
  const options = input.signal === undefined ? {} : { signal: input.signal };
  input.signal?.throwIfAborted();
  try {
    if (chat.protocolVersion === 2) {
      const accepted = await sendCloudConversationTurnForActor(
        actor,
        {
          access: {
            chat,
            actor: {
              userId: user.id,
              isOwner: true,
              capabilities: ['VIEW', 'PROMPT'],
            },
          },
          clientRequestId,
          content: text,
          hiddenContext,
          retryUncertain: uncertain,
        },
        options,
      );
      return {
        clientRequestId,
        replayed: accepted.replayed,
        queued: accepted.turn.status === 'QUEUED',
      };
    }
    await sendCloudChatMessageForActor(
      actor,
      { chat, text, hiddenContext, clientRequestId, replayHint: uncertain },
      options,
    );
    return { clientRequestId, replayed: false, queued: false };
  } catch (error) {
    if (
      error instanceof CloudNotFoundError ||
      error instanceof CloudChatActorInputError
    ) {
      throw new CloudAgentWatcherDeliveryError(error.message, true);
    }
    throw error;
  }
}
