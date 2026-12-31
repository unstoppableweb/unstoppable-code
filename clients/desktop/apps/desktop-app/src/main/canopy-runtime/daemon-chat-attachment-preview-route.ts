import { basename, join } from 'node:path';
import type { CanopyHandlerContext } from '@canopy/core-runtime';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type { AgentHostRoute } from '@canopy/desktop-shared/node/agent-host-route/selector';
import {
  acquireAttachmentPreviewRead,
  sniffAttachmentPreviewMediaType as sniffPreviewMediaType,
} from '@canopy/core-runtime/node/chat/attachment-preview';
import { WORKFLOW_ATTACHMENT_NAME } from '@canopy/core-runtime/node/workflow/attachment-blobs';
import {
  CORE_CHAT_ATTACHMENT_PREVIEW_MAX_BYTES,
  type CanopyQueryHandler,
} from '@canopy/protocol/canopy-core';
import {
  getWorkflowAssistantAttachmentsDir,
  getWorktreeAttachmentsDir,
} from '../lib/paths';
import {
  selectedWorkflowSelectionRevisionNow,
  WorkflowChatScopeAccessError,
} from '../pipeline-editor/workflow-scope-access';
import type { ElectronDaemonClient } from './electron-daemon-host';
import { openDaemonChatSession } from './daemon-chat-session';
import { remoteBridgeOfCaller } from './desktop-ipc-caller';
import { isDaemonRoutableWindowCaller } from './daemon-routable-caller';
import {
  onDaemonSession,
  readChatOnDaemon,
  resolveChatStateReadRoute,
  type ChatScopeGuard,
  type DaemonChatRead,
} from './daemon-chat-route';

export type ChatAttachmentPreviewScreen = (
  bytes: Uint8Array,
  paths: readonly string[],
) => Promise<'shown' | 'hidden' | 'unavailable'>;

export interface ChatAttachmentPreviewRoute {
  readonly route?: () => AgentHostRoute;
  readonly daemon?: DaemonChatRead<'core.chat.attachmentPreview.bytes'>;
  readonly tellAccount?: () => Promise<unknown>;
}

const ACCOUNT_WAIT_MS = 2_000;
const ACCOUNT_RETELL_MS = 60_000;

const previewSession = (): Promise<ElectronDaemonClient> =>
  openDaemonChatSession('electron-main:chat-attachment-preview', [
    'core.chat.read',
  ]);

function previewRefusal(
  kind: 'failed_precondition' | 'unavailable' | 'cancelled',
): CanopyOperationError {
  return new CanopyOperationError({
    kind,
    ...(kind === 'failed_precondition' && {
      code: 'core.chat.attachmentPreview.read.refused',
    }),
    message:
      kind === 'failed_precondition'
        ? 'The attachment file cannot be read.'
        : kind === 'unavailable'
          ? 'Chat state is unavailable for this attachment read.'
          : 'The attachment read was cancelled.',
    retry: { kind: 'never' },
  });
}

interface AccountTelling {
  readonly startedAt: number;
  readonly waited: Promise<void>;
}

function shortWait(tell: () => Promise<unknown>): () => Promise<void> {
  let latest: AccountTelling | undefined;
  return () => {
    const startedAt = performance.now();
    if (latest && startedAt - latest.startedAt < ACCOUNT_RETELL_MS)
      return latest.waited;
    const telling: AccountTelling = {
      startedAt,
      waited: new Promise((resolve) => {
        const limit = setTimeout(resolve, ACCOUNT_WAIT_MS);
        void tell()
          .catch(() => undefined)
          .then(() => {
            clearTimeout(limit);
            if (latest === telling) latest = undefined;
            resolve();
          });
      }),
    };
    latest = telling;
    return telling.waited;
  };
}

const asksAgain = (error: unknown): boolean =>
  error instanceof CanopyOperationError &&
  error.payload.kind === 'unavailable' &&
  error.payload.retry.kind === 'same_request';

function listedAttachmentPath(
  scope: { readonly workspaceId: string; readonly worktreeId: string },
  listed: string,
): string {
  return /[/\\]/.test(listed)
    ? listed
    : join(
        getWorktreeAttachmentsDir(scope.workspaceId, scope.worktreeId),
        listed,
      );
}

function isWorkflowAttachmentPath(
  scope: { readonly worktreeId: string },
  path: string,
): boolean {
  const name = basename(path);
  return (
    WORKFLOW_ATTACHMENT_NAME.test(name) &&
    path === join(getWorkflowAssistantAttachmentsDir(), scope.worktreeId, name)
  );
}

export function routeChatAttachmentPreviewQuery(
  inProcess: CanopyQueryHandler<
    'core.chat.attachmentPreview.read',
    CanopyHandlerContext
  >,
  guard: ChatScopeGuard,
  screen: ChatAttachmentPreviewScreen,
  options: ChatAttachmentPreviewRoute = {},
  workflowScope?: (scope: {
    readonly workspaceId: string;
    readonly worktreeId: string;
  }) => boolean,
): CanopyQueryHandler<
  'core.chat.attachmentPreview.read',
  CanopyHandlerContext
> {
  const route = resolveChatStateReadRoute(options);
  const read =
    options.daemon ??
    onDaemonSession('core.chat.attachmentPreview.bytes', previewSession);
  const accountTold = shortWait(
    options.tellAccount ?? ((): Promise<void> => Promise.resolve()),
  );
  return async (request, context) => {
    if (route() !== 'daemon') return inProcess(request, context);
    const workflow = workflowScope?.(request.scope) === true;
    if (
      workflow
        ? !isDaemonRoutableWindowCaller(context.caller) ||
          !isWorkflowAttachmentPath(request.scope, request.path)
        : remoteBridgeOfCaller(context.caller)?.bridgeId == null
    )
      throw previewRefusal('failed_precondition');
    const revision = workflow ? selectedWorkflowSelectionRevisionNow() : null;
    const params = {
      ...request,
      path: workflow
        ? request.path
        : listedAttachmentPath(request.scope, request.path),
    };
    const release = acquireAttachmentPreviewRead();
    if (release === undefined)
      throw new CanopyOperationError({
        kind: 'unavailable',
        message: 'Too many attachment previews are being read.',
        retry: { kind: 'same_request' },
      });
    try {
      const result = await readChatOnDaemon(
        guard,
        'core.chat.attachmentPreview.bytes',
        workflow ? { ...params, path: basename(params.path) } : params,
        context,
        read,
      );
      const bytes = Buffer.from(result.data, 'base64');
      const mediaType = sniffPreviewMediaType(bytes);
      if (
        mediaType === null ||
        bytes.byteLength === 0 ||
        bytes.byteLength > CORE_CHAT_ATTACHMENT_PREVIEW_MAX_BYTES
      )
        throw previewRefusal('failed_precondition');
      const screened = await screen(bytes, [params.path]);
      if (screened === 'hidden') throw previewRefusal('failed_precondition');
      if (screened === 'unavailable') throw previewRefusal('unavailable');
      if (context.signal.aborted) throw previewRefusal('cancelled');
      if (workflow && selectedWorkflowSelectionRevisionNow() !== revision)
        throw previewRefusal('failed_precondition');
      return {
        mediaType,
        data: bytes.toString('base64'),
        byteLength: bytes.byteLength,
      };
    } catch (error) {
      if (workflow && asksAgain(error)) {
        release();
        await accountTold();
      }
      throw error instanceof WorkflowChatScopeAccessError
        ? previewRefusal('failed_precondition')
        : error;
    } finally {
      release();
    }
  };
}
