import { randomUUID } from 'node:crypto';
import type {
  CoreDeferredToolReloads,
  DeferredToolReloadEvent,
  DeferredToolReloadScope,
} from '@canopy/core-runtime/node/agent/deferred-tools';
import {
  isPipelineEditorChatScope,
  isTerminalDeferredToolsReloadLifecycle,
  type AgentProviderType,
  type AssistantMode,
  type ChatInterfaceMode,
  type ChatTabPluginSelections,
  type DeferredResourceSummary,
  type DeferredToolsReloadAck,
  type DeferredToolsReloadAdditions,
  type DeferredToolsReloadBeginRequest,
  type DeferredToolsReloadCancelRequest,
  type DeferredToolsReloadEvent,
  type DeferredToolsReloadFinishRequest,
  type DeferredToolsReloadScopeKey,
} from '@canopy/desktop-shared/types';
import {
  mcpServerEntryId,
  pluginEntryId,
  skillEntryId,
} from '@canopy/protocol/canopy-core';
import {
  getSessionExecutionHarness,
  setTurnLifecycleHostRestartLookup,
} from '@canopy/core-runtime/node/agent/session';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import {
  runningMainHostedTurn,
  type MainHostedTurn,
} from '../canopy-runtime/daemon-chat-provider-event-route';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  canReloadMainHostedTools,
  takesMoreMainHostedTools,
} from './main-hosted-reload-tab';
import type { DesktopDeferredToolReloadPayload } from './reload-host';

export interface DeferredToolsResumeRequest {
  scope: DeferredToolsReloadScopeKey;
  requestId: string;
  toolCallId: string;
  userMessageId: string;
  continuationText: string;
  enabledResources: DeferredResourceSummary[];
  sdkSessionId?: string;
  providerType?: AgentProviderType;
  interfaceMode?: ChatInterfaceMode;
  pluginSelections?: ChatTabPluginSelections;
  signal: AbortSignal;
}

export type DeferredToolsResumeHandler = (
  request: DeferredToolsResumeRequest,
) => Promise<void>;

type Listener = (event: DeferredToolsReloadEvent) => void;
type DesktopReloads = CoreDeferredToolReloads<DesktopDeferredToolReloadPayload>;

let reloads: DesktopReloads | null = null;
let unsubscribeReloads: (() => void) | null = null;
export interface ReloadTurn {
  readonly userMessageId: string;
  readonly settleRun: () => void;
  readonly endOrigin?: () => void;
}

const resumeHandlers = new Map<
  string,
  { handler: DeferredToolsResumeHandler; turn?: ReloadTurn }
>();
const listeners = new Set<Listener>();

function scopeKey(scope: DeferredToolsReloadScopeKey): string {
  return `${scope.projectId}/${scope.worktreeId}/${scope.chatId}`;
}

function toCore(scope: DeferredToolsReloadScopeKey): DeferredToolReloadScope {
  return {
    workspaceId: scope.projectId,
    worktreeId: scope.worktreeId,
    chatId: scope.chatId,
  };
}

function toDesktop(
  scope: DeferredToolReloadScope,
): DeferredToolsReloadScopeKey {
  return {
    projectId: scope.workspaceId,
    worktreeId: scope.worktreeId,
    chatId: scope.chatId,
  };
}

function toDesktopEvent(
  event: DeferredToolReloadEvent<DesktopDeferredToolReloadPayload>,
): DeferredToolsReloadEvent {
  const { reload } = event;
  return {
    scope: toDesktop(reload.scope),
    requestId: reload.requestId,
    toolCallId: reload.toolCallId,
    lifecycle: event.lifecycle,
    enabledResources: [...reload.payload.enabledResources],
    ...(isTerminalDeferredToolsReloadLifecycle(event.lifecycle)
      ? {}
      : { additions: reload.payload.additions }),
    ...(event.error ? { error: event.error } : {}),
    ...(event.sdkSessionId ? { sdkSessionId: event.sdkSessionId } : {}),
  };
}

function publish(
  event: DeferredToolReloadEvent<DesktopDeferredToolReloadPayload>,
): void {
  notify(toDesktopEvent(event));
}

function notify(desktopEvent: DeferredToolsReloadEvent): void {
  for (const listener of Array.from(listeners)) {
    try {
      listener(desktopEvent);
    } catch (error) {
      logMainProcessWarn('[deferred-tools] reload listener failed', error);
    }
  }
}

export function setDeferredToolReloads(next: DesktopReloads | null): void {
  unsubscribeReloads?.();
  unsubscribeReloads = null;
  reloads = next;
  if (next) unsubscribeReloads = next.subscribe(publish);
}

export function getRegisteredResumeHandler(
  scope: DeferredToolsReloadScopeKey,
): DeferredToolsResumeHandler | undefined {
  return resumeHandlers.get(scopeKey(scope))?.handler;
}

function rejectedAck(
  requestId: string,
  code: NonNullable<DeferredToolsReloadAck['rejection']>['code'],
  message: string,
): DeferredToolsReloadAck {
  return {
    requestId,
    accepted: false,
    lifecycle: { kind: 'outcome', outcome: 'rejected' },
    rejection: { code, message },
  };
}

function readOnlyAck(request: {
  scope: DeferredToolsReloadScopeKey;
  toolCallId: string;
  requestId: string;
}): DeferredToolsReloadAck {
  const scope = toCore(request.scope);
  const active = reloads?.active(scope) ?? null;
  if (active && active.toolCallId === request.toolCallId) {
    return active.requestId === request.requestId
      ? {
          requestId: request.requestId,
          accepted: true,
          lifecycle: { kind: 'state', state: active.state },
        }
      : rejectedAck(
          request.requestId,
          'stale_request',
          'Deferred-tools reload request id does not match the active reload.',
        );
  }
  const recent = reloads?.recent(scope, request.toolCallId) ?? null;
  if (recent) {
    return recent.requestId === request.requestId
      ? {
          requestId: request.requestId,
          accepted: recent.lifecycle.kind === 'state',
          lifecycle: recent.lifecycle,
        }
      : rejectedAck(
          request.requestId,
          'stale_request',
          'Deferred-tools reload request id does not match the completed reload.',
        );
  }
  return rejectedAck(
    request.requestId,
    'unknown_request',
    'Deferred-tools reload request was not found.',
  );
}

export const ARCHIVE_RELOAD_REASON =
  'Deferred-tools reload was cancelled because the chat was archived.';
function reloadStartsNewThread({
  scope: { projectId, worktreeId, chatId },
  providerType,
}: Pick<ReloadRequest, 'scope' | 'providerType'>): boolean {
  if (!isPipelineEditorChatScope(projectId, worktreeId)) return false;
  return (
    (getSessionExecutionHarness(projectId, worktreeId, chatId) ??
      providerType) !== 'claude'
  );
}

const callKey = (
  scope: DeferredToolsReloadScopeKey,
  toolCallId: string,
): string => JSON.stringify([scopeKey(scope), toolCallId]);

const loadingTurns = new Map<string, MainHostedTurn>();
const savedCalls = new WeakMap<MainHostedTurn, Set<string>>();

export async function withLoadingTurn<T>(
  scope: DeferredToolsReloadScopeKey,
  toolCallId: string | undefined,
  run: () => Promise<T>,
): Promise<{ readonly result: T; readonly savedForNextMessage: boolean }> {
  const turn = runningMainHostedTurn(scope);
  if (toolCallId === undefined || !turn)
    return { result: await run(), savedForNextMessage: false };
  const key = callKey(scope, toolCallId);
  loadingTurns.set(key, turn);
  try {
    const result = await run();
    return {
      result,
      savedForNextMessage: savedCalls.get(turn)?.has(toolCallId) === true,
    };
  } finally {
    if (loadingTurns.get(key) === turn) loadingTurns.delete(key);
  }
}

interface ReloadRequest {
  scope: DeferredToolsReloadScopeKey;
  toolCallId: string;
  providerType?: AgentProviderType;
  assistantMode?: AssistantMode;
  interfaceMode?: ChatInterfaceMode;
  additions: DeferredToolsReloadAdditions;
  enabledResources: DeferredResourceSummary[];
}

type ReloadAdmission =
  | { accepted: true; requestId: string }
  | { accepted: false; reason: 'reload_in_progress' | 'unavailable' };

const savingForNextMessage = new Set<string>();

async function saveForNextMessage(
  input: ReloadRequest,
  turn: MainHostedTurn,
): Promise<ReloadAdmission> {
  const { scope, toolCallId, additions, enabledResources } = input;
  const key = scopeKey(scope);
  if (savingForNextMessage.has(key))
    return { accepted: false, reason: 'reload_in_progress' };
  savingForNextMessage.add(key);
  try {
    const { saveToolsForNextMessage } = await import('./reload-host');
    if (!(await saveToolsForNextMessage(scope, turn, input)))
      return { accepted: false, reason: 'unavailable' };
  } catch (error) {
    logMainProcessWarn(
      '[deferred-tools] tools were not saved for the next message',
      error,
    );
    return { accepted: false, reason: 'unavailable' };
  } finally {
    savingForNextMessage.delete(key);
  }
  savedCalls.set(
    turn,
    (savedCalls.get(turn) ?? new Set<string>()).add(toolCallId),
  );
  const requestId = randomUUID();
  for (const state of ['resuming', 'completed'] as const)
    notify({
      scope,
      requestId,
      toolCallId,
      lifecycle: { kind: 'state', state },
      enabledResources: [...enabledResources],
      ...(state === 'resuming' && { additions }),
    });
  return { accepted: true, requestId };
}

async function requestReload(
  current: DesktopReloads,
  input: ReloadRequest,
  originatingTurn: ReloadTurn | undefined,
  hostedTurn?: MainHostedTurn,
): Promise<ReloadAdmission> {
  const admission = await current.request({
    originatingUserMessageId: originatingTurn?.userMessageId,
    scope: toCore(input.scope),
    toolCallId: input.toolCallId,
    payload: {
      turn: originatingTurn,
      providerType: input.providerType,
      assistantMode: input.assistantMode,
      interfaceMode: input.interfaceMode,
      additions: input.additions,
      enabledResources: input.enabledResources,
      ...(hostedTurn && { hostedTurn }),
    },
    origin: {
      kind: 'system',
      sourceId: `deferred-tools:${input.providerType ?? 'unknown'}`,
    },
    owner: { kind: 'system', id: LOCAL_DESKTOP_AUTHORITY_ID },
    enabledEntryIds: [
      ...input.additions.skillRefs.map(skillEntryId),
      ...input.additions.pluginRefs.map(pluginEntryId),
      ...input.additions.mcpServerRefs.map(mcpServerEntryId),
    ],
  });
  return admission.accepted
    ? { accepted: true, requestId: admission.requestId }
    : { accepted: false, reason: admission.reason };
}

async function requestNewThread(
  current: DesktopReloads,
  input: ReloadRequest,
  originatingTurn: ReloadTurn | undefined,
): Promise<ReloadAdmission> {
  const { scope, toolCallId } = input;
  const turn = loadingTurns.get(callKey(scope, toolCallId));
  const runs = (): boolean => runningMainHostedTurn(scope) === turn;
  if (!turn || !runs() || !(await takesMoreMainHostedTools(scope)) || !runs())
    return { accepted: false, reason: 'unavailable' };
  const admission = await requestReload(current, input, originatingTurn, turn);
  return admission.accepted || admission.reason === 'reload_in_progress'
    ? admission
    : saveForNextMessage(input, turn);
}

export const deferredToolsReloadCoordinator = {
  subscribe(listener: Listener): () => void {
    listeners.add(listener);
    return (): void => {
      listeners.delete(listener);
    };
  },

  registerResumeHandler(
    scope: DeferredToolsReloadScopeKey,
    handler: DeferredToolsResumeHandler,
    turn?: ReloadTurn,
  ): () => void {
    const key = scopeKey(scope);
    const registration = { handler, turn };
    resumeHandlers.set(key, registration);
    return (): void => {
      if (resumeHandlers.get(key) === registration) resumeHandlers.delete(key);
    };
  },

  unregisterResumeHandler(scope: DeferredToolsReloadScopeKey): void {
    resumeHandlers.delete(scopeKey(scope));
  },

  async request(input: ReloadRequest): Promise<ReloadAdmission> {
    if (!reloads) return { accepted: false, reason: 'unavailable' };
    if (runningMainHostedTurn(input.scope)?.isWake)
      return { accepted: false, reason: 'unavailable' };
    const turn = resumeHandlers.get(scopeKey(input.scope))?.turn;
    if (reloadStartsNewThread(input))
      return requestNewThread(reloads, input, turn);
    if (
      runningMainHostedTurn(input.scope) &&
      !(await canReloadMainHostedTools(input.scope))
    )
      return { accepted: false, reason: 'unavailable' };
    return requestReload(reloads, input, turn);
  },

  hasActiveReload(scope: DeferredToolsReloadScopeKey): boolean {
    return (reloads?.active(toCore(scope)) ?? null) !== null;
  },

  whenActiveReloadSettles(
    scope: DeferredToolsReloadScopeKey,
    onSettled: () => void,
  ): boolean {
    return reloads?.whenSettled(toCore(scope), onSettled) ?? false;
  },

  shouldSuppressProviderTerminal(
    scope: DeferredToolsReloadScopeKey,
    terminal?: {
      userMessageId: string;
      deliver: () => void | Promise<void>;
      current?: () => boolean;
    },
  ): boolean {
    const active = reloads?.active(toCore(scope));
    if (!active || active.state === 'resuming') return false;
    if (
      terminal &&
      active.payload.turn &&
      active.payload.turn.userMessageId !== terminal.userMessageId
    )
      return false;
    if (terminal && active.payload.providerType === 'claude')
      reloads?.retainSuppressedTerminal(
        active.scope,
        terminal.userMessageId,
        terminal.deliver,
        terminal.current,
      );
    return true;
  },

  isRestartingSession(scope: DeferredToolsReloadScopeKey): boolean {
    const state = reloads?.active(toCore(scope))?.state;
    return (
      state === 'ui_prepared' ||
      state === 'interrupting' ||
      state === 'enabling'
    );
  },

  captureCancellation(
    scope: DeferredToolsReloadScopeKey,
    reason: string,
  ): () => void {
    const owner = reloads;
    const target = toCore(scope);
    const id = owner?.active(target)?.requestId;
    const key = scopeKey(scope);
    const handler = resumeHandlers.get(key);
    return () => {
      const active = owner === reloads ? owner?.active(target) : undefined;
      if (id && active?.requestId === id) {
        const { turn } = active.payload;
        turn?.endOrigin?.();
        turn?.settleRun();
        owner?.cancel(target, reason, { removed: true });
      }
      if (handler && resumeHandlers.get(key) === handler)
        resumeHandlers.delete(key);
    };
  },

  cancelActiveReload(
    scope: DeferredToolsReloadScopeKey,
    reason = 'Deferred-tools reload was cancelled.',
  ): boolean {
    return reloads?.cancel(toCore(scope), reason) ?? false;
  },

  removeChat(scope: DeferredToolsReloadScopeKey): void {
    const core = toCore(scope);
    const turn = reloads?.active(core)?.payload.turn;
    turn?.endOrigin?.();
    turn?.settleRun();
    reloads?.cancel(core, 'Chat removed.', { removed: true });
    resumeHandlers.delete(scopeKey(scope));
  },

  cancelPendingToolResult(
    scope: DeferredToolsReloadScopeKey,
    toolCallId: string,
    reason: string,
  ): boolean {
    return (
      reloads?.cancelUnacknowledged(toCore(scope), toolCallId, reason) ?? false
    );
  },

  markToolResultDelivered(
    scope: DeferredToolsReloadScopeKey,
    toolCallId: string,
  ): boolean {
    return reloads?.acknowledge({ scope: toCore(scope), toolCallId }) ?? false;
  },

  markOpenCodeResultDelivered(
    scope: DeferredToolsReloadScopeKey,
    requestId: string,
  ): boolean {
    if (!reloads) return false;
    const coreScope = toCore(scope);
    const active = reloads.active(coreScope);
    if (
      !active ||
      active.payload.providerType !== 'opencode' ||
      active.state !== 'result_pending'
    )
      return false;
    return reloads.acknowledge({ scope: coreScope, requestId });
  },

  markToolResultDeliveredAndWaitForResume(
    scope: DeferredToolsReloadScopeKey,
    toolCallId: string,
    timeoutMs = 5000,
  ): Promise<boolean> {
    const active = reloads?.active(toCore(scope)) ?? null;
    if (!reloads || !active || active.toolCallId !== toolCallId)
      return Promise.resolve(false);
    const current = reloads;
    const { requestId } = active;
    return new Promise<boolean>((resolve) => {
      let unsubscribe: () => void = () => undefined;
      const done = (): void => {
        clearTimeout(timer);
        unsubscribe();
        resolve(true);
      };
      const timer = setTimeout(done, timeoutMs);
      unsubscribe = current.subscribe((event) => {
        if (event.reload.requestId !== requestId) return;
        if (
          isTerminalDeferredToolsReloadLifecycle(event.lifecycle) ||
          (event.lifecycle.kind === 'state' &&
            event.lifecycle.state === 'resuming')
        )
          done();
      });
      current.acknowledge({ scope: toCore(scope), toolCallId });
    });
  },

  status(request: {
    scope: DeferredToolsReloadScopeKey;
    toolCallId: string;
    requestId: string;
  }): DeferredToolsReloadAck {
    return readOnlyAck(request);
  },

  begin(
    request: DeferredToolsReloadBeginRequest,
  ): Promise<DeferredToolsReloadAck> {
    return Promise.resolve(readOnlyAck(request));
  },

  finish(
    request: DeferredToolsReloadFinishRequest,
  ): Promise<DeferredToolsReloadAck> {
    return Promise.resolve(readOnlyAck(request));
  },

  cancel(request: DeferredToolsReloadCancelRequest): DeferredToolsReloadAck {
    const scope = toCore(request.scope);
    const active = reloads?.active(scope) ?? null;
    if (
      reloads &&
      active &&
      active.toolCallId === request.toolCallId &&
      active.requestId === request.requestId
    ) {
      reloads.cancel(
        scope,
        request.reason ?? 'Deferred-tools reload was cancelled.',
        { requestId: request.requestId },
      );
      return {
        requestId: request.requestId,
        accepted: true,
        lifecycle: { kind: 'outcome', outcome: 'cancelled' },
      };
    }
    if (active && active.toolCallId === request.toolCallId)
      return rejectedAck(
        request.requestId,
        'stale_request',
        'Deferred-tools reload request id does not match the active reload.',
      );
    const recent = reloads?.recent(scope, request.toolCallId) ?? null;
    if (recent && recent.requestId !== request.requestId)
      return rejectedAck(
        request.requestId,
        'stale_request',
        'Deferred-tools reload request id does not match the completed reload.',
      );
    return rejectedAck(
      request.requestId,
      'unknown_request',
      'Deferred-tools reload request was not found.',
    );
  },
};

setTurnLifecycleHostRestartLookup((scope) =>
  deferredToolsReloadCoordinator.isRestartingSession(scope),
);
