import {
  portableTranscriptRows,
  withoutTurnFiles,
} from '@canopy/core-runtime/node/chat/state/services/chat-event-projection';
import {
  CORE_CHAT_ATTACHMENT_PREVIEW_MAX_BYTES,
  CoreChatContentReadResultSchema,
  CoreChatTranscriptPageResultSchema,
  CoreChatTranscriptBlocksPageResultSchema,
  CoreChatSendReceiptResultSchema,
  type CoreChatContentReadResult,
  type CoreChatTranscriptBlocksPageResult,
  type CoreChatSendReceiptResult,
  type CoreChatTranscriptPageResult,
  type CoreChatTranscriptSearchResult,
  type CoreChatToolOutputReadResult,
  type CoreChatVisualReadResult,
  type CoreChatAttachmentPreviewReadResult,
  type CanopyQueryHandlerMap,
  type CanopyWorkspaceScope,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
// CAN-9199: one limit shared with the daemon-bytes preview route.
import { acquireAttachmentPreviewRead } from '@canopy/core-runtime/node/chat/attachment-preview';
import { type CanopyHandlerContext } from '@canopy/core-runtime';
import type {
  ChatStateCommandPort,
  ChatStateLoadError,
  ChatTranscriptBlocksPage,
  ChatTranscriptSearchResult,
  ChatToolOutputResponse,
} from '@canopy/desktop-shared/types';
import type { TranscriptPage } from '@canopy/agent-transcript/transcript-storage';
import { getChatStateCommandPort } from '../ipc/chat-state';
import { IdentifierValidationError } from '../lib/identifier-validation-error';
import { fitBoundedBlockPage } from './bounded-block-page';
import { LOCAL_DESKTOP_AUTHORITY_ID } from './desktop-runtime-identity';
import { basename } from 'node:path';
import { isDaemonRoutableCaller } from './daemon-routable-caller';
import {
  isWorkflowChatScope,
  runWithWorkflowScopeAccess,
  selectedWorkflowSelectionRevisionNow,
  WorkflowChatScopeAccessError,
} from '../pipeline-editor/workflow-scope-access';
import { ChatVisualReadError } from '../lib/chat-visual-read-errors';
import type {
  AttachmentPreviewRootCandidate,
  ChatAttachmentPreviewSources,
} from '../lib/chat-attachment-preview';

export interface CoreChatReadServices {
  getPort(): ChatStateCommandPort | null;
  /**
   * Every folder a scope's chats store attachments in; the desktop's
   * attachment folders by default.
   */
  attachmentRoots?: ChatAttachmentPreviewSources['attachmentRoots'];
  /**
   * Folders previews never read from; by default the shared Bot
   * attachments folder (the Orchestrator home's).
   */
  excludedAttachmentRoots?: () => readonly string[];
  /**
   * Hears an attachment preview's host faults by stage and errno code (never
   * a path); the main-process log by default.
   */
  diagnoseAttachmentPreview?: (stage: string, code: string) => void;
  /**
   * Screens a picture before it is served, as the scoped file read screens
   * every file it shows: `hidden` when its bytes or its path hold a stored
   * secret, `unavailable` when that cannot be told. The desktop's secret
   * view by default.
   */
  screenAttachmentPreview?: (
    bytes: Uint8Array,
    paths: readonly string[],
  ) => Promise<'shown' | 'hidden' | 'unavailable'>;
}

export interface CoreChatReadCapture {
  requestId(): string | undefined;
  page(result: TranscriptPage): void;
  search(result: ChatTranscriptSearchResult): void;
  toolOutput(result: ChatToolOutputResponse): void;
  toolOutputPending(read: Promise<ChatToolOutputResponse>): void;
  /** A blocks page as stored, before its host paths are removed. */
  blocks?(result: ChatTranscriptBlocksPage): void;
}

type ChatReadHandlers = Pick<
  CanopyQueryHandlerMap<CanopyHandlerContext>,
  | 'core.chat.transcript.page'
  | 'core.chat.transcript.search'
  | 'core.chat.toolOutput.read'
  | 'core.chat.content.read'
  | 'core.chat.transcript.blocks.page'
  | 'core.chat.visual.read'
  | 'core.chat.attachmentPreview.read'
  | 'core.chat.send.receipt'
>;

/** Sources a visual read can name that no longer exist or never did. */
function isMissingVisualSource(error: unknown, chatId: string): boolean {
  return (
    error instanceof Error &&
    (error.message === `Unknown chat: ${chatId}` ||
      error.message === 'Standalone archive not found' ||
      error.message === 'Archived chat payloads have already been restored' ||
      /^Archived container .+ was not found$/.test(error.message))
  );
}

/** A revision this host does not advertise, refused before any read. */
export function unservedRevision(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'Desktop chats do not serve this revision.',
    details: { unsupported: ['revision'], reason: 'unserved' },
    retry: { kind: 'after_refresh', resource: 'core.runtime.manifest.get' },
  });
}

function visualOperationError(
  kind: 'not_found' | 'failed_precondition' | 'invalid_argument' | 'cancelled',
  message: string,
  error: unknown,
): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind,
      message,
      ...(kind === 'not_found'
        ? { code: 'core.chat.visual.read.notFound' }
        : kind === 'failed_precondition'
          ? { code: 'core.chat.visual.read.invalidState' }
          : {}),
      retry: { kind: 'never' },
    },
    error,
  );
}

/**
 * Visual reads use fixed messages: a storage or filesystem message can carry
 * a host path, which must not cross the portable boundary.
 */
function translateVisualError(error: unknown, chatId: string): never {
  if (error instanceof CanopyOperationError) throw error;
  if (error instanceof ChatVisualReadError)
    throw visualOperationError(
      error.reason === 'not_found' ? 'not_found' : 'failed_precondition',
      error.message,
      error,
    );
  if (error instanceof Error && error.name === 'AbortError')
    throw visualOperationError(
      'cancelled',
      'Chat visual read cancelled.',
      error,
    );
  if (isMissingVisualSource(error, chatId))
    throw visualOperationError('not_found', 'Chat visual not found.', error);
  if (error instanceof IdentifierValidationError)
    throw visualOperationError(
      'invalid_argument',
      'Invalid chat visual request.',
      error,
    );
  if (isChatStateLoadError(error))
    throw new CanopyOperationError(
      {
        kind:
          error.code === 'invalid_request'
            ? 'invalid_argument'
            : error.code === 'unavailable'
              ? 'unavailable'
              : 'failed_precondition',
        message: 'Chat state is unavailable for this visual read.',
        retry: { kind: 'never' },
      },
      error,
    );
  throw new CanopyOperationError(
    {
      kind: 'internal',
      message: 'Chat visual read failed.',
      retry: { kind: 'never' },
    },
    error,
  );
}

/**
 * Attachment preview reads use fixed messages and codes: a filesystem
 * message can carry a host path, which must not cross the portable boundary.
 */
async function translateAttachmentPreviewError(error: unknown): Promise<never> {
  if (error instanceof CanopyOperationError) throw error;
  const { ChatAttachmentPreviewError, attachmentPreviewRefusal } =
    await import('../lib/chat-attachment-preview');
  const previewError =
    error instanceof WorkflowChatScopeAccessError
      ? new ChatAttachmentPreviewError('refused')
      : error;
  if (previewError instanceof ChatAttachmentPreviewError)
    throw attachmentPreviewRefusal(previewError, error);
  if (isChatStateLoadError(error))
    throw new CanopyOperationError(
      {
        kind:
          error.code === 'unavailable' ? 'unavailable' : 'failed_precondition',
        message: 'Chat state is unavailable for this attachment read.',
        retry: { kind: 'never' },
      },
      error,
    );
  throw new CanopyOperationError(
    {
      kind: 'internal',
      message: 'Chat attachment preview read failed.',
      retry: { kind: 'never' },
    },
    error,
  );
}

/** Host diagnostics carry the stage and the errno code only, never a path. */
function diagnoseDesktop(stage: string, code: string): void {
  void import('../lib/main-process-logging').then(
    ({ logMainProcessError }) =>
      logMainProcessError(
        `[chat-state] attachment preview ${stage} failed (${code})`,
        undefined,
      ),
    () => undefined,
  );
}

/**
 * The desktop's folders a preview may read from, loaded on first use: a
 * worktree scope's attachments folder while its file-browser roots list it;
 * none for a Bot, the Orchestrator or a Cowork Work Entry.
 */
async function desktopAttachmentRoots(scope: {
  projectId: string;
  worktreeId: string;
}): Promise<readonly AttachmentPreviewRootCandidate[]> {
  const { listAttachmentPreviewRoots } =
    await import('../lib/attachment-preview-roots');
  return listAttachmentPreviewRoots(scope.projectId, scope.worktreeId);
}

/**
 * The desktop's secret view over a picture's bytes, exactly as
 * `file:read-content` applies it to an image it shows (`withSecretSafeView`
 * in `ipc/file-preview.ts`).
 */
export async function desktopScreenAttachmentPreview(
  bytes: Uint8Array,
  paths: readonly string[],
): Promise<'shown' | 'hidden' | 'unavailable'> {
  const { secretSafeView, SecretViewHiddenError } =
    await import('../agent-secrets/view-redaction');
  try {
    await secretSafeView({ kind: 'bytes', bytes, paths: [...paths] });
    return 'shown';
  } catch (error) {
    return error instanceof SecretViewHiddenError ? 'hidden' : 'unavailable';
  }
}

/** The shared Bot attachments folder, which previews never read. */
async function desktopExcludedAttachmentRoots(): Promise<readonly string[]> {
  const { sharedBotAttachmentsDirCandidates } =
    await import('../lib/agent-attachments');
  return sharedBotAttachmentsDirCandidates();
}

function requireScope(scope: CanopyWorkspaceScope): {
  projectId: string;
  worktreeId: string;
  chatId: string;
} {
  if (!scope.workspaceId || !scope.worktreeId || !scope.chatId) {
    throw new CanopyOperationError({
      kind: 'invalid_argument',
      message: 'Chat reads require workspaceId, worktreeId and chatId.',
      retry: { kind: 'never' },
    });
  }
  if (
    scope.targetId !== undefined ||
    (scope.authorityId !== undefined &&
      scope.authorityId !== LOCAL_DESKTOP_AUTHORITY_ID)
  ) {
    throw new CanopyOperationError({
      kind: 'capability_unavailable',
      message: 'The selected chat authority or target is unavailable.',
      retry: { kind: 'never' },
    });
  }
  return {
    projectId: scope.workspaceId,
    worktreeId: scope.worktreeId,
    chatId: scope.chatId,
  };
}

function requirePort(services: CoreChatReadServices): ChatStateCommandPort {
  const port = services.getPort();
  if (!port) {
    throw new CanopyOperationError({
      kind: 'unavailable',
      message: 'The chat state service is temporarily unavailable.',
      retry: { kind: 'same_request' },
    });
  }
  return port;
}

function isChatStateLoadError(
  error: unknown,
): error is Error & ChatStateLoadError {
  if (!(error instanceof Error)) return false;
  const code = 'code' in error ? error.code : undefined;
  return (
    error.name === 'ChatStateLoadError' &&
    (code === 'recovery_error' ||
      code === 'unavailable' ||
      code === 'invalid_request')
  );
}

function translateError(error: unknown, chatId?: string): never {
  if (error instanceof CanopyOperationError) throw error;
  const detail = error instanceof Error ? error.message : '';
  const message = detail ? detail.slice(0, 4096) : 'Chat read failed.';
  const kind =
    error instanceof IdentifierValidationError ||
    [
      'Invalid transcript page cursor',
      'Unknown transcript turn',
      'Invalid turn page cursor',
      'Invalid transcript block range',
      'Invalid tool output range',
      'Tool output offset splits a UTF-8 character',
      'Tool output offset splits a UTF-16 code unit',
    ].includes(detail)
      ? 'invalid_argument'
      : [
            'Unknown child stream',
            'Transcript message not found',
            'Transcript field has no stored body for this row',
            'Standalone archive not found',
          ].includes(detail) ||
          (chatId !== undefined && detail === `Unknown chat: ${chatId}`)
        ? 'not_found'
        : detail === 'Stale transcript stream cursor' ||
            detail === 'Stale transcript blocks cursor'
          ? 'failed_precondition'
          : isChatStateLoadError(error)
            ? error.code === 'invalid_request'
              ? 'invalid_argument'
              : error.code === 'unavailable'
                ? 'unavailable'
                : 'failed_precondition'
            : error instanceof Error && error.name === 'AbortError'
              ? 'cancelled'
              : 'internal';
  throw new CanopyOperationError(
    {
      kind,
      ...(detail === 'Stale transcript blocks cursor'
        ? { code: 'core.chat.transcript.blocks.page.staleCursor' }
        : {}),
      message,
      retry: { kind: 'never' },
    },
    error,
  );
}

function portablePage(
  page: TranscriptPage,
  primaryRaw: boolean,
): ReturnType<typeof CoreChatTranscriptPageResultSchema.parse> {
  const rows = portableTranscriptRows(page, primaryRaw);
  const projectMessage = (
    message: TranscriptPage['messages'][number],
  ): Record<string, unknown> => ({
    ...message,
    blocks: portableBlocks(message.blocks),
  });
  const serialized = JSON.stringify(
    {
      ...page,
      turns: page.turns?.map(withoutTurnFiles),
      messages: rows.messages.map(projectMessage),
      ...(rows.messageOrdinals
        ? { messageOrdinals: rows.messageOrdinals }
        : {}),
      latestHumanMessage:
        page.latestHumanMessage && !page.latestHumanMessage.hidden
          ? projectMessage(page.latestHumanMessage)
          : undefined,
    },
    (key: string, value: unknown): unknown =>
      HOST_PATH_FIELDS.includes(key) ? undefined : value,
  );
  return CoreChatTranscriptPageResultSchema.parse(JSON.parse(serialized));
}

/**
 * Child pages cross the renderer relay, whose replies are capped at 1 MiB.
 * The backend already keeps a page's rows within 768 KiB; this is the guard
 * on the whole result, so an oversized page fails here, not in the relay.
 */
const CHILD_PAGE_RESULT_BYTES = 960_000;

const HOST_PATH_FIELDS = [
  'absolutePath',
  'attachmentPath',
  'attachmentPaths',
  'attachmentPromptContexts',
];

function portableBlocks(blocks: readonly unknown[]): unknown[] {
  const project = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(project);
    if (typeof value !== 'object' || value === null) return value;
    const imageBlock = 'type' in value && value.type === 'image';
    const compactionBlock = 'type' in value && value.type === 'compaction_info';
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => {
          if (HOST_PATH_FIELDS.includes(key)) return false;
          if (imageBlock && key === 'path') return false;
          if (compactionBlock && key === 'transcriptPath') return false;
          return true;
        })
        .map(([key, child]) => [key, project(child)]),
    );
  };
  return blocks.map(project);
}

export function createCoreChatReadAdapter(
  services: CoreChatReadServices = { getPort: getChatStateCommandPort },
  capture?: CoreChatReadCapture,
): ChatReadHandlers {
  return {
    'core.chat.send.receipt': async (
      params,
    ): Promise<CoreChatSendReceiptResult> => {
      try {
        const chatScope = requireScope(params.scope);
        const port = requirePort(services);
        const identity = params.identity
          ? { chatId: chatScope.chatId, ...params.identity }
          : undefined;
        let receipt;
        if (identity && port.getRemoteControlSendReceipt) {
          const probe = await port.getRemoteControlSendReceipt({
            projectId: chatScope.projectId,
            worktreeId: chatScope.worktreeId,
            commandId: params.commandId,
            identity,
          });
          if (probe.outcome !== 'matched') return { outcome: probe.outcome };
          receipt = probe.receipt;
        } else {
          if (!port.getCommandReceipt) {
            throw new CanopyOperationError({
              kind: 'capability_unavailable',
              message: 'Chat send receipts are unavailable.',
              retry: { kind: 'never' },
            });
          }
          receipt = await port.getCommandReceipt({
            projectId: chatScope.projectId,
            worktreeId: chatScope.worktreeId,
            commandId: params.commandId,
          });
          if (!receipt) return { outcome: 'missing' };
          if (
            receipt.entityId !== chatScope.chatId ||
            !receipt.messageId ||
            (receipt.portalSend &&
              receipt.portalSend.chatId !== chatScope.chatId) ||
            (identity &&
              (receipt.messageId !== identity.userMessageId ||
                !receipt.portalSend ||
                receipt.portalSend.fingerprint !== identity.fingerprint))
          ) {
            return { outcome: 'conflict' };
          }
        }
        return CoreChatSendReceiptResultSchema.parse({
          outcome: 'matched',
          receipt: {
            commandId: receipt.commandId,
            revision: receipt.revision,
            outcome: receipt.outcome,
            ...(receipt.entityId ? { entityId: receipt.entityId } : {}),
            ...(receipt.messageId ? { messageId: receipt.messageId } : {}),
          },
        });
      } catch (error) {
        return translateError(error, params.scope.chatId);
      }
    },
    // The dispatcher enforces strict read schemas. Remove wire-only fields
    // and supply the trusted local scope and request id at the port boundary.
    'core.chat.transcript.page': async ({
      scope,
      revision,
      ...request
    }): Promise<CoreChatTranscriptPageResult> => {
      // A cloud chat's meters (CAN-6509); desktop advertises no revision.
      if (revision !== undefined) throw unservedRevision();
      try {
        const chatScope = requireScope(scope);
        const result = await requirePort(services).getTranscriptPage({
          ...request,
          ...chatScope,
        });
        capture?.page(result);
        const page = portablePage(
          result,
          request.view === undefined && request.target?.kind !== 'delegation',
        );
        if (
          request.target?.kind === 'delegation' &&
          Buffer.byteLength(JSON.stringify(page), 'utf8') >
            CHILD_PAGE_RESULT_BYTES
        )
          throw new CanopyOperationError({
            kind: 'resource_exhausted',
            message: 'The child transcript page is too large to return.',
            retry: { kind: 'never' },
          });
        return page;
      } catch (error) {
        if (
          error instanceof Error &&
          error.message === 'Stale transcript stream cursor'
        )
          throw new CanopyOperationError(
            {
              kind: 'failed_precondition',
              code: 'core.chat.transcript.page.staleCursor',
              message: error.message,
              retry: { kind: 'never' },
            },
            error,
          );
        return translateError(error, scope.chatId);
      }
    },
    'core.chat.transcript.search': async (
      { scope, ...request },
      context,
    ): Promise<CoreChatTranscriptSearchResult> => {
      try {
        const chatScope = requireScope(scope);
        const result = await requirePort(services).searchTranscript(
          {
            ...request,
            ...chatScope,
            requestId: capture?.requestId() ?? context.requestId,
          },
          context.signal,
        );
        capture?.search(result);
        return result;
      } catch (error) {
        return translateError(error, scope.chatId);
      }
    },
    'core.chat.toolOutput.read': async (
      { scope, ...request },
      context,
    ): Promise<CoreChatToolOutputReadResult> => {
      try {
        const chatScope = requireScope(scope);
        const read = requirePort(services).readToolOutput(
          {
            ...request,
            ...chatScope,
            requestId: capture?.requestId() ?? context.requestId,
          },
          context.signal,
        );
        capture?.toolOutputPending(read);
        const result = await read;
        capture?.toolOutput(result);
        return result;
      } catch (error) {
        return translateError(error, scope.chatId);
      }
    },
    'core.chat.content.read': async (
      { scope, ...request },
      context,
    ): Promise<CoreChatContentReadResult> => {
      try {
        const chatScope = requireScope(scope);
        const port = requirePort(services);
        if (!port.readTranscriptContent) {
          throw new CanopyOperationError({
            kind: 'capability_unavailable',
            message: 'Transcript content reads are unavailable.',
            retry: { kind: 'never' },
          });
        }
        const result = await port.readTranscriptContent(
          {
            ...request,
            ...chatScope,
            requestId: capture?.requestId() ?? context.requestId,
          },
          context.signal,
        );
        return CoreChatContentReadResultSchema.parse(result);
      } catch (error) {
        return translateError(error, scope.chatId);
      }
    },
    'core.chat.transcript.blocks.page': async (
      { scope, projection, ...request },
      context,
    ): Promise<CoreChatTranscriptBlocksPageResult> => {
      try {
        const chatScope = requireScope(scope);
        const port = requirePort(services);
        if (!port.getTranscriptBlocks) {
          throw new CanopyOperationError({
            kind: 'capability_unavailable',
            message: 'Transcript block reads are unavailable.',
            retry: { kind: 'never' },
          });
        }
        const storedRequest = { ...request, ...chatScope };
        const read = port.getTranscriptBlocks.bind(port);
        if (projection === 'bounded-v1') {
          return await fitBoundedBlockPage(storedRequest, read, context.signal);
        }
        const result = await read(storedRequest, context.signal);
        capture?.blocks?.(result);
        return CoreChatTranscriptBlocksPageResultSchema.parse({
          ...result,
          blocks: portableBlocks(result.blocks),
        });
      } catch (error) {
        return translateError(error, scope.chatId);
      }
    },
    'core.chat.attachmentPreview.read': async (
      params,
      context,
    ): Promise<CoreChatAttachmentPreviewReadResult> => {
      const release = acquireAttachmentPreviewRead();
      try {
        if (release === undefined)
          throw new CanopyOperationError({
            kind: 'unavailable',
            message: 'Too many attachment previews are being read.',
            retry: { kind: 'same_request' },
          });
        const chatScope = requireScope(params.scope);
        const port = requirePort(services);
        const readRecord = port.readMessageAttachmentPaths?.bind(port);
        if (readRecord === undefined)
          throw new CanopyOperationError({
            kind: 'unavailable',
            message: 'This chat host does not read attachment previews.',
            retry: { kind: 'never' },
          });
        const scope = {
          projectId: chatScope.projectId,
          worktreeId: chatScope.worktreeId,
        };
        if (isWorkflowChatScope(scope.projectId, scope.worktreeId)) {
          const {
            ChatAttachmentPreviewError,
            sniffAttachmentPreviewMediaType,
          } = await import('../lib/chat-attachment-preview');
          if (
            context.caller?.principalId !== 'local-desktop-user' ||
            !isDaemonRoutableCaller(context.caller)
          ) {
            throw new ChatAttachmentPreviewError('refused');
          }
          const revision = selectedWorkflowSelectionRevisionNow();
          const result = await runWithWorkflowScopeAccess(scope, async () => {
            const record = await readRecord({
              ...chatScope,
              messageId: params.messageId,
            });
            if (record.kind === 'unavailable')
              throw new ChatAttachmentPreviewError('unavailable');
            if (!record.attachmentPaths?.includes(params.path))
              throw new ChatAttachmentPreviewError('not-attachment');

            const { getWorkflowAttachmentStore } =
              await import('../pipeline-editor/workflow-attachments');
            const store = getWorkflowAttachmentStore();
            const name = basename(params.path);
            if (store.blobPath(scope.worktreeId, name) !== params.path)
              throw new ChatAttachmentPreviewError('refused');
            const metadata = await store.readMetadata(scope.worktreeId, name);
            if (!metadata) throw new ChatAttachmentPreviewError('missing');
            if (metadata.sizeBytes > CORE_CHAT_ATTACHMENT_PREVIEW_MAX_BYTES)
              throw new ChatAttachmentPreviewError('too-large');
            const attachment = await store.read(scope.worktreeId, name);
            if (!attachment) throw new ChatAttachmentPreviewError('missing');
            const { bytes } = attachment;
            if (bytes.byteLength > CORE_CHAT_ATTACHMENT_PREVIEW_MAX_BYTES)
              throw new ChatAttachmentPreviewError('too-large');
            const mediaType = sniffAttachmentPreviewMediaType(bytes);
            if (!mediaType)
              throw new ChatAttachmentPreviewError('unsupported-type');
            const screened = await (
              services.screenAttachmentPreview ?? desktopScreenAttachmentPreview
            )(bytes, [params.path]);
            if (screened === 'hidden')
              throw new ChatAttachmentPreviewError('refused');
            if (screened === 'unavailable')
              throw new ChatAttachmentPreviewError('unavailable');
            return {
              mediaType,
              data: bytes.toString('base64'),
              byteLength: bytes.byteLength,
            };
          });
          if (context.signal?.aborted)
            throw new ChatAttachmentPreviewError('cancelled');
          if (selectedWorkflowSelectionRevisionNow() !== revision)
            throw new ChatAttachmentPreviewError('refused');
          return result;
        }
        const diagnose = services.diagnoseAttachmentPreview ?? diagnoseDesktop;
        // A scope whose folders cannot be resolved grants no folder.
        let roots: readonly AttachmentPreviewRootCandidate[];
        try {
          roots = services.attachmentRoots
            ? services.attachmentRoots(scope)
            : await desktopAttachmentRoots(scope);
        } catch {
          diagnose('attachment-root', 'resolve-failed');
          roots = [];
        }
        const { readChatAttachmentPreview, ChatAttachmentPreviewError } =
          await import('../lib/chat-attachment-preview');
        // A scope with no folder of its own (a Bot or the Orchestrator,
        // whose attachments live in a Bot home) is refused
        // before its record is read, whether or not its chats are loaded.
        if (roots.length === 0) throw new ChatAttachmentPreviewError('refused');
        // Fails closed: without the shared Bot folder's location, no
        // preview can be told apart from it, so none is served.
        let excluded: readonly string[];
        try {
          excluded = services.excludedAttachmentRoots
            ? services.excludedAttachmentRoots()
            : await desktopExcludedAttachmentRoots();
        } catch {
          diagnose('attachment-root', 'exclusion-resolve-failed');
          throw new ChatAttachmentPreviewError('refused');
        }
        const preview = await readChatAttachmentPreview(
          {
            attachmentPaths: async (target) => {
              const record = await readRecord(target);
              if (record.kind === 'unavailable')
                throw new ChatAttachmentPreviewError('unavailable');
              return record.attachmentPaths;
            },
            attachmentRoots: () => roots,
            excludedRoots: () => excluded,
          },
          { ...chatScope, messageId: params.messageId, path: params.path },
          { signal: context.signal, diagnose },
        );
        // Screened like the scoped file read: a picture holding a stored
        // secret is refused, and one that cannot be screened is unavailable.
        const screened = await (
          services.screenAttachmentPreview ?? desktopScreenAttachmentPreview
        )(preview.bytes, [params.path]);
        if (screened === 'hidden')
          throw new ChatAttachmentPreviewError('refused');
        if (screened === 'unavailable')
          throw new ChatAttachmentPreviewError('unavailable');
        if (context.signal?.aborted)
          throw new ChatAttachmentPreviewError('cancelled');
        // One copy, into base64; the bytes are not copied first.
        const bytes = Buffer.from(
          preview.bytes.buffer,
          preview.bytes.byteOffset,
          preview.bytes.byteLength,
        );
        return {
          mediaType: preview.mediaType,
          data: bytes.toString('base64'),
          byteLength: bytes.byteLength,
        };
      } catch (error) {
        return await translateAttachmentPreviewError(error);
      } finally {
        release?.();
      }
    },
    'core.chat.visual.read': async (
      params,
      context,
    ): Promise<CoreChatVisualReadResult> => {
      try {
        const chatScope = requireScope(params.scope);
        const result = await requirePort(services).readVisual(
          {
            ...chatScope,
            ...(params.archivedContainerId === undefined
              ? {}
              : { archivedContainerId: params.archivedContainerId }),
            ...(params.standaloneHistory === undefined
              ? {}
              : { standaloneHistory: params.standaloneHistory }),
            messageId: params.messageId,
            toolUseId: params.toolUseId,
            reference: params.reference,
            offset: params.offset,
            limit: params.limit,
          },
          context.signal,
        );
        return {
          data: Buffer.from(result.bytes).toString('base64'),
          offset: result.offset,
          length: result.length,
          byteLength: result.byteLength,
          sha256: result.sha256,
        };
      } catch (error) {
        return translateVisualError(error, params.scope.chatId);
      }
    },
  };
}
