import type { AgentProviderType } from '@canopy/agent-transcript';
import type { UsageDataPolicySnapshot } from '../execution-types';
import type {
  AgentAuditHistoryRequest,
  AgentAuditHistoryResponse,
  AgentAuditTranscriptRequest,
  AgentAuditTranscriptResponse,
  AgentObservabilitySnapshot,
  AgentObservabilityUpdateEvent,
  UsageMetricsRequest,
  UsageMetricsResponse,
  UsageMetricsViewRequest,
  UsageMetricsViewResponse,
  UsageTabSummaryRequest,
  UsageTabSummaryResponse,
  UsageTimeseriesRequest,
  UsageTimeseriesResponse,
} from '@canopy/protocol/observability';

export * from '@canopy/protocol/observability';

export const DESKTOP_INSTRUMENTATION_INIT_FAILURE_REASONS = [
  'missing_project_key',
  'shutdown',
  'anonymous_id_unavailable',
  'session_bridge_unavailable',
  'sdk_init_failed',
] as const;

export type DesktopInstrumentationInitFailureReason =
  (typeof DESKTOP_INSTRUMENTATION_INIT_FAILURE_REASONS)[number];

export interface DesktopInstrumentationInitFailureDiagnosticRequest {
  surface: 'main' | 'app-advisor';
  reason: `posthog: ${DesktopInstrumentationInitFailureReason}`;
}

export interface PostHogSessionState {
  sessionId: string;
  revision: number;
}

export interface PostHogInstallLaunch {
  isFirstLaunch: boolean;
  isReinstall: boolean;
  isInvitedInstall?: boolean;
}

export type RendererChatRowsBucket = 0 | 1_000 | 5_000 | 20_000 | 50_000;

export const RENDERER_LONG_FRAME_CALLBACK_INVOKERS = [
  'TimerHandler:setTimeout',
  'TimerHandler:setInterval',
  'FrameRequestCallback',
  'IdleRequestCallback',
  'ResizeObserverCallback',
  'IntersectionObserverCallback',
  'MutationCallback',
  'PerformanceObserverCallback',
] as const;

export const RENDERER_LONG_FRAME_EVENT_INVOKERS = [
  'onclick',
  'ondblclick',
  'oncontextmenu',
  'onmousedown',
  'onmouseup',
  'onmousemove',
  'onpointerdown',
  'onpointerup',
  'onpointermove',
  'onwheel',
  'onscroll',
  'onkeydown',
  'onkeyup',
  'onkeypress',
  'onbeforeinput',
  'oninput',
  'onchange',
  'oncompositionend',
  'onfocus',
  'onblur',
  'onfocusin',
  'onfocusout',
  'oncopy',
  'oncut',
  'onpaste',
  'ondragover',
  'ondrop',
  'onresize',
  'onselectionchange',
  'onvisibilitychange',
  'onload',
  'onerror',
  'onmessage',
  'ontransitionend',
  'onanimationend',
] as const;

export type RendererLongFrameInvoker =
  | (typeof RENDERER_LONG_FRAME_CALLBACK_INVOKERS)[number]
  | (typeof RENDERER_LONG_FRAME_EVENT_INVOKERS)[number];

export interface RendererLongFrameScript {
  invokerType: 'user-callback' | 'event-listener' | 'promise' | 'script';
  invoker: RendererLongFrameInvoker | null;
  sourceKind: 'none' | 'http' | 'blob' | 'data' | 'other';
  durationMs: number;
}

export interface RendererLongFrame {
  durationMs: number;
  blockingMs: number;
  scriptMs: number;
  renderMs: number;
  layoutMs: number;
  deliveries: {
    chatState: number;
    chatEvent: number;
    terminal: number;
    deliveryMs: number;
  };
  focusedChatRows: RendererChatRowsBucket | null;
  scripts: RendererLongFrameScript[];
}

export interface RendererDiagnosticsSummary {
  windowMs: number;
  remoteWindow: boolean;
  frames: {
    count: number;
    p95Ms: number;
    maxMs: number;
    blockingMs: number;
    invokers: {
      userCallback: number;
      eventListener: number;
      promise: number;
      script: number;
    };
    long: RendererLongFrame[];
  };
  chatState: {
    onScreenChanges: number;
    offScreenChanges: number;
    scopeChanges: number;
    onScreenMessages: number;
    offScreenMessages: number;
    mixedMessages: number;
    onScreenApplyMs: number;
    offScreenApplyMs: number;
    mixedApplyMs: number;
  };
  chatEvent: {
    onScreenEvents: number;
    offScreenEvents: number;
    delegationEvents: number;
    onScreenApplyMs: number;
    offScreenApplyMs: number;
    delegationApplyMs: number;
  };
  terminal: {
    deliveries: number;
    applyMs: number;
  };
}

export interface RemotePushSummary {
  windowMs: number;
  interestDeclared: boolean;
  chatState: {
    pushes: number;
    bytes: number;
    onScreenPushes: number;
    offScreenPushes: number;
    mixedPushes: number;
    onScreenBytes: number;
    offScreenBytes: number;
    mixedBytes: number;
  };
  chatEvent: {
    pushes: number;
    bytes: number;
    onScreenPushes: number;
    offScreenPushes: number;
    onScreenBytes: number;
    offScreenBytes: number;
  };
  terminal: { pushes: number; bytes: number };
  other: { pushes: number; bytes: number };
  duplicateDrops: number;
  transport?: {
    state: 'active' | 'suspended' | 'resuming' | 'closed';
    heldBytes: number;
    relayQueuedBytes?: number;
  };
}

export interface RemoteRequestSummary {
  windowMs: number;
  maxInFlight: number;
  requests: RemoteRequestSummaryRow[];
  phases: RemoteReadPhaseSummaryRow[];
}

export interface RemoteRequestSummaryRow {
  key: string;
  calls: number;
  failures: number;
  totalMs: number;
  maxMs: number;
}

export interface RemoteReadPhaseSummaryRow {
  phase: string;
  calls: number;
  totalMs: number;
  maxMs: number;
  bytes: number;
}

export interface ObservabilityApi {
  loadSnapshot(): Promise<AgentObservabilitySnapshot>;
  loadHistory(
    request: AgentAuditHistoryRequest,
  ): Promise<AgentAuditHistoryResponse>;
  loadTranscript(
    request: AgentAuditTranscriptRequest,
  ): Promise<AgentAuditTranscriptResponse>;
  loadUsageTimeseries(
    request: UsageTimeseriesRequest,
  ): Promise<UsageTimeseriesResponse>;
  loadUsageMetrics(request: UsageMetricsRequest): Promise<UsageMetricsResponse>;
  loadUsageMetricsView(
    request: UsageMetricsViewRequest,
  ): Promise<UsageMetricsViewResponse>;
  loadUsageTabSummary(
    request: UsageTabSummaryRequest,
  ): Promise<UsageTabSummaryResponse>;
  refreshUsage(provider: AgentProviderType): Promise<void>;
  recordDesktopInstrumentationInitFailure(
    request: DesktopInstrumentationInitFailureDiagnosticRequest,
  ): Promise<void>;
  recordRendererSummary(summary: RendererDiagnosticsSummary): void;
  getPostHogAnonymousId(): Promise<string | null>;
  getPostHogEmailDomain(): Promise<string | null>;
  onPostHogEmailDomainUpdate(cb: (domain: string | null) => void): () => void;
  getPostHogSession(): Promise<PostHogSessionState>;
  reportPostHogSessionRotation(
    proposal: PostHogSessionState,
  ): Promise<PostHogSessionState>;
  onPostHogSessionUpdate(cb: (state: PostHogSessionState) => void): () => void;
  getUsageDataPolicy(): Promise<UsageDataPolicySnapshot>;
  onUsageDataPolicyChanged(
    cb: (snapshot: UsageDataPolicySnapshot) => void,
  ): () => void;
  onUpdate(cb: (event: AgentObservabilityUpdateEvent) => void): () => void;
}
