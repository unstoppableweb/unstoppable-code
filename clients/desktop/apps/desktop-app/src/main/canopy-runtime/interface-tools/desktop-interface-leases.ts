import { randomUUID } from 'node:crypto';
import {
  interfaceToolDescriptor,
  type CanopyCallerDescriptor,
  type InterfaceToolName,
} from '@canopy/protocol/canopy-core';
import { canopyPermissionDeniedError } from '@canopy/core-runtime/runtime/errors';
import type {
  InterfaceToolCall,
  InterfaceToolCallPort,
  InterfaceToolRegistry,
  InterfaceToolReplyDisposition,
} from '@canopy/core-runtime/node/client';
import {
  getAppAdvisorRendererToolRequestOriginChatId,
  isPipelineEditorRendererToolRequest,
  type AppAdvisorAction,
  type AppAdvisorRendererToolCancellation,
  type AppAdvisorRendererToolRequest,
  type PipelineEditorRendererToolRequest,
  type ShowFilesRendererRequest,
} from '@canopy/desktop-shared/types';
import type { InterimInMemoryBindingOptions } from '../renderer-relay/interim-in-memory-binding';
import { appAdvisorActionSchema } from '../../app-advisor/definitions';
import { sharingOpenDialogPresentationSchema } from '@canopy/desktop-shared/lib/sharing-action-schema';

type LeaseEvent = 'did-navigate' | 'render-process-gone' | 'destroyed';
const LEASE_EVENTS: readonly LeaseEvent[] = [
  'did-navigate',
  'render-process-gone',
  'destroyed',
];
const MAX_TRACKED_ORIGINS = 32;
const SURFACE = /^local-desktop-renderer:(main|app-advisor)$/;

export interface InterfaceLeaseWebContents {
  readonly id: number;
  isDestroyed(): boolean;
  once(event: LeaseEvent, listener: () => void): unknown;
  removeListener(event: LeaseEvent, listener: () => void): unknown;
}
type ToolHooks = NonNullable<InterimInMemoryBindingOptions['onTools']>;
export interface DesktopInterfaceLeases {
  register: ToolHooks['register'];
  unregister: ToolHooks['unregister'];
  reply(
    senderWebContentsId: number,
    response: unknown,
  ): InterfaceToolReplyDisposition;
  leaseOf(webContentsId: number): string | null;
  openRemote(input: {
    webContentsId: number;
    surface: 'main' | 'app-advisor';
    controllerDeviceId: string;
    tools: readonly InterfaceToolName[];
  }): string;
  end(webContentsId: number): void;
  dispose(): void;
}
export interface DesktopInterfaceLeasesOptions {
  registry: InterfaceToolRegistry;
  webContentsFromId: (id: number) => InterfaceLeaseWebContents | null;
  send: (
    target: InterfaceLeaseWebContents,
    request: AppAdvisorRendererToolRequest,
  ) => boolean;
  sendCancellation: (
    target: InterfaceLeaseWebContents,
    cancellation: AppAdvisorRendererToolCancellation,
  ) => boolean;
  sendPipelineEditor: (
    target: InterfaceLeaseWebContents,
    request: PipelineEditorRendererToolRequest,
  ) => boolean;
}

interface DesktopLease {
  readonly leaseId: string;
  readonly surface: 'main' | 'app-advisor';
  readonly audience?: string;
  readonly listeners: Map<LeaseEvent, () => void>;
  readonly origins: Map<string, string | undefined>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function isShowFilesRendererRequest(
  value: unknown,
): value is ShowFilesRendererRequest {
  if (!isRecord(value) || !Array.isArray(value.files)) return false;
  const { target, origin } = value;
  return (
    value.files.every(
      (file) => isRecord(file) && typeof file.path === 'string',
    ) &&
    isRecord(target) &&
    typeof target.projectId === 'string' &&
    typeof target.worktreeId === 'string' &&
    isRecord(origin) &&
    typeof origin.projectId === 'string' &&
    typeof origin.worktreeId === 'string' &&
    typeof origin.chatTabId === 'string'
  );
}

const PIPELINE_EDITOR_TOOL_PREFIX = 'ui.pipeline_editor.';

function pipelineEditorRequestFor(
  call: InterfaceToolCall,
): PipelineEditorRendererToolRequest | null {
  const candidate: unknown = {
    ...call.input,
    kind: call.toolName.slice(PIPELINE_EDITOR_TOOL_PREFIX.length),
    requestId: call.callId,
  };
  return isPipelineEditorRendererToolRequest(candidate) ? candidate : null;
}

function presentedAction(
  value: unknown,
): { success: true; data: AppAdvisorAction } | { success: false } {
  const action = appAdvisorActionSchema.safeParse(value);
  if (action.success) return action;
  const share = sharingOpenDialogPresentationSchema.safeParse(value);
  return share.success && share.data.target.kind === 'artifact'
    ? { success: true, data: share.data }
    : { success: false };
}

function rendererRequestFor(
  call: InterfaceToolCall,
): AppAdvisorRendererToolRequest | null {
  if (call.toolName === 'ui.app_advisor.present') {
    const action = presentedAction(call.input.action);
    const {
      originWorktreeId,
      originProjectId,
      originChatTabId,
      expectedUiRevision,
    } = call.input;
    if (!action.success || typeof originWorktreeId !== 'string') return null;
    return {
      kind: 'dispatch_action',
      requestId: call.callId,
      action: action.data,
      originWorktreeId,
      ...(typeof originProjectId === 'string' ? { originProjectId } : {}),
      ...(typeof originChatTabId === 'string' ? { originChatTabId } : {}),
      ...(typeof expectedUiRevision === 'number' ? { expectedUiRevision } : {}),
      interfaceToolCall: true,
    };
  }
  if (
    call.toolName === 'ui.show_files' ||
    call.toolName === 'ui.app_advisor.show_files'
  ) {
    const payload = call.input.payload;
    return isShowFilesRendererRequest(payload)
      ? { kind: 'show_files', requestId: call.callId, payload }
      : null;
  }
  const originChatTabId = call.input.originChatTabId;
  return {
    kind: 'get_current_ui_state',
    requestId: call.callId,
    ...(typeof originChatTabId === 'string' ? { originChatTabId } : {}),
  };
}

function asJson(value: unknown): unknown {
  try {
    const text = JSON.stringify(value);
    if (text === undefined) return value;
    const parsed: unknown = JSON.parse(text);
    return parsed;
  } catch {
    return value;
  }
}

function trustedSurface(
  caller: CanopyCallerDescriptor,
  webContentsId: number,
): 'main' | 'app-advisor' {
  const surface = SURFACE.exec(caller.principalId)?.[1];
  if (
    (surface !== 'main' && surface !== 'app-advisor') ||
    !Number.isSafeInteger(webContentsId) ||
    caller.interfaceKind !== 'desktop' ||
    !caller.grants.includes('core.client.manage')
  )
    throw canopyPermissionDeniedError('Untrusted interface tool registration.');
  return surface;
}

export function createDesktopInterfaceLeases(
  options: DesktopInterfaceLeasesOptions,
): DesktopInterfaceLeases {
  const {
    registry,
    webContentsFromId,
    send,
    sendCancellation,
    sendPipelineEditor,
  } = options;
  const leases = new Map<number, DesktopLease>();

  const endLease = (webContentsId: number): void => {
    const lease = leases.get(webContentsId);
    if (!lease) return;
    const target = webContentsFromId(webContentsId);
    for (const [event, listener] of lease.listeners)
      target?.removeListener(event, listener);
    lease.listeners.clear();
    registry.endLease(lease.leaseId);
    leases.delete(webContentsId);
    lease.origins.clear();
  };

  const portFor = (
    webContentsId: number,
    origins: DesktopLease['origins'],
    pipelineEditorCalls = new Set<string>(),
  ): InterfaceToolCallPort => ({
    deliver: (call) => {
      const target = webContentsFromId(webContentsId);
      if (!target || target.isDestroyed()) return false;
      if (call.toolName.startsWith(PIPELINE_EDITOR_TOOL_PREFIX)) {
        const request = pipelineEditorRequestFor(call);
        if (!request) return false;
        pipelineEditorCalls.add(call.callId);
        while (pipelineEditorCalls.size > MAX_TRACKED_ORIGINS) {
          const oldest = pipelineEditorCalls.values().next().value;
          if (oldest === undefined) break;
          pipelineEditorCalls.delete(oldest);
        }
        return sendPipelineEditor(target, request);
      }
      const request = rendererRequestFor(call);
      if (!request) return false;
      origins.set(
        call.callId,
        getAppAdvisorRendererToolRequestOriginChatId(request),
      );
      while (origins.size > MAX_TRACKED_ORIGINS) {
        const oldest = origins.keys().next().value;
        if (oldest === undefined) break;
        origins.delete(oldest);
      }
      return send(target, request);
    },
    cancel: (callId) => {
      if (pipelineEditorCalls.delete(callId)) return;
      const originChatId = origins.get(callId);
      origins.delete(callId);
      const target = webContentsFromId(webContentsId);
      if (!target || target.isDestroyed()) return;
      sendCancellation(target, {
        requestId: callId,
        ...(originChatId ? { originChatId } : {}),
      });
    },
  });

  const openLease = (
    surface: 'main' | 'app-advisor',
    webContentsId: number,
    audience?: string,
  ): DesktopLease => {
    const target = webContentsFromId(webContentsId);
    if (!target || target.isDestroyed())
      throw canopyPermissionDeniedError(
        'Untrusted interface tool registration.',
      );
    const leaseId =
      audience === undefined
        ? `desktop-renderer:${surface}:${webContentsId}:${randomUUID()}`
        : `remote-control:${audience}:${surface}:${webContentsId}:${randomUUID()}`;
    const origins: DesktopLease['origins'] = new Map();
    registry.openLease(
      {
        leaseId,
        surface,
        interfaceKind: 'desktop',
        ...(audience === undefined ? {} : { audience }),
      },
      portFor(webContentsId, origins),
    );
    const lease: DesktopLease = {
      leaseId,
      surface,
      ...(audience === undefined ? {} : { audience }),
      listeners: new Map(),
      origins,
    };
    leases.set(webContentsId, lease);
    for (const event of LEASE_EVENTS) {
      const listener = (): void => {
        if (leases.get(webContentsId) === lease) endLease(webContentsId);
      };
      lease.listeners.set(event, listener);
      target.once(event, listener);
    }
    return lease;
  };

  return {
    register: (caller, params, webContentsId) => {
      const surface = trustedSurface(caller, webContentsId);
      let lease = leases.get(webContentsId);
      if (lease?.audience !== undefined)
        throw canopyPermissionDeniedError(
          'Untrusted interface tool registration.',
        );
      if (lease && lease.surface !== surface) {
        endLease(webContentsId);
        lease = undefined;
      }
      lease ??= openLease(surface, webContentsId);
      return registry.register(lease.leaseId, params);
    },
    unregister: (caller, params, webContentsId) => {
      trustedSurface(caller, webContentsId);
      const lease = leases.get(webContentsId);
      if (lease?.audience !== undefined)
        throw canopyPermissionDeniedError(
          'Untrusted interface tool registration.',
        );
      return registry.unregister(lease?.leaseId ?? '', params);
    },
    reply: (senderWebContentsId, response) => {
      if (!isRecord(response) || typeof response.requestId !== 'string')
        return 'unknown_call';
      const lease = leases.get(senderWebContentsId);
      const disposition = registry.reply(
        lease?.leaseId ?? '',
        response.requestId,
        asJson(response),
      );
      if (disposition === 'settled' || disposition === 'invalid')
        lease?.origins.delete(response.requestId);
      return disposition;
    },
    leaseOf: (webContentsId) => leases.get(webContentsId)?.leaseId ?? null,
    openRemote: ({ webContentsId, surface, controllerDeviceId, tools }) => {
      endLease(webContentsId);
      const lease = openLease(surface, webContentsId, controllerDeviceId);
      try {
        registry.register(lease.leaseId, {
          tools: tools.map(interfaceToolDescriptor),
          _meta: { idempotencyKey: `remote-control:${randomUUID()}` },
        });
      } catch (error) {
        endLease(webContentsId);
        throw error;
      }
      return lease.leaseId;
    },
    end: (webContentsId) => endLease(webContentsId),
    dispose: () => {
      for (const webContentsId of [...leases.keys()]) endLease(webContentsId);
    },
  };
}
