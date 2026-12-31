import type { ChatTurnDeviceStart } from '@canopy/core-runtime/node/chat/storage/chat-turn-launch-attempts';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { textDigest } from '@canopy/core-runtime/node/chat/state/services/chat-user-prompt-record';
import type {
  CoreChatTurnLaunchIntent,
  VoiceBridgeIdentity,
} from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { stableStringify } from '@canopy/protocol/plans';
import { steerRow } from './chat-host-steer';
import { isWorkflowAssistantProject } from './chat-host-workflow-scopes';
import type { PlanImplementation } from './chat-plan-review';
import { stagedOriginsOf } from './chat-turn-launch-features';
import type {
  DaemonChatTurnAttemptKey,
  DaemonChatTurnAttempts,
  DaemonChatTurnLaunchReceipt,
} from './chat-turn-launch';

type ScopeKey = { readonly projectId: string; readonly worktreeId: string };

const UNFINISHED: ReadonlySet<string> = new Set([
  'queued',
  'starting',
  'streaming',
  'awaiting_input',
  'completing',
]);

export function pairedOpeningBridge(params: {
  readonly remoteBridge?: VoiceBridgeIdentity;
  readonly sendWhileRunning?: unknown;
  readonly resendOf?: unknown;
}): VoiceBridgeIdentity | undefined {
  return params.remoteBridge &&
    params.sendWhileRunning === undefined &&
    params.resendOf === undefined
    ? params.remoteBridge
    : undefined;
}

export function deviceStartOf(params: {
  readonly scope: { readonly workspaceId: string };
  readonly remoteBridge?: VoiceBridgeIdentity;
  readonly sendWhileRunning?: unknown;
  readonly resendOf?: unknown;
  readonly stagePrompt?: unknown;
  readonly mainHosted?: unknown;
  readonly launchIntent?: Pick<CoreChatTurnLaunchIntent, 'billing'>;
  readonly planReviewApproval?: unknown;
  readonly trackedPlanImplementation?: unknown;
  readonly pairedFullWindow?: unknown;
}): ChatTurnDeviceStart | undefined {
  const { workspaceId } = params.scope;
  if (
    !pairedOpeningBridge(params) ||
    params.launchIntent?.billing?.from !== 'composer' ||
    params.stagePrompt !== undefined ||
    params.mainHosted !== undefined ||
    params.planReviewApproval !== undefined ||
    isBotProjectId(workspaceId) ||
    isWorkflowAssistantProject(workspaceId)
  )
    return undefined;
  if (params.trackedPlanImplementation === undefined) return 'message';
  return params.pairedFullWindow === true ? 'full_window_plan' : 'plan';
}

export function pairedRequestBinding<T extends Record<string, unknown>>(
  canonical: T,
): T {
  const bridge: unknown = canonical['remoteBridge'];
  const device =
    typeof bridge === 'object' &&
    bridge !== null &&
    'controllerDeviceId' in bridge &&
    typeof bridge.controllerDeviceId === 'string'
      ? bridge.controllerDeviceId
      : undefined;
  if (
    device === undefined ||
    canonical['sendWhileRunning'] !== undefined ||
    canonical['resendOf'] !== undefined
  )
    return canonical;
  const bound = { ...canonical, remoteBridge: { device } };
  Reflect.deleteProperty(bound, 'pairedFullWindow');
  return bound;
}

export type PairedRetryOutcome =
  | { readonly kind: 'replay' }
  | {
      readonly kind: 'applied';
      readonly revision: number;
      readonly launchReceipt: DaemonChatTurnLaunchReceipt;
    }
  | { readonly kind: 'unserved' }
  | { readonly kind: 'conflict' }
  | { readonly kind: 'failed' };

export interface PairedRetryRequest {
  readonly scope: ScopeKey;
  readonly chatId: string;
  readonly messageId: string;
  readonly text: string;
  readonly remoteBridge: VoiceBridgeIdentity;
  readonly intent?: CoreChatTurnLaunchIntent;
  readonly planImplementation?: PlanImplementation;
  readonly planFromFullWindow?: true;
  readonly signInPauseOf?: (saved: string | undefined) => string | undefined;
}

function sameBridge(a: VoiceBridgeIdentity, b: VoiceBridgeIdentity): boolean {
  return stableStringify(a) === stableStringify(b);
}

export async function retryPairedOpening(
  repository: ChatStateV2Repository,
  attempts: DaemonChatTurnAttempts,
  request: PairedRetryRequest,
): Promise<PairedRetryOutcome> {
  const { scope, chatId, messageId, remoteBridge } = request;
  const opened = await repository.hasMutation(
    scope,
    chatId + ':' + messageId + ':accepted',
  );
  let outcome: PairedRetryOutcome | undefined;
  const commit = await repository.transactWith(
    scope,
    (current, revision, transaction) => {
      outcome = undefined;
      const tab = current.tabsFile.tabs.find(({ id }) => id === chatId);
      if (!tab || tab.kind === 'file' || tab.readOnly) return [];
      const view = transaction.turnLaunchAttempts;
      const newest = view?.forMessage(chatId, messageId);
      if (!view || !newest) return [];
      const runtime = current.runtimeByChatId[chatId];
      if (
        newest.stagedTextDigest === undefined ||
        newest.stagedTextDigest !== textDigest(request.text) ||
        !newest.remoteBridge ||
        newest.remoteBridge.controllerDeviceId !==
          remoteBridge.controllerDeviceId ||
        newest.queueEntryId !== undefined ||
        newest.queuedBehindHost !== undefined ||
        newest.pairedSender !== undefined ||
        newest.agentSend !== undefined ||
        newest.agentSent !== undefined
      )
        return [];
      const unopenedEnd =
        newest.state === 'stopped' || newest.state === 'rejected';
      if (
        newest.state === 'accepted' ||
        newest.state === 'ended' ||
        steerRow(tab.inputDelivery, messageId) ||
        (runtime?.queuedMessages ?? []).some(
          (row) => row.request.userMessageId === messageId,
        ) ||
        transaction.hasRemovedMessage(messageId)
      )
        return [];
      if (tab.messages.some(({ id }) => id === messageId)) {
        if (unopenedEnd && !opened) outcome = { kind: 'failed' };
        return [];
      }
      const fromFullWindow =
        request.planFromFullWindow === true &&
        newest.planFromFullWindow === true;
      const same =
        sameBridge(newest.remoteBridge, remoteBridge) &&
        fromFullWindow === (newest.planFromFullWindow === true);
      if (opened || (newest.claim !== undefined && !unopenedEnd)) {
        if (!same) outcome = { kind: 'conflict' };
        return [];
      }
      const waiting = newest.state === 'admitted';
      if (waiting && same) return [];
      if (!waiting && !unopenedEnd) return [];
      const signInPause = request.signInPauseOf?.(
        runtime?.queuedMessages?.find(
          (row) => row.authenticationAttemptId !== undefined,
        )?.authenticationAttemptId,
      );
      if (
        (runtime !== undefined && UNFINISHED.has(runtime.status)) ||
        signInPause !== undefined
      ) {
        outcome = { kind: 'unserved' };
        return [];
      }
      if (waiting)
        view.put({
          ...newest,
          state: 'stopped',
          reason: 'generation_superseded',
        });
      const key: DaemonChatTurnAttemptKey = {
        scope,
        chatId,
        messageId,
        eventNamespace: newest.eventNamespace,
        admissionGeneration: view.nextGeneration(),
      };
      const launchReceipt = attempts.mint(transaction, {
        key,
        stagedTextDigest: newest.stagedTextDigest,
        stagedText: request.text,
        ...(newest.stagedFilesDigest !== undefined && {
          stagedFilesDigest: newest.stagedFilesDigest,
        }),
        ...stagedOriginsOf(newest),
        ...(request.planImplementation && {
          planImplementation: request.planImplementation,
          ...(fromFullWindow && { planFromFullWindow: true }),
          ...(newest.planLinksBefore && {
            planLinksBefore: newest.planLinksBefore,
          }),
        }),
        remoteBridge,
        ...(request.intent && { intent: request.intent }),
        ...(newest.sentOwner && { sentOwner: newest.sentOwner }),
      });
      outcome = { kind: 'applied', revision, launchReceipt };
      return [];
    },
    { source: 'renderer-command', chatIds: [chatId] },
  );
  if (!outcome) return { kind: 'replay' };
  return outcome.kind === 'applied'
    ? { ...outcome, revision: commit.revision }
    : outcome;
}
