import type {
  ApprovalRequestEvent,
  ApprovalsApi,
  ChatApi,
  ChatCancelRequest,
  ChatCancelResult,
  SecretRequestSettleResponse,
} from '@canopy/desktop-shared/types';
import { CoreCoworkRequestError } from '@canopy/app-state/core-cowork';
import {
  isPairedComputerId,
  parseAuthorityQualifiedId,
} from '@canopy/protocol/authority-qualified-id';
import { isWebCoreScope } from '@/lib/chat-authority';
import { reportUnhandledRendererRejection } from '@/lib/renderer-error-logging';
import { pairedComputerChatBackend } from './paired-computer';
import { webCoreChatBackend } from './web-core';

export interface ChatBackendCancelResult extends Omit<
  ChatCancelResult,
  'outcome'
> {
  outcome?: ChatCancelResult['outcome'] | 'not_stopped';
}

export interface ChatBackendCancelRequest extends ChatCancelRequest {
  readonly attempt?: number;
}

export type ChatBackendChatApi = ChatBackendChatIo & {
  cancel(req: ChatBackendCancelRequest): Promise<ChatBackendCancelResult>;
};

type ChatBackendChatIo = Pick<
  ChatApi,
  | 'activeSessions'
  | 'archiveTab'
  | 'cancelDeferredToolsReload'
  | 'cancelTranscriptSearch'
  | 'cancelQueuedMessage'
  | 'changeModel'
  | 'command'
  | 'editQueuedMessage'
  | 'flushScope'
  | 'forceQueuedMessage'
  | 'forkCodexThread'
  | 'forkOpenWorktreeTabs'
  | 'generateHandoffSummary'
  | 'getChatQueueSnapshot'
  | 'getState'
  | 'getTranscriptPage'
  | 'loadArchives'
  | 'loadTabs'
  | 'markAllArchivesRead'
  | 'markArchiveRead'
  | 'onChatEvent'
  | 'onChatQueueUpdated'
  | 'onStateChanged'
  | 'onTabDescriptionUpdated'
  | 'preparePlanFileSystemInstruction'
  | 'readArchive'
  | 'resetToPoint'
  | 'restoreArchive'
  | 'resumeStoppedTurn'
  | 'searchTranscript'
  | 'sendMessage'
  | 'setQueuedHookChatInterfaceMode'
  | 'setQueuedMessageEditLock'
  | 'setStateScopes'
  | 'toggleCodexFastMode'
  | 'togglePlanMode'
  | 'toggleThinkingLevel'
  | 'updatePlugins'
>;

export type ChatBackendApprovalsApi = Omit<
  Pick<
    ApprovalsApi,
    | 'dismiss'
    | 'getResolvedDefault'
    | 'onAutoResolved'
    | 'onCancelled'
    | 'onRequest'
    | 'pendingRequests'
    | 'respond'
    | 'respondSecretInput'
    | 'setMode'
  >,
  'pendingRequests'
> & {
  pendingRequests(scope?: ChatBackendScope): Promise<ApprovalRequestEvent[]>;
};

export interface ChatBackendSecretRequestApi {
  submit(req: {
    readonly chatId: string;
    readonly requestId: string;
    readonly values: Readonly<Record<string, string>>;
    readonly useHeld: readonly string[];
  }): Promise<SecretRequestSettleResponse>;
  decline(req: {
    readonly chatId: string;
    readonly requestId: string;
  }): Promise<SecretRequestSettleResponse>;
}

export interface ChatBackend {
  readonly chat: ChatBackendChatApi;
  readonly approvals: ChatBackendApprovalsApi;
  readonly secretRequests: ChatBackendSecretRequestApi;
}

export interface ChatBackendScope {
  readonly projectId: string;
}

type LocalChatBackend = ChatBackend & {
  readonly chat: ChatApi;
  readonly approvals: ApprovalsApi;
};

const localBackend: LocalChatBackend = {
  get chat(): ChatApi {
    return window.api.chat;
  },
  get approvals(): ApprovalsApi {
    return window.api.approvals;
  },
  secretRequests: {
    submit: ({ requestId, values, useHeld }) =>
      localBackend.chat.submitSecretRequest({
        requestId,
        values: { ...values },
        useHeld: [...useHeld],
      }),
    decline: ({ requestId }) =>
      localBackend.chat.declineSecretRequest({ requestId }),
  },
};

export function isCapabilityUnavailable(error: unknown): boolean {
  if (error instanceof CoreCoworkRequestError)
    return error.payload.kind === 'capability_unavailable';
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'capability_unavailable'
  );
}

export function ignoreUnavailable(error: unknown): undefined {
  if (isCapabilityUnavailable(error)) return undefined;
  throw error;
}

export function reportUnlessUnavailable(error: unknown): void {
  if (!isCapabilityUnavailable(error)) reportUnhandledRendererRejection(error);
}

export function chatBackendFor(scope: ChatBackendScope): ChatBackend {
  if (isWebCoreScope(scope.projectId)) return webCoreChatBackend();
  if (isPairedComputerId(scope.projectId)) return pairedComputerChatBackend();
  return localBackend;
}

export function chatApprovalAuthorityKey(scope: ChatBackendScope): string {
  const parsed = parseAuthorityQualifiedId(scope.projectId);
  if (parsed?.authority.kind === 'paired-computer') {
    return `paired:${parsed.authority.deviceId}`;
  }
  if (isWebCoreScope(scope.projectId)) return 'web-core';
  return 'local';
}

export function servesTurnPages(scope: ChatBackendScope): boolean {
  return !isWebCoreScope(scope.projectId);
}

export function chatBackends(): readonly ChatBackend[] {
  return [localBackend, webCoreChatBackend(), pairedComputerChatBackend()];
}

export function subscribeEachChatBackend(
  subscribe: (backend: ChatBackend) => (() => void) | undefined,
): () => void {
  const unsubscribes = chatBackends().flatMap((backend) => {
    const unsubscribe = subscribe(backend);
    return unsubscribe === undefined ? [] : [unsubscribe];
  });
  return (): void => {
    for (const unsubscribe of unsubscribes) unsubscribe();
  };
}

export function localChatBackend(): LocalChatBackend {
  return localBackend;
}
