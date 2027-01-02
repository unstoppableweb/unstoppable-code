import type { ApprovalCheck } from '@canopy/desktop-shared/types';
import { browserUploadTargetMatchesCheck } from '@canopy/desktop-shared/lib/approval-engine';
import {
  BotApprovalRequestSchema,
  type BotApprovalRequest,
  type BotApprovalResolveResult,
  type BotApprovalRow,
  type BotUploadActionKey,
  type BotUploadRule,
} from '@canopy/protocol/canopy-core';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import {
  asStoredCall,
  botCallFingerprint,
} from '@canopy/core-runtime/node/bots/tool-mode';
import type { BotChat, BotUploadRoute } from '../app-advisor/bot-mode-gate';
import {
  DaemonTurnRequestUnhiddenError,
  hideForDaemonTurn,
} from '../approvals/daemon-turn-requests';
import type { TurnBotModeOrigins } from '../bots/bot-mode-origins';
import type { BotApprovalRouteFailure } from '../lib/daemon-bots-route';

export type { BotUploadActionKey };

export type BotUploadCheck = Extract<ApprovalCheck, { kind: 'browser-upload' }>;

export interface BotUploadApprovalInput {
  readonly chat: BotChat;
  readonly actionKey: BotUploadActionKey;
  readonly uploadId: string;
  readonly check: BotUploadCheck;
  readonly files: readonly {
    readonly name: string;
    readonly displayPath: string;
    readonly sizeBytes: number;
    readonly sha256?: string;
  }[];
  readonly signal?: AbortSignal;
}

export type BotUploadApprovalOutcome =
  | { readonly decision: 'allow' }
  | { readonly decision: 'deny'; readonly message: string };

export type BotUploadChat = BotChat & {
  readonly origins?: TurnBotModeOrigins;
};

export interface WorkflowUploadHost {
  readonly origins: TurnBotModeOrigins;
  refusalToAsk(): Promise<string | undefined>;
  onAwaiting(approvalId: string): void;
  onAnswered(): void;
  withdraw(): Promise<void>;
  mayAttach(): Promise<boolean>;
  stopping(): Promise<boolean>;
}

export interface BotUploadApprovalDeps {
  route(
    chat: BotUploadChat,
    actionKey: BotUploadActionKey,
  ): Promise<BotUploadRoute | 'blocked' | 'unavailable' | null>;
  evaluateChat(
    chat: BotChat,
    check: BotUploadCheck,
  ): Promise<'allow' | 'deny' | 'prompt' | 'unavailable'>;
  listUploadRules(): Promise<readonly BotUploadRule[] | null>;
  resolve(
    request: BotApprovalRequest,
    toolUseId: string,
  ): Promise<BotApprovalResolveResult | BotApprovalRouteFailure>;
  readRow(
    chat: BotChat,
    approvalId: string,
  ): Promise<BotApprovalRow | null | 'unavailable'>;
  onChanged(chat: BotChat, listener: () => void): () => void;
  readonly pollMs: number;
}

export const BOT_UPLOAD_DECLINED_MESSAGE = 'The upload was not approved.';
export const BOT_UPLOAD_DENY_RULE_MESSAGE =
  'A saved rule blocks this upload, so nothing was attached.';
export const BOT_UPLOAD_UNAVAILABLE_MESSAGE =
  "The upload approval couldn't be checked, so nothing was attached. Try the upload again.";
export const BOT_UPLOAD_BLOCKED_MESSAGE =
  "This Bot's mode doesn't allow uploads, so nothing was attached.";
export const BOT_UPLOAD_STOPPED_MESSAGE =
  'The upload stopped before it was approved, so nothing was attached.';

export const BOT_UPLOAD_EXPIRED_MESSAGE =
  'The upload request expired, so nothing was attached. Run it again to get a new request.';
export const BOT_UPLOAD_CANNOT_WAIT_MESSAGE =
  "This run can't wait for an answer, so nothing was attached.";

export const BOT_UPLOAD_MAX_ROWS = 3;

const liveUploads = new Map<string, number>();

function liveUploadKey(
  row: Pick<BotApprovalRow, 'chat' | 'fingerprint' | 'contextKey'>,
): string {
  return JSON.stringify([
    row.chat.projectId,
    row.chat.worktreeId,
    row.chat.chatId,
    row.fingerprint,
    row.contextKey,
  ]);
}

const workflowUploads = new Map<string, WorkflowUploadHost>();

function uploadChatKey(chat: BotChat): string {
  return JSON.stringify([chat.projectId, chat.worktreeId, chat.chatId]);
}

export function hostWorkflowUploads(
  chat: BotChat,
  host: WorkflowUploadHost,
): () => void {
  const key = uploadChatKey(chat);
  workflowUploads.set(key, host);
  return (): void => {
    if (workflowUploads.get(key) === host) workflowUploads.delete(key);
  };
}

export async function isWorkflowUploadStopping(
  chat: BotChat,
): Promise<boolean> {
  return (await workflowUploads.get(uploadChatKey(chat))?.stopping()) ?? false;
}

function routedChat(chat: BotChat): BotUploadChat {
  const host = workflowUploads.get(uploadChatKey(chat));
  return host === undefined ? chat : { ...chat, origins: host.origins };
}

function holdLiveUpload(request: BotApprovalRequest): () => void {
  const key = liveUploadKey(request);
  liveUploads.set(key, (liveUploads.get(key) ?? 0) + 1);
  let released = false;
  return (): void => {
    if (released) return;
    released = true;
    const count = (liveUploads.get(key) ?? 1) - 1;
    if (count > 0) liveUploads.set(key, count);
    else liveUploads.delete(key);
  };
}

export function isBotUploadWaiting(
  row: Pick<BotApprovalRow, 'chat' | 'fingerprint' | 'contextKey'>,
): boolean {
  return liveUploads.has(liveUploadKey(row));
}

const ALLOW: BotUploadApprovalOutcome = { decision: 'allow' };
const deny = (message: string): BotUploadApprovalOutcome => ({
  decision: 'deny',
  message,
});

export function botUploadToolUseId(uploadId: string): string {
  return `browser-upload:${uploadId}`;
}

function sameScope(rule: BotUploadRule, context: WorkspaceContext): boolean {
  return rule.scope.kind === 'organization'
    ? context.kind === 'organization' &&
        context.organizationId === rule.scope.organizationId
    : context.kind === 'personal';
}

export function botUploadRuleCovers(
  rule: BotUploadRule,
  botId: string,
  context: WorkspaceContext,
  check: BotUploadCheck,
): boolean {
  return (
    rule.botId === botId &&
    sameScope(rule, context) &&
    browserUploadTargetMatchesCheck(
      {
        origin: rule.origin,
        ...(rule.path === undefined ? {} : { path: rule.path }),
      },
      check,
    )
  );
}

export function botUploadRequest(
  input: BotUploadApprovalInput,
  route: BotUploadRoute,
): BotApprovalRequest {
  const bindsContents = workflowUploads.has(uploadChatKey(input.chat));
  const call = asStoredCall({
    action: {
      type: input.actionKey,
      origin: input.check.origin,
      topOrigin: input.check.topOrigin,
      files: input.files.map((file) => ({
        displayPath: file.displayPath,
        sizeBytes: file.sizeBytes,
        ...(bindsContents && file.sha256 !== undefined
          ? { sha256: file.sha256 }
          : {}),
      })),
    },
  });
  return BotApprovalRequestSchema.parse({
    botId: route.botId,
    chat: {
      projectId: input.chat.projectId,
      worktreeId: input.chat.worktreeId,
      chatId: input.chat.chatId,
    },
    surface: 'app-action',
    toolKey: 'dispatch_action',
    actionKey: input.actionKey,
    actionClass: route.actionClass,
    fingerprint: botCallFingerprint('dispatch_action', call),
    contextKey: route.contextKey,
    context:
      route.context.kind === 'organization'
        ? {
            kind: 'organization',
            organizationId: route.context.organizationId,
          }
        : { kind: 'personal' },
    requestedMode: route.mode,
    call,
    upload: {
      origin: input.check.origin,
      topOrigin: input.check.topOrigin,
      files: input.files.map((file) => ({
        name: file.name,
        displayPath: file.displayPath,
        sizeBytes: file.sizeBytes,
      })),
    },
  });
}

async function shownInput(
  input: BotUploadApprovalInput,
): Promise<BotUploadApprovalInput> {
  const { check, files } = await hideForDaemonTurn(input.chat, {
    check: input.check,
    files: input.files,
  });
  return { ...input, check, files };
}

async function waitForAnswer(
  input: BotUploadApprovalInput,
  approvalId: string,
  deps: BotUploadApprovalDeps,
): Promise<BotApprovalRow | null> {
  const signal = input.signal;
  for (;;) {
    if (signal?.aborted) return null;
    const row = await deps
      .readRow(input.chat, approvalId)
      .catch((): 'unavailable' => 'unavailable');
    if (row === null) return null;
    if (row !== 'unavailable' && row.state !== 'pending') return row;
    await new Promise<void>((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        stop();
        signal?.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, deps.pollMs);
      const stop = deps.onChanged(input.chat, done);
      signal?.addEventListener('abort', done, { once: true });
    });
  }
}

interface HeldResolve {
  readonly resolved: BotApprovalResolveResult | BotApprovalRouteFailure | null;
  readonly release: () => void;
}

async function resolveHeld(
  input: BotUploadApprovalInput,
  request: BotApprovalRequest,
  deps: BotUploadApprovalDeps,
): Promise<HeldResolve> {
  const release = holdLiveUpload(request);
  const resolved = await deps
    .resolve(request, botUploadToolUseId(input.uploadId))
    .catch((): null => null);
  if (resolved?.kind !== 'awaiting') release();
  return { resolved, release };
}

function chatDenied(
  checked: 'allow' | 'deny' | 'prompt' | 'unavailable',
): BotUploadApprovalOutcome | null {
  if (checked === 'deny') return deny(BOT_UPLOAD_DENY_RULE_MESSAGE);
  if (checked === 'unavailable') return deny(BOT_UPLOAD_UNAVAILABLE_MESSAGE);
  return null;
}

async function denyCheck(
  input: BotUploadApprovalInput,
  deps: BotUploadApprovalDeps,
): Promise<BotUploadApprovalOutcome | null> {
  return chatDenied(
    await deps
      .evaluateChat(input.chat, input.check)
      .catch((): 'unavailable' => 'unavailable'),
  );
}

async function modeCheck(
  input: BotUploadApprovalInput,
  deps: BotUploadApprovalDeps,
): Promise<BotUploadApprovalOutcome | null> {
  const route = await deps
    .route(routedChat(input.chat), input.actionKey)
    .catch((): 'unavailable' => 'unavailable');
  if (route === 'blocked') return deny(BOT_UPLOAD_BLOCKED_MESSAGE);
  if (route === null || route === 'unavailable')
    return deny(BOT_UPLOAD_UNAVAILABLE_MESSAGE);
  return null;
}

export async function approveBotUpload(
  input: BotUploadApprovalInput,
  deps: BotUploadApprovalDeps = DEFAULT_BOT_UPLOAD_APPROVAL_DEPS,
): Promise<BotUploadApprovalOutcome | null> {
  const route = await deps
    .route(routedChat(input.chat), input.actionKey)
    .catch((): 'unavailable' => 'unavailable');
  if (route === null) return null;
  if (route === 'unavailable') return deny(BOT_UPLOAD_UNAVAILABLE_MESSAGE);
  if (route === 'blocked') return deny(BOT_UPLOAD_BLOCKED_MESSAGE);
  const checked = await deps
    .evaluateChat(input.chat, input.check)
    .catch((): 'unavailable' => 'unavailable');
  const denied = chatDenied(checked);
  if (denied !== null) return denied;
  if (checked === 'allow' && route.modeAllows) return ALLOW;
  if (route.rulesMayLift) {
    const rules = await deps.listUploadRules().catch((): null => null);
    if (
      rules?.some((rule) =>
        botUploadRuleCovers(rule, route.botId, route.context, input.check),
      )
    )
      return ALLOW;
  }
  const chatKey = uploadChatKey(input.chat);
  const host = workflowUploads.get(chatKey);
  const refusal = await host?.refusalToAsk();
  if (refusal !== undefined) return deny(refusal);
  let request: BotApprovalRequest;
  try {
    request = botUploadRequest(await shownInput(input), route);
  } catch (error) {
    return deny(
      error instanceof DaemonTurnRequestUnhiddenError
        ? error.message
        : BOT_UPLOAD_UNAVAILABLE_MESSAGE,
    );
  }
  if (input.signal?.aborted) return deny(BOT_UPLOAD_STOPPED_MESSAGE);
  const stopping = (): boolean =>
    input.signal?.aborted === true || workflowUploads.get(chatKey) !== host;
  let held = await resolveHeld(input, request, deps);
  if (held.resolved?.kind === 'claimed')
    return (await denyCheck(input, deps)) ?? ALLOW;
  for (let rows = 1; ; rows++) {
    const resolved = held.resolved;
    if (resolved === null) return deny(BOT_UPLOAD_UNAVAILABLE_MESSAGE);
    if (resolved.kind === 'claimed') return ALLOW;
    if (resolved.kind === 'declined') return deny(BOT_UPLOAD_DECLINED_MESSAGE);
    if (resolved.kind !== 'awaiting')
      return deny(BOT_UPLOAD_UNAVAILABLE_MESSAGE);
    if (host !== undefined && stopping()) {
      held.release();
      await host.withdraw();
      return deny(BOT_UPLOAD_STOPPED_MESSAGE);
    }
    let answered: BotApprovalRow | null;
    try {
      host?.onAwaiting(resolved.approvalId);
      answered = await waitForAnswer(input, resolved.approvalId, deps);
    } finally {
      held.release();
    }
    if (stopping()) return deny(BOT_UPLOAD_STOPPED_MESSAGE);
    host?.onAnswered();
    if (host !== undefined && answered?.state === 'expired')
      return deny((await host.refusalToAsk()) ?? BOT_UPLOAD_EXPIRED_MESSAGE);
    if (answered?.state !== 'approved' && answered?.state !== 'claimed')
      return deny(BOT_UPLOAD_DECLINED_MESSAGE);
    const stopped =
      (await modeCheck(input, deps)) ?? (await denyCheck(input, deps));
    if (stopped !== null) return stopped;
    const mayAttach = (await host?.mayAttach()) ?? true;
    if (!mayAttach || stopping()) return deny(BOT_UPLOAD_STOPPED_MESSAGE);
    held = await resolveHeld(input, request, deps);
    if (held.resolved?.kind === 'awaiting' && rows >= BOT_UPLOAD_MAX_ROWS) {
      held.release();
      return deny(BOT_UPLOAD_UNAVAILABLE_MESSAGE);
    }
  }
}

export const DEFAULT_BOT_UPLOAD_APPROVAL_DEPS: BotUploadApprovalDeps = {
  route: async (chat, actionKey) =>
    (await import('../app-advisor/bot-mode-gate')).botUploadRoute(
      chat,
      actionKey,
    ),
  evaluateChat: async (chat, check) =>
    (
      await import('../approvals/approval-session-registry')
    ).evaluateChatApproval(chat.projectId, chat.worktreeId, chat.chatId, check),
  listUploadRules: async () =>
    (
      await (
        await import('../lib/daemon-bots-route')
      ).listBotSavedRulesInDaemon()
    )?.uploadRules ?? null,
  resolve: async (request, toolUseId) =>
    (await import('../lib/daemon-bots-route')).resolveBotApprovalInDaemon(
      request,
      toolUseId,
    ),
  readRow: async (chat, approvalId) => {
    const rows = await (
      await import('../lib/daemon-bots-route')
    ).listBotApprovalsInDaemon({ chat });
    if (rows === null) return 'unavailable';
    return rows.find((row) => row.approvalId === approvalId) ?? null;
  },
  onChanged: (chat, listener) => {
    let stop: (() => void) | null = null;
    let stopped = false;
    void import('../lib/daemon-bots-route').then((route) => {
      if (stopped) return;
      stop = route.onBotApprovalsChanged((changed) => {
        if (
          changed.projectId === chat.projectId &&
          changed.worktreeId === chat.worktreeId &&
          changed.chatId === chat.chatId
        )
          listener();
      });
    });
    return (): void => {
      stopped = true;
      stop?.();
    };
  },
  pollMs: 2000,
};
