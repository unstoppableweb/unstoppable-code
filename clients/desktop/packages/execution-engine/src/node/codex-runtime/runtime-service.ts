import { CodexAuthenticationSession } from './managed-auth';
import { getCanopyDataDir } from '@canopy/execution-engine/canopy-paths';
import {
  type AppServerRequestMethod,
  type AppServerRequestParams,
  type AppServerRequestResponse,
  CodexAppServerJsonRpcError,
  CodexAppServerPool,
  CodexAppServerRequestTimeoutError,
  CodexThreadStoppingError,
  isCodexAppServerRequestTimeoutError,
  parseAccountUpdateReason,
  parsePlanType,
  parseSpendControlUnit,
  type CodexAppServerConnection,
  type CodexAppServerConnectionOwner,
  type CodexIngestionLagSnapshot,
  type CodexAppServerPoolResourceSnapshot,
  type CodexAppServerProcessCallbacks,
  type SoftRequestTimeout,
} from './connection';
import { TranscriptAdmissionDiscardedError } from './owner-admission-lanes';
export type {
  CodexIngestionLagChange,
  CodexIngestionLagSample,
  CodexIngestionLagSnapshot,
} from './connection';
import { getObservedCanonicalCodexHome } from './canonical-state';
import {
  createCodexChildStop,
  type CodexChildState,
  type CodexStopAnswer,
  type CodexTurnTarget,
} from './child-stop';
import { isCodexThreadGone } from './missing-thread';
import { CodexHostToolDispatcher } from './host-tools';
import { CODEX_THREAD_ITEM_DISPOSITIONS } from './thread-item-projection';
import type { JsonValue } from './generated/serde_json/JsonValue';
import type { ThreadForkParams } from './generated/v2/ThreadForkParams';
import type { ThreadResumeParams } from './generated/v2/ThreadResumeParams';
import type { ThreadStartParams } from './generated/v2/ThreadStartParams';
import type { ThreadItem } from './generated/v2/ThreadItem';
import type { ThreadTokenUsage } from './generated/v2/ThreadTokenUsage';
import type { Turn } from './generated/v2/Turn';
import type { AccountUpdatedNotification } from './generated/v2/AccountUpdatedNotification';
import type { AccountRateLimitsUpdatedNotification } from './generated/v2/AccountRateLimitsUpdatedNotification';
import type { McpServerElicitationRequestResponse } from './generated/v2/McpServerElicitationRequestResponse';
import {
  resolveCodexSpawnProfile,
  type CodexResolvedSpawnProfile,
  type CodexSpawnProfileRequest,
} from './profile';
import { confineCodexThreadSandbox } from './confined-sandbox';
import {
  confinedWriteFolders,
  type NoteCodexConfinedWrites,
  type OpenCodexConfinedWrites,
  openCodexConfinedWrites,
} from './confined-writes';
import {
  type CheckCodexSettings,
  CodexSettingsNotAgreedError,
  requireAgreedCodexSettings,
} from './settings-check';
import { getCodexRuntimeHostHooks } from './host-hooks';
import { getCodexMcpBrokerRuntimeDir } from './mcp-runtime-dir';
import {
  finalAssistantText,
  helperUsageFromThreadTokenUsage,
  parseStructuredFinalText,
  proposedPlanText,
} from './structured-turn';
import type {
  CodexChildHost,
  CodexRunTurnRequest,
  CodexMcpElicitationPolicy,
  CodexMcpToolCallContext,
  CodexRuntimeEvent,
  CodexLeftTask,
  CodexThreadBackgroundWork,
  CodexThreadHandle,
  CodexThreadSampleRequest,
  CodexTurnOutcome,
} from './thread-handle';
import {
  CODEX_PROMPT_SUGGESTION_EFFORT,
  CODEX_PROMPT_SUGGESTION_PROMPT,
  codexPromptSuggestionText,
} from '../../lib/codex-prompt-suggestion';
import {
  CodexCapabilityStore,
  forkedLeaseFingerprint,
  readResumeLease,
} from './capability-store';
import type { CodexCapabilityLeaseFile } from './capability-types';
import {
  CodexMcpSecretBroker,
  type CodexStdioMcpLaunchRequest,
  type CodexStdioMcpLaunchRoute,
  type CodexStdioMcpRegistrationOptions,
} from './mcp-secret-broker';
import { waitForCodexMcpServers } from './mcp-server-readiness';
import {
  CodexResumeLooserError,
  isLooserThanAsked,
  keepsOtherProfile,
} from './resume-permissions';
import {
  createCodexBackgroundWorkRegistry,
  type CodexNativeBackgroundWork,
  readAllCodexBackgroundTerminalPages,
} from './background-work-registry';
import {
  ambientCodexMcpServerNames,
  enabledCodexMcpServerNames,
  excludeAmbientCodexMcpServers,
  flattenCodexThreadConfig,
  omitCodexMcpServersFromThreadConfig,
} from './thread-config';
import {
  codexThreadOpening,
  CodexThreadPermissionsError,
  withCodexThreadPermissions,
} from './thread-opening';
import {
  loadAccountCodexModelCatalog,
  loadBundledCodexModelCatalog,
} from './bundled-model-catalog';
import { isJsonValue } from './rollout-seed';
import { classifyCodexTransportError } from './transport-errors';
import {
  chatInputRefusal,
  type ChatInputAdmission,
} from '@canopy/protocol/remote-control/shell/input-delivery';
import { classifyCodexSteerError } from './steer-refusal';

type JsonRpcId = number | string;

interface CodexThreadRequestOptions {
  readonly owner: CodexAppServerConnectionOwner;
  readonly timeoutMs?: number;
  readonly rejectOnOwnerFailure?: boolean;
  readonly signal?: AbortSignal;
  readonly cancelInFlight?: boolean;
  readonly beforeSend?: () => void;
}

export function profileForThreadProvider(
  requested: CodexSpawnProfileRequest | undefined,
  params: Pick<ThreadStartParams, 'config' | 'modelProvider'>,
): CodexSpawnProfileRequest | undefined {
  const provider =
    params.modelProvider === undefined
      ? params.config?.model_provider
      : params.modelProvider;
  if (typeof provider !== 'string') return requested;

  const config = params.config;
  const providers = config?.model_providers;
  const nested =
    providers !== null &&
    typeof providers === 'object' &&
    !Array.isArray(providers)
      ? providers[provider]
      : undefined;
  const table =
    nested !== null && typeof nested === 'object' && !Array.isArray(nested)
      ? nested
      : config?.[`model_providers.${provider}`];
  const definition =
    table !== null && typeof table === 'object' && !Array.isArray(table)
      ? table
      : undefined;
  const args = [...(requested?.configArgs ?? [])];
  const providerFields: string[] = [];
  for (const key of [
    'name',
    'base_url',
    'wire_api',
    'requires_openai_auth',
    'env_key',
  ]) {
    const value =
      definition?.[key] ?? config?.[`model_providers.${provider}.${key}`];
    if (key === 'base_url' && requested?.threadOnlyProviderBaseUrl === true)
      continue;
    if (key === 'base_url' && typeof value === 'string') {
      let url: URL | undefined;
      try {
        url = new URL(value);
      } catch {}
      if (!url || url.username || url.password || url.search || url.hash)
        continue;
    }
    if (typeof value === 'string' || typeof value === 'boolean') {
      const assignment = `${key}=${JSON.stringify(value)}`;
      if (/^[A-Za-z0-9_-]+$/.test(provider)) {
        args.push('-c', `model_providers.${provider}.${assignment}`);
      } else {
        providerFields.push(assignment);
      }
    }
  }
  if (providerFields.length > 0) {
    args.push(
      '-c',
      `model_providers={${JSON.stringify(provider)}={${providerFields.join(',')}}}`,
    );
  }
  args.push('-c', `model_provider=${JSON.stringify(provider)}`);
  return { ...requested, configArgs: args };
}

function modelProviderParamFromThreadConfig(
  params: Pick<ThreadStartParams, 'config' | 'modelProvider'>,
): { modelProvider?: string } {
  const provider = params.config?.model_provider;
  return params.modelProvider === undefined && typeof provider === 'string'
    ? { modelProvider: provider }
    : {};
}

export interface CodexStartThreadRequest {
  params: ThreadStartParams;
  capabilitySnapshotId: string;
  reasoningRouteFamily?: string;
  capabilityLeaseKind?: CodexCapabilityLeaseFile['kind'];
  capabilityLeaseExpiresAt?: string;
  profile?: CodexSpawnProfileRequest;
  noteConfinedWrites?: NoteCodexConfinedWrites;
  checkSettings?: CheckCodexSettings;
}

export interface CodexResumeThreadRequest {
  params: ThreadResumeParams;
  capabilitySnapshotId: string;
  legacyCapabilitySnapshotId?: string;
  capabilityLeaseKind?: CodexCapabilityLeaseFile['kind'];
  capabilityLeaseExpiresAt?: string;
  profile?: CodexSpawnProfileRequest;
  refuseWhileStopping?: boolean;
  stopSignal?: AbortSignal;
  refuseLooserAnswer?: boolean;
  refuseOtherProfile?: boolean;
  capabilitySnapshotMismatchHint?: string;
  noteConfinedWrites?: NoteCodexConfinedWrites;
  checkSettings?: CheckCodexSettings;
}

export interface CodexForkThreadRequest {
  params: ThreadForkParams;
  capabilitySnapshotId: string;
  reasoningRouteFamily?: string;
  capabilityLeaseKind?: CodexCapabilityLeaseFile['kind'];
  capabilityLeaseExpiresAt?: string;
  profile?: CodexSpawnProfileRequest;
  noteConfinedWrites?: NoteCodexConfinedWrites;
  checkSettings?: CheckCodexSettings;
}

export interface CodexMaterializeThreadRequest extends CodexStartThreadRequest {
  items: JsonValue[];
}

export interface CodexEphemeralTurnRequest<
  T = unknown,
> extends CodexStartThreadRequest {
  turn: CodexRunTurnRequest;
  parseStructured?: (finalText: string) => T;
}

export interface CodexAdminRequestOptions {
  beforeSend?: (processNumber: number) => void;
  onLateResponse?: SoftRequestTimeout['onLateResponse'];
}

export interface CodexRuntimeAdmin {
  request<TMethod extends AppServerRequestMethod>(
    method: TMethod,
    params: AppServerRequestParams<TMethod>,
    profile?: CodexSpawnProfileRequest,
    options?: CodexAdminRequestOptions,
  ): Promise<AppServerRequestResponse<TMethod>>;
  onAccountUpdated(
    listener: (notification: AccountUpdatedNotification) => void,
    profile?: CodexSpawnProfileRequest,
  ): () => void;
  onRateLimitsUpdated(
    listener: (notification: AccountRateLimitsUpdatedNotification) => void,
    profile?: CodexSpawnProfileRequest,
  ): () => void;
  updateIdleTimeoutMinutes(minutes: number): void;
  suspendIdleWorkersForMemoryPressure(): number;
  suspendWorkersForExternalAuthChange(): Promise<number>;
  getResourceSnapshots(): CodexAppServerPoolResourceSnapshot[];
}

export type CodexInteractiveOwner = CodexAppServerConnectionOwner;

export interface CodexInteractiveClientRequest {
  profile?: CodexSpawnProfileRequest;
  threadConfig?: ThreadStartParams['config'];
  owner: CodexInteractiveOwner;
  processCallbacks?: CodexAppServerProcessCallbacks;
}

export interface CodexInteractiveTransport {
  isOnlyOwner(): boolean;
  isInitialized(): boolean;
  ingestionLag(): CodexIngestionLagSnapshot | undefined;
  harnessUserAgent(): string | undefined;
  ensureInitialized(options?: { signal?: AbortSignal }): Promise<void>;
  request<TMethod extends AppServerRequestMethod>(
    method: TMethod,
    params: AppServerRequestParams<TMethod>,
    options?: {
      timeoutMs?: number;
      rejectOnOwnerFailure?: boolean;
      signal?: AbortSignal;
      cancelInFlight?: boolean;
      beforeSend?: () => void;
    },
  ): Promise<AppServerRequestResponse<TMethod>>;
  send(payload: Record<string, unknown>): void;
  completePendingServerRequest(requestId: JsonRpcId): boolean;
  flushPendingServerRequests(shouldSendReplies: boolean): void;
  rejectPendingRequests(error: Error): void;
  rejectAllPendingRequests(error: Error): void;
  registerRootThread(threadId: string): void;
  registerSubagentThread(threadId: string): void;
  unregisterThread(threadId: string): void;
  unsubscribeThreadBestEffort(
    threadId: string,
    options?: { onlyIfUnowned?: boolean },
  ): void;
  rememberIdleThread(threadId: string): void;
  requiresThreadMaterialization(threadId: string): boolean;
  markThreadReady(threadId: string): void;
  recordLoadedThreadProviderRoute(threadId: string, identity: string): void;
  loadedThreadProviderRoute(threadId: string): string | undefined;
  onAccountUpdated(
    listener: (notification: AccountUpdatedNotification) => void,
  ): () => void;
  onRateLimitsUpdated(
    listener: (notification: AccountRateLimitsUpdatedNotification) => void,
  ): () => void;
  suspendIdleProcessIfIdle(): boolean;
  disposeOwnerActiveTurn(target: { threadId: string; turnId: string }): void;
  interruptTurn(target: { threadId: string; turnId: string }): Promise<void>;
  triggerSharedRestart(
    error: Error,
    recoveryTarget?: { threadId: string; turnId: string | null },
    force?: boolean,
  ): void;
  recycleUnresponsiveProcess(): boolean;
  release(): void;
}

export interface CodexMcpLauncherCommand {
  readonly command: string;
  readonly args: readonly string[];
}

export interface CodexRuntimeService {
  beginAuthentication(): CodexAuthenticationSession;
  startThread(request: CodexStartThreadRequest): Promise<CodexThreadHandle>;
  resumeThread(request: CodexResumeThreadRequest): Promise<CodexThreadHandle>;
  forkThread(request: CodexForkThreadRequest): Promise<CodexThreadHandle>;
  materializeThread(
    request: CodexMaterializeThreadRequest,
  ): Promise<CodexThreadHandle>;
  runEphemeralTurn<T>(
    request: CodexEphemeralTurnRequest<T>,
  ): Promise<CodexTurnOutcome<T>>;
  attachInteractiveClient(
    request: CodexInteractiveClientRequest,
  ): CodexInteractiveTransport;
  registerStdioMcpRoute(
    request: CodexStdioMcpLaunchRequest,
    options?: CodexStdioMcpRegistrationOptions,
  ): Promise<CodexStdioMcpLaunchRoute>;
  revokeStdioMcpRoutes(ownerId: string): Promise<void>;
  revokeStdioMcpRoute(routeId: string): Promise<void>;
  admin(): CodexRuntimeAdmin;
  getBundledModelCatalog(): Promise<unknown>;
  getAccountModelCatalog(): Promise<unknown>;
  getCanonicalState(): Promise<{ codexHome: string }>;
  shutdown(): Promise<void>;
}

interface ActiveTurn {
  turnId?: string;
  terminalRead?: boolean;
  transcriptDraining?: boolean;
  signal?: AbortSignal;
  pendingTerminalTurn?: Turn;
  pendingTerminalAdmission?: Promise<void>;
  items: ThreadItem[];
  tokenUsage: ThreadTokenUsage | null;
  onEvent?: (event: CodexRuntimeEvent) => void | Promise<void>;
  mcpElicitationPolicy?: CodexMcpElicitationPolicy;
  nativeApprovalPolicy?: CodexRunTurnRequest['nativeApprovalPolicy'];
  userInputPolicy?: CodexRunTurnRequest['userInputPolicy'];
  hostTools?: CodexHostToolDispatcher;
  hostToolController?: AbortController;
  resolve: (turn: Turn) => void;
  reject: (error: Error) => void;
}

const TURN_TERMINAL_NOTIFICATION_GRACE_MS = 5_000;
const CHILD_REQUEST_TIMEOUT_MS = 2_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readRecord(
  value: unknown,
  key: string,
): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null) {
    return null;
  }
  const nested: unknown = Reflect.get(value, key);
  return isRecord(nested) ? nested : null;
}

function readString(value: unknown, key: string): string | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  const nested: unknown = Reflect.get(value, key);
  return typeof nested === 'string' ? nested : undefined;
}

function readThreadConfigFields(value: unknown): {
  cwd: string | undefined;
  config: { [key: string]: JsonValue } | undefined;
} | null {
  if (!isRecord(value)) return null;
  const { cwd, config } = value;
  if (cwd !== undefined && cwd !== null && typeof cwd !== 'string') return null;
  if (config !== undefined && config !== null && !isRecord(config)) return null;
  let defined: { [key: string]: JsonValue } | undefined;
  if (isRecord(config)) {
    defined = {};
    for (const [key, entry] of Object.entries(config)) {
      if (entry !== undefined && isJsonValue(entry)) defined[key] = entry;
    }
  }
  return { cwd: cwd ?? undefined, config: defined };
}

function combineShutdownErrors(errors: unknown[]): Error {
  const error = new Error(
    'Codex runtime shutdown encountered multiple failures',
  );
  Object.defineProperty(error, 'cause', {
    value: errors[0],
    configurable: true,
  });
  Object.defineProperty(error, 'errors', {
    value: errors,
    configurable: true,
  });
  return error;
}

const AUTH_MODES = new Set([
  'apikey',
  'chatgpt',
  'chatgptAuthTokens',
  'headers',
  'agentIdentity',
  'personalAccessToken',
  'bedrockApiKey',
]);
const RATE_LIMIT_REACHED_TYPES = new Set([
  'rate_limit_reached',
  'workspace_owner_credits_depleted',
  'workspace_member_credits_depleted',
  'workspace_owner_usage_limit_reached',
  'workspace_member_usage_limit_reached',
]);

function isNullableString(value: unknown): boolean {
  return value === null || typeof value === 'string';
}

function isNullableNumber(value: unknown): boolean {
  return value === null || typeof value === 'number';
}

function isRateLimitWindow(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.usedPercent === 'number' &&
    isNullableNumber(value.windowDurationMins) &&
    isNullableNumber(value.resetsAt)
  );
}

function isCreditsSnapshot(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.hasCredits === 'boolean' &&
    typeof value.unlimited === 'boolean' &&
    isNullableString(value.balance)
  );
}

function isSpendControlLimitSnapshot(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.limit === 'string' &&
    typeof value.used === 'string' &&
    typeof value.remainingPercent === 'number' &&
    typeof value.resetsAt === 'number' &&
    (value.unit === 'credit' || value.unit === 'usd')
  );
}

function isAccountUpdatedNotification(
  value: unknown,
): value is Omit<AccountUpdatedNotification, 'reason'> & { reason?: unknown } {
  return (
    isRecord(value) &&
    (value.authMode === null ||
      (typeof value.authMode === 'string' && AUTH_MODES.has(value.authMode))) &&
    (value.planType === null || parsePlanType(value.planType) !== null)
  );
}

function isAccountRateLimitsUpdatedNotification(
  value: unknown,
): value is AccountRateLimitsUpdatedNotification {
  if (!isRecord(value) || !isRecord(value.rateLimits)) {
    return false;
  }
  const snapshot = value.rateLimits;
  return (
    isNullableString(snapshot.limitId) &&
    isNullableString(snapshot.limitName) &&
    (snapshot.primary === null || isRateLimitWindow(snapshot.primary)) &&
    (snapshot.secondary === null || isRateLimitWindow(snapshot.secondary)) &&
    (snapshot.credits === null || isCreditsSnapshot(snapshot.credits)) &&
    (snapshot.individualLimit === null ||
      isSpendControlLimitSnapshot(snapshot.individualLimit)) &&
    (snapshot.planType === null || parsePlanType(snapshot.planType) !== null) &&
    (snapshot.rateLimitReachedType === null ||
      (typeof snapshot.rateLimitReachedType === 'string' &&
        RATE_LIMIT_REACHED_TYPES.has(snapshot.rateLimitReachedType)))
  );
}

const THREAD_ITEM_TYPES = new Set(Object.keys(CODEX_THREAD_ITEM_DISPOSITIONS));

function isThreadItem(value: unknown): value is ThreadItem {
  if (!isRecord(value)) {
    return false;
  }
  const type = readString(value, 'type');
  const id = readString(value, 'id');
  if (!type || !id || !THREAD_ITEM_TYPES.has(type)) {
    return false;
  }
  if (type === 'agentMessage' || type === 'plan') {
    return typeof value.text === 'string';
  }
  return true;
}

function isTokenUsageBreakdown(value: unknown): boolean {
  if (!isRecord(value)) {
    return false;
  }
  return [
    'totalTokens',
    'inputTokens',
    'cachedInputTokens',
    'outputTokens',
    'reasoningOutputTokens',
  ].every((key) => typeof value[key] === 'number');
}

function isThreadTokenUsage(value: unknown): value is ThreadTokenUsage {
  return (
    isRecord(value) &&
    isTokenUsageBreakdown(value.total) &&
    isTokenUsageBreakdown(value.last) &&
    (value.modelContextWindow === null ||
      typeof value.modelContextWindow === 'number')
  );
}

function isTurn(value: unknown): value is Turn {
  if (!isRecord(value) || typeof value.id !== 'string') {
    return false;
  }
  if (
    value.status !== 'completed' &&
    value.status !== 'interrupted' &&
    value.status !== 'failed' &&
    value.status !== 'inProgress'
  ) {
    return false;
  }
  if (!Array.isArray(value.items) || !value.items.every(isThreadItem)) {
    return false;
  }
  return (
    value.error === null ||
    (isRecord(value.error) && typeof value.error.message === 'string')
  );
}

async function untilAborted(
  work: Promise<void>,
  signal: AbortSignal | undefined,
): Promise<void> {
  signal?.throwIfAborted();
  let stop = (): void => undefined;
  try {
    await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        stop = (): void => reject(new Error('turn_cancelled'));
        signal?.addEventListener('abort', stop, { once: true });
      }),
    ]);
  } finally {
    signal?.removeEventListener('abort', stop);
  }
}

function runningTurnId(turns: unknown): string | undefined {
  if (!Array.isArray(turns)) return undefined;
  const running: unknown = turns.find(
    (turn: unknown) => readString(turn, 'status') === 'inProgress',
  );
  return readString(running, 'id');
}

class RuntimeThreadHandle
  implements CodexThreadHandle, CodexAppServerConnectionOwner
{
  private activeTurn: ActiveTurn | null = null;
  private readonly hostToolCalls = new Map<
    JsonRpcId,
    {
      threadId: string;
      turnId: string;
      callId: string;
      controller: AbortController;
    }
  >();

  private readonly openHostToolRows = new Map<
    string,
    Extract<ThreadItem, { type: 'dynamicToolCall' }>
  >();
  private readonly stoppedHostToolRows = new Map<
    string,
    { text: string; synthetic: boolean }
  >();
  private childHost: CodexChildHost | null = null;
  private successor: RuntimeThreadHandle | null = null;
  private readonly stoppedChildren = new Set<string>();
  private readonly outdatedChildren = new Map<
    string,
    {
      readonly parentThreadId: string;
      running: boolean;
    }
  >();
  private renewal: Promise<void> = Promise.resolve();
  private readonly childStop = createCodexChildStop({
    children: () => this.liveChildren(),
    interrupt: (target) => this.interruptChild(target),
    read: (threadId) => this.readChildState(threadId),
    markEnded: (threadId) => this.markChildEnded(threadId),
    sharesProcess: () => this.connection.hasBusyPeer(this),
    leftRunning: (): void => this.childHost?.onChildrenLeftRunning?.(),
    giveUp: () =>
      this.connection.triggerSharedRestart(
        this,
        new Error('The sub-agents did not stop.'),
        { threadId: this.threadId, turnId: this.activeTurn?.turnId ?? null },
        true,
      ),
  });
  private readonly backgroundWorkRegistry: ReturnType<
    typeof createCodexBackgroundWorkRegistry
  >;

  private hostToolKey(
    threadId: string,
    turnId: string,
    callId: string,
  ): string {
    return JSON.stringify([threadId, turnId, callId]);
  }

  private rememberStoppedHostTool(key: string, text: string): void {
    if (this.stoppedHostToolRows.get(key)?.synthetic) return;
    this.stoppedHostToolRows.set(key, { text, synthetic: false });
  }

  private closeStoppedHostToolRows(
    active: ActiveTurn,
    turnId: string | undefined,
  ): Promise<void> | undefined {
    if (!turnId) return;
    const admissions: Promise<void>[] = [];
    for (const [key, open] of Array.from(this.openHostToolRows.entries())) {
      if (key !== this.hostToolKey(this.threadId, turnId, open.id)) continue;
      const stopped = this.stoppedHostToolRows.get(key);
      if (!stopped || stopped.synthetic) continue;
      stopped.synthetic = true;
      this.openHostToolRows.delete(key);
      const item: ThreadItem = {
        ...open,
        status: 'failed',
        success: false,
        contentItems: [{ type: 'inputText', text: stopped.text }],
      };
      active.items.push(item);
      const admission = active.onEvent?.({
        method: 'item/completed',
        params: { threadId: this.threadId, turnId, item },
      });
      if (admission) admissions.push(admission);
    }
    if (admissions.length > 0)
      return Promise.all(admissions).then(() => undefined);
  }

  private abortHostToolCalls(threadId?: string, turnId?: string): void {
    for (const call of Array.from(this.hostToolCalls.values())) {
      if (threadId !== undefined && call.threadId !== threadId) continue;
      if (turnId !== undefined && call.turnId !== turnId) continue;
      this.rememberStoppedHostTool(
        this.hostToolKey(call.threadId, call.turnId, call.callId),
        'The host tool call was cancelled; its effects may be incomplete.',
      );
      call.controller.abort();
    }
  }

  private disposed = false;

  constructor(
    readonly threadId: string,
    readonly capabilitySnapshotId: string,
    private readonly connection: CodexAppServerConnection,
    private readonly pool: CodexAppServerPool,
    private readonly onDispose: () => void,
    private readonly onDelete: () => Promise<void>,
    private readonly ephemeral = false,
    private readonly oneAccount = false,
    private readonly writes: OpenCodexConfinedWrites | null = null,
  ) {
    this.backgroundWorkRegistry = createCodexBackgroundWorkRegistry({
      rootThreadId: () => (this.disposed ? undefined : this.threadId),
      claimChild: (threadId) =>
        this.connection.claimSubagentThread(threadId, this),
    });
  }

  hasInFlightOperation(): boolean {
    return !this.disposed;
  }

  hasActiveTurn(): boolean {
    return this.activeTurn !== null;
  }

  hasLiveBackgroundWork(): boolean {
    return !this.disposed && this.backgroundWorkRegistry.hasLiveWork();
  }

  getActiveTurnInterruptTarget(): {
    threadId: string;
    turnId: string | null;
  } | null {
    return this.activeTurn
      ? { threadId: this.threadId, turnId: this.activeTurn.turnId ?? null }
      : null;
  }

  cancelPendingTurnStart(error: Error): void {
    this.abortHostToolCalls();
    this.activeTurn?.hostToolController?.abort();
    this.activeTurn?.reject(error);
    this.activeTurn = null;
  }

  rejectActiveTurn(error: Error): void {
    this.abortHostToolCalls();
    this.activeTurn?.hostToolController?.abort();
    this.activeTurn?.reject(error);
    this.activeTurn = null;
  }

  markProcessSuspended(): void {
    this.backgroundWorkRegistry.retireEpoch();
  }

  markProcessFailed(): void {
    this.backgroundWorkRegistry.retireEpoch();
    this.abortHostToolCalls();
    this.activeTurn?.hostToolController?.abort();
  }

  handleConnectionNotification(
    method: string,
    notification: Record<string, unknown>,
    transcriptDrain?: Promise<void>,
  ): void | Promise<void> {
    if (!this.disposed) {
      this.backgroundWorkRegistry.observe(method, notification.params);
      this.writes?.observe(method, notification.params);
    }
    const params = readRecord(notification, 'params');
    if (!params) {
      return;
    }
    if (method === 'serverRequest/resolved') {
      const requestId = params.requestId;
      if (typeof requestId === 'string' || typeof requestId === 'number') {
        const call = this.hostToolCalls.get(requestId);
        if (call && call.threadId === readString(params, 'threadId')) {
          this.connection.completePendingServerRequest(this, requestId);
          this.rememberStoppedHostTool(
            this.hostToolKey(call.threadId, call.turnId, call.callId),
            'The host tool call was cancelled; its effects may be incomplete.',
          );
          call.controller.abort();
        }
      }
      return;
    }
    if (this.disposed) {
      return;
    }
    if (method === 'thread/started') {
      const thread = readRecord(params, 'thread');
      const startedThreadId = thread ? readString(thread, 'id') : undefined;
      if (startedThreadId && startedThreadId !== this.threadId) {
        this.connection.claimSubagentThread(startedThreadId, this);
      }
    }
    this.guardChildren(method, params);
    const active = this.activeTurn;
    if (!active) {
      this.childHost?.onEventBetweenTurns({ method, params });
      return;
    }
    const completedTurn =
      method === 'turn/completed' ? readRecord(params, 'turn') : undefined;
    const completedTurnId = completedTurn
      ? readString(completedTurn, 'id')
      : undefined;
    const rootCompletion =
      completedTurn !== undefined &&
      readString(params, 'threadId') === this.threadId &&
      (!active.turnId || !completedTurnId || active.turnId === completedTurnId);
    const fatalError =
      method === 'error' &&
      Boolean(readRecord(params, 'error')) &&
      params.willRetry !== true;
    const terminalTurnId = completedTurnId ?? readString(params, 'turnId');
    const rootTerminal =
      rootCompletion ||
      (fatalError &&
        readString(params, 'threadId') === this.threadId &&
        (!terminalTurnId ||
          !active.turnId ||
          terminalTurnId === active.turnId));
    if (rootCompletion) active.terminalRead = true;
    if (rootTerminal) {
      this.abortHostToolCalls(this.threadId, terminalTurnId ?? active.turnId);
      active.hostToolController?.abort();
    }
    if (transcriptDrain) {
      if (rootCompletion) active.transcriptDraining = true;
      return transcriptDrain.then(
        () => {
          if (this.disposed || this.activeTurn !== active) return;
          if (rootCompletion) active.transcriptDraining = false;
          return this.handleConnectionNotification(method, notification);
        },
        (error: unknown) => {
          if (error instanceof TranscriptAdmissionDiscardedError) return;
          active.reject(
            error instanceof Error ? error : new Error(String(error)),
          );
          throw error;
        },
      );
    }
    if (rootTerminal) {
      const fallback = this.closeStoppedHostToolRows(
        active,
        terminalTurnId ?? active.turnId,
      );
      if (fallback)
        return fallback.then(() =>
          this.handleConnectionNotification(method, notification),
        );
    }
    if (
      (method === 'item/started' || method === 'item/completed') &&
      readString(params, 'threadId') === this.threadId
    ) {
      const item: unknown = params.item;
      const turnId = readString(params, 'turnId');
      if (turnId && isThreadItem(item) && item.type === 'dynamicToolCall') {
        const key = this.hostToolKey(this.threadId, turnId, item.id);
        if (this.stoppedHostToolRows.get(key)?.synthetic) return;
        if (method === 'item/started') this.openHostToolRows.set(key, item);
        else {
          this.openHostToolRows.delete(key);
          this.stoppedHostToolRows.delete(key);
        }
      }
    }
    const admission = active.onEvent?.({ method, params });

    if (readString(params, 'threadId') !== this.threadId) {
      return admission;
    }
    if (method === 'turn/started') {
      const turn = readRecord(params, 'turn');
      active.turnId = turn ? readString(turn, 'id') : undefined;
      return admission;
    }
    if (method === 'item/completed') {
      const item: unknown = params.item;
      if (isThreadItem(item)) {
        active.items.push(item);
      }
      return admission;
    }
    if (method === 'thread/tokenUsage/updated') {
      const tokenUsage: unknown = params.tokenUsage;
      if (isThreadTokenUsage(tokenUsage)) {
        active.tokenUsage = tokenUsage;
      }
      return admission;
    }
    let terminalTurn: unknown =
      method === 'turn/completed' ? params.turn : undefined;
    if (method === 'error' && params.willRetry === false) {
      const turnId = readString(params, 'turnId');
      const error = readRecord(params, 'error');
      if (turnId && error && readString(error, 'message')) {
        terminalTurn = {
          id: turnId,
          status: 'failed',
          items: [],
          itemsView: 'full',
          error,
          startedAt: null,
          completedAt: null,
          durationMs: null,
        };
      }
    }
    if (method === 'turn/completed' || terminalTurn !== undefined) {
      const turn: unknown = terminalTurn;
      if (isTurn(turn)) {
        if (!active.turnId) {
          active.pendingTerminalTurn = turn;
          if (admission) {
            active.pendingTerminalAdmission = admission;
            void admission.catch((error: unknown) => {
              active.reject(
                error instanceof Error ? error : new Error(String(error)),
              );
            });
          }
          return;
        }
        if (turn.id !== active.turnId) {
          return admission;
        }
        if (admission) {
          return admission.then(
            () => active.resolve(turn),
            (error: unknown) => {
              active.reject(
                error instanceof Error ? error : new Error(String(error)),
              );
              throw error;
            },
          );
        }
        active.hostToolController?.abort();
        active.resolve(turn);
      } else {
        active.hostToolController?.abort();
        active.reject(new Error('Codex emitted a malformed terminal turn'));
      }
    }
    return admission;
  }

  async handleRequestUserInput(
    requestId: JsonRpcId,
    request: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<void> {
    const active = this.activeTurn;
    const params = readRecord(request, 'params');
    const child = this.childHostFor(readString(params, 'threadId'));
    const policy = (child ?? active)?.userInputPolicy;
    if (policy && params) {
      const answers = await policy(params, signal).catch(() => null);
      if (!child && this.activeTurn !== active) return;
      if (answers) {
        if (this.completeRequest(requestId))
          this.connection.send({ id: requestId, result: answers });
        return;
      }
    }
    if (!this.completeRequest(requestId)) return;
    this.connection.send({
      id: requestId,
      error: {
        code: -32000,
        message: 'User input is unavailable for this runtime policy',
      },
    });
  }

  async handleDynamicToolCall(
    requestId: JsonRpcId,
    request: Record<string, unknown>,
  ): Promise<void> {
    const active = this.activeTurn;
    const dispatcher = active?.hostTools;
    const controller = new AbortController();
    const params = readRecord(request, 'params');
    const threadId = params ? (readString(params, 'threadId') ?? '') : '';
    const turnId = params ? (readString(params, 'turnId') ?? '') : '';
    const callId = params ? (readString(params, 'callId') ?? '') : '';
    this.hostToolCalls.set(requestId, {
      threadId,
      turnId,
      callId,
      controller,
    });
    try {
      const result = dispatcher
        ? await dispatcher.run(request, controller.signal)
        : {
            contentItems: [
              {
                type: 'inputText',
                text: 'Dynamic tools are unavailable for this runtime policy',
              },
            ],
            success: false,
          };
      if (!result.success) {
        const content = result.contentItems.find(
          (item) => item.type === 'inputText',
        );
        this.rememberStoppedHostTool(
          this.hostToolKey(threadId, turnId, callId),
          content?.type === 'inputText'
            ? content.text
            : 'The host tool call failed.',
        );
      }
      if (
        this.disposed ||
        ((controller.signal.aborted ||
          active?.hostToolController?.signal.aborted) &&
          result.success)
      )
        return;
      if (!this.completeRequest(requestId)) return;
      this.connection.send({ id: requestId, result });
    } finally {
      this.hostToolCalls.delete(requestId);
    }
  }

  async handleApprovalRequest(
    requestId: JsonRpcId,
    method: string,
    request: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<void> {
    const active = this.activeTurn;
    const child = this.childHostFor(
      readString(readRecord(request, 'params'), 'threadId'),
    );
    const policy = (child ?? active)?.nativeApprovalPolicy;
    if (
      policy &&
      [
        'item/fileChange/requestApproval',
        'item/commandExecution/requestApproval',
        'item/permissions/requestApproval',
      ].includes(method)
    ) {
      let result: Record<string, unknown> =
        method === 'item/permissions/requestApproval'
          ? { permissions: {}, scope: 'turn' }
          : { decision: 'decline' };
      try {
        result = await policy(method, request, signal);
      } catch {}
      if (
        (!child && this.activeTurn !== active) ||
        !this.completeRequest(requestId)
      )
        return;
      this.connection.send({ id: requestId, result });
      return;
    }
    if (!this.completeRequest(requestId)) return;
    if (method === 'item/tool/requestUserInput') {
      this.connection.send({
        id: requestId,
        error: {
          code: -32000,
          message: 'User input is unavailable for this runtime policy',
        },
      });
      return Promise.resolve();
    }
    const result =
      method === 'mcpServer/elicitation/request'
        ? {
            action: 'decline',
            content: null,
            _meta: null,
          }
        : method === 'item/permissions/requestApproval'
          ? { permissions: {}, scope: 'turn' }
          : method === 'applyPatchApproval' || method === 'execCommandApproval'
            ? { decision: 'denied' }
            : { decision: 'decline' };
    this.connection.send({ id: requestId, result });
    return Promise.resolve();
  }

  async handleMcpElicitation(
    requestId: JsonRpcId,
    request: Record<string, unknown>,
    toolCall: CodexMcpToolCallContext,
    approvalKind: string,
    signal?: AbortSignal,
  ): Promise<void> {
    void request;
    const active = this.activeTurn;
    const child = this.childHostFor(toolCall.threadId);
    const policy = (child ?? active)?.mcpElicitationPolicy;
    let approved = false;
    if (policy) {
      try {
        const evaluation = await policy.evaluate(
          {
            threadId: toolCall.threadId,
            ...(toolCall.turnId !== undefined && { turnId: toolCall.turnId }),
            serverName: toolCall.serverName,
            toolName: toolCall.toolName,
            arguments: toolCall.arguments,
            normalizedArguments: toolCall.normalizedArguments,
            approvalKind,
          },
          signal,
        );
        approved =
          evaluation.approved &&
          (!evaluation.externalMutation || policy.allowExternalMutation);
      } catch {
        approved = false;
      }
    }
    approved =
      approved &&
      (child !== undefined ||
        (this.activeTurn === active && active?.signal?.aborted !== true));
    if (!this.completeRequest(requestId)) {
      return;
    }
    const result: McpServerElicitationRequestResponse = {
      action: approved ? 'accept' : 'decline',
      content: null,
      _meta: null,
    };
    this.connection.send({ id: requestId, result });
  }

  async runTurn(request: CodexRunTurnRequest): Promise<CodexTurnOutcome> {
    if (this.disposed) {
      throw new Error('Codex thread handle is disposed');
    }
    if (this.activeTurn) {
      throw new Error('A Codex turn is already active for this thread');
    }
    if (request.signal?.aborted) {
      return {
        status: 'interrupted',
        threadId: this.threadId,
        finalText: '',
        usage: {},
      };
    }
    if (this.connection.isThreadCancelling(this.threadId))
      throw new CodexThreadStoppingError(this.threadId);

    let resolveCompleted: (turn: Turn) => void = () => undefined;
    let rejectCompleted: (error: Error) => void = () => undefined;
    const completed = new Promise<Turn>((resolve, reject) => {
      resolveCompleted = resolve;
      rejectCompleted = reject;
    });
    const active: ActiveTurn = {
      items: [],
      signal: request.signal,
      tokenUsage: null,
      onEvent: request.onEvent,
      mcpElicitationPolicy: request.mcpElicitationPolicy,
      nativeApprovalPolicy: request.nativeApprovalPolicy,
      userInputPolicy: request.userInputPolicy,
      resolve: resolveCompleted,
      reject: rejectCompleted,
    };
    if (request.hostToolPolicy) {
      active.hostToolController = new AbortController();
      active.hostTools = new CodexHostToolDispatcher(
        this.threadId,
        () => active.turnId,
        request.hostToolPolicy,
        active.hostToolController.signal,
      );
    }
    this.openHostToolRows.clear();
    this.stoppedChildren.clear();
    this.activeTurn = active;

    let cancellationRequested = false;
    let totalTimer: NodeJS.Timeout | undefined;
    let cancelTerminalNotificationDeadline: (() => void) | undefined;
    const scheduleTerminalNotificationDeadline = (target: {
      threadId: string;
      turnId: string;
    }): void => {
      if (
        this.activeTurn !== active ||
        active.terminalRead ||
        cancelTerminalNotificationDeadline
      ) {
        return;
      }
      cancelTerminalNotificationDeadline =
        this.connection.scheduleBacklogAwareDeadline(
          this,
          TURN_TERMINAL_NOTIFICATION_GRACE_MS,
          (): void => {
            if (this.activeTurn !== active || active.terminalRead) {
              return;
            }
            const error = new Error(
              'Codex turn did not emit a terminal notification after interrupt',
            );
            active.reject(error);
            this.connection.triggerSharedRestart(this, error, target, true);
          },
        );
    };
    const onAbort = (): void => {
      if (cancellationRequested || active.transcriptDraining) {
        return;
      }
      cancellationRequested = true;
      active.hostToolController?.abort();
      const target = this.getActiveTurnInterruptTarget() ?? {
        threadId: this.threadId,
        turnId: null,
      };
      if (target.turnId) {
        const activeTarget = {
          threadId: target.threadId,
          turnId: target.turnId,
        };
        void this.connection
          .interruptTurn(this, activeTarget)
          .then(() => scheduleTerminalNotificationDeadline(activeTarget))
          .catch((error: unknown) => {
            active.reject(
              error instanceof Error ? error : new Error(String(error)),
            );
          });
        return;
      }
      this.connection.triggerSharedRestart(
        this,
        new Error('turn_cancelled'),
        target,
      );
    };
    request.signal?.addEventListener('abort', onAbort, { once: true });
    if (request.totalTimeoutMs !== undefined) {
      totalTimer = setTimeout(onAbort, request.totalTimeoutMs);
      totalTimer.unref?.();
    }

    try {
      const {
        signal: _signal,
        startupTimeoutMs,
        totalTimeoutMs: _totalTimeoutMs,
        beforeSend,
        onSent,
        onEvent: _onEvent,
        mcpElicitationPolicy: _mcpElicitationPolicy,
        hostToolPolicy: _hostToolPolicy,
        nativeApprovalPolicy: _nativeApprovalPolicy,
        userInputPolicy: _userInputPolicy,
        ...turnParams
      } = request;
      void _signal;
      void _totalTimeoutMs;
      void _onEvent;
      void _mcpElicitationPolicy;
      void _hostToolPolicy;
      void _nativeApprovalPolicy;
      void _userInputPolicy;
      this.writes?.turnSent(this.threadId);
      const pendingStart = this.connection.request(
        'turn/start',
        { ...turnParams, threadId: this.threadId },
        {
          owner: this,
          timeoutMs: startupTimeoutMs,
          signal: request.signal,
          beforeSend: (): void => {
            if (cancellationRequested || this.activeTurn !== active)
              throw new Error('turn_cancelled');
            beforeSend?.();
          },
          ...(onSent && { onSent: (): void => onSent() }),
        },
      );
      const response = await Promise.race([
        pendingStart,
        completed.then(() => pendingStart),
      ]);
      const responseTurn = isRecord(response) ? response.turn : undefined;
      if (!isTurn(responseTurn))
        throw new Error('Codex turn/start returned a malformed turn');
      active.turnId = responseTurn.id;
      if (active.pendingTerminalTurn?.id === active.turnId) {
        const terminalTurn = active.pendingTerminalTurn;
        active.hostToolController?.abort();
        if (active.pendingTerminalAdmission) {
          void active.pendingTerminalAdmission.then(
            () => active.resolve(terminalTurn),
            (error: unknown) =>
              active.reject(
                error instanceof Error ? error : new Error(String(error)),
              ),
          );
        } else {
          active.resolve(terminalTurn);
        }
      }
      if (cancellationRequested) {
        const activeTarget = {
          threadId: this.threadId,
          turnId: active.turnId,
        };
        await this.connection.interruptTurn(this, activeTarget);
        scheduleTerminalNotificationDeadline(activeTarget);
      }
      const turn = await completed;
      const status = turn.status === 'inProgress' ? 'failed' : turn.status;
      const items = active.items.length > 0 ? active.items : turn.items;
      const finalText = finalAssistantText(items);
      const plan = proposedPlanText(items, finalText);
      return {
        status,
        threadId: this.threadId,
        turnId: turn.id,
        finalText,
        ...(plan ? { proposedPlanText: plan } : {}),
        usage: helperUsageFromThreadTokenUsage(active.tokenUsage),
        ...(turn.error?.message ? { error: turn.error.message } : {}),
        ...(turn.error?.codexErrorInfo
          ? { errorInfo: turn.error.codexErrorInfo }
          : {}),
      };
    } catch (error) {
      const startupTimedOut =
        error instanceof Error &&
        error.name === 'CodexAppServerRequestTimeoutError' &&
        !active.turnId;
      if (startupTimedOut && !cancellationRequested) {
        cancellationRequested = true;
        this.connection.triggerSharedRestart(
          this,
          new Error('turn_start_timeout'),
          { threadId: this.threadId, turnId: null },
        );
      }
      const transportFailure = classifyCodexTransportError(error);
      return {
        status: cancellationRequested ? 'interrupted' : 'failed',
        threadId: this.threadId,
        turnId: active.turnId,
        finalText: finalAssistantText(active.items),
        usage: helperUsageFromThreadTokenUsage(active.tokenUsage),
        error: error instanceof Error ? error.message : String(error),
        ...(transportFailure ? { transportFailure } : {}),
      };
    } finally {
      active.hostToolController?.abort();
      if (totalTimer) {
        clearTimeout(totalTimer);
      }
      cancelTerminalNotificationDeadline?.();
      request.signal?.removeEventListener('abort', onAbort);
      if (this.activeTurn === active) {
        this.activeTurn = null;
        this.connection.notifyOwnerTurnSettled(this);
      }
    }
  }

  async injectItems(items: JsonValue[]): Promise<void> {
    await this.connection.request(
      'thread/inject_items',
      { threadId: this.threadId, items },
      { owner: this },
    );
  }

  async sample({
    expectedTurnId,
    signal,
    timeoutMs,
  }: CodexThreadSampleRequest): Promise<string | null> {
    signal.throwIfAborted();
    let sent: JsonRpcId | undefined;
    const cancel = (): void => {
      if (sent === undefined || this.disposed) return;
      void this.connection
        .request(
          'thread/sample/cancel',
          { requestId: sent },
          { owner: this, timeoutMs: 5_000 },
        )
        .catch(() => undefined);
    };
    const response = this.connection.request(
      'thread/sample',
      {
        threadId: this.threadId,
        expectedTurnId,
        prompt: CODEX_PROMPT_SUGGESTION_PROMPT,
        effort: CODEX_PROMPT_SUGGESTION_EFFORT,
      },
      {
        owner: this,
        ...(timeoutMs !== undefined && { timeoutMs }),
        onSent: (id) => {
          sent = id;
        },
      },
    );
    void response.catch(() => undefined);
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<never>((_, reject) => {
      onAbort = (): void => {
        cancel();
        reject(
          signal.reason instanceof Error
            ? signal.reason
            : new Error('The Codex sample was cut short.'),
        );
      };
      signal.addEventListener('abort', onAbort, { once: true });
    });
    void aborted.catch(() => undefined);
    try {
      return codexPromptSuggestionText(await Promise.race([response, aborted]));
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort);
    }
  }

  async submitSteeringInput(
    text: string,
    attemptId: string,
    expectedTurnId?: string,
  ): Promise<ChatInputAdmission> {
    const turnId = this.activeTurn?.terminalRead
      ? undefined
      : this.activeTurn?.turnId;
    if (!turnId || (expectedTurnId && expectedTurnId !== turnId))
      return {
        kind: 'rejected',
        attemptId,
        reason: 'The active turn no longer accepts steering',
        fallback: 'ordinary',
        refusal: chatInputRefusal(
          turnId ? 'turn-id-mismatch' : 'not-steerable',
        ),
      };
    try {
      await this.connection.request(
        'turn/steer',
        {
          threadId: this.threadId,
          expectedTurnId: turnId,
          clientUserMessageId: attemptId,
          input: [{ type: 'text', text, text_elements: [] }],
        },
        { owner: this },
      );
      return { kind: 'accepted', attemptId, providerTurnId: turnId };
    } catch (error) {
      const classified = classifyCodexSteerError(error);
      return classified.kind === 'refusal'
        ? {
            kind: 'rejected',
            attemptId,
            reason: 'The active turn no longer accepts steering',
            fallback: 'ordinary',
            refusal: classified.refusal,
          }
        : {
            kind: 'unknown',
            attemptId,
            reason:
              'Delivery was not confirmed. This message will not be resent automatically.',
            failure: classified.failure,
          };
    }
  }

  async interrupt(): Promise<void> {
    this.abortHostToolCalls();
    this.activeTurn?.hostToolController?.abort();
    const target = this.getActiveTurnInterruptTarget();
    if (!target) {
      return;
    }
    if (!target.turnId) {
      this.connection.triggerSharedRestart(
        this,
        new Error('turn_cancelled'),
        target,
      );
      return;
    }
    await this.connection.interruptTurn(this, {
      threadId: target.threadId,
      turnId: target.turnId,
    });
  }

  stopped(): Promise<void> {
    return this.connection.whenThreadStopped(this.threadId);
  }

  async unsubscribe(): Promise<void> {
    if (this.disposed) {
      return;
    }
    await this.endWrites();
    await this.requestUnsubscribe();
    this.dispose();
  }

  async delete(): Promise<void> {
    if (this.disposed) {
      return;
    }
    await this.endWrites();
    try {
      if (this.ephemeral) {
        await this.requestUnsubscribe();
      } else {
        await this.connection
          .request(
            'thread/delete',
            { threadId: this.threadId },
            { owner: this, timeoutMs: 10_000 },
          )
          .catch(async (error: unknown) => {
            const message =
              error instanceof Error ? error.message : String(error);
            if (!/not found/i.test(message)) {
              await this.requestUnsubscribe();
              throw error;
            }
          });
      }
      await this.onDelete();
    } finally {
      this.dispose();
    }
  }

  hostChildren(
    host: CodexChildHost,
    known: ReadonlyMap<string, string> = new Map<string, string>(),
  ): void {
    if (this.disposed) return;
    this.childHost = host;
    this.backgroundWorkRegistry.knowChildren(
      new Map(
        [...known].filter(([threadId]) =>
          this.connection.claimSubagentThread(threadId, this),
        ),
      ),
    );
  }

  takeChildren(previous: CodexThreadHandle): void {
    if (
      this.disposed ||
      previous === this ||
      !(previous instanceof RuntimeThreadHandle) ||
      previous.connection !== this.connection
    )
      return;
    const { work } = previous.backgroundWorkRegistry.snapshot();
    previous.successor = this;
    this.connection.moveSubagentThreads(previous, this, this.threadId);
    this.backgroundWorkRegistry.adoptChildren(
      work.flatMap((entry) => (entry.kind === 'child' ? [entry] : [])),
    );
  }

  private liveChildren(): Extract<
    CodexNativeBackgroundWork,
    { kind: 'child' }
  >[] {
    return this.backgroundWorkRegistry
      .snapshot()
      .work.flatMap((entry) =>
        entry.kind === 'child' && this.ownsThread(entry.threadId)
          ? [entry]
          : [],
      );
  }

  childrenAtWork(): number {
    return this.liveChildren().length;
  }

  async confirmChildrenAtWork(): Promise<void> {
    const turnOf = (threadId: string): string | undefined =>
      this.liveChildren().find((child) => child.threadId === threadId)?.turnId;
    await Promise.all(
      this.liveChildren().map(async ({ threadId, turnId }) => {
        const state = await this.readChildState(threadId).catch(
          () => undefined,
        );
        if (state && state.kind !== 'running' && turnOf(threadId) === turnId)
          this.markChildEnded(threadId);
      }),
    );
  }

  ownsThread(threadId: string): boolean {
    return this.connection.resolveOwnerForThread(threadId) === this;
  }

  private markChildEnded(threadId: string): void {
    this.backgroundWorkRegistry.observe('thread/status/changed', {
      threadId,
      status: { type: 'idle' },
    });
  }

  private async readChildState(threadId: string): Promise<CodexChildState> {
    const process = this.disposed ? null : this.backgroundRequest();
    if (!process) return { kind: 'running' };
    const options = { ...process, timeoutMs: CHILD_REQUEST_TIMEOUT_MS };
    const read = async (includeTurns: boolean): Promise<unknown> =>
      this.connection.request(
        'thread/read',
        { threadId, includeTurns },
        options,
      );
    let response: unknown;
    try {
      response = await read(true).catch((error: unknown) => {
        if (isCodexThreadGone(error, threadId)) throw error;
        return read(false);
      });
    } catch (error) {
      if (isCodexThreadGone(error, threadId)) return { kind: 'gone' };
      throw error;
    }
    const thread = readRecord(response, 'thread');
    const status = readRecord(thread, 'status');
    const type = status && readString(status, 'type');
    if (type === 'systemError' || type === 'notLoaded') return { kind: 'idle' };
    const inTurns = runningTurnId(thread?.turns);
    if (inTurns !== undefined) return { kind: 'running', turnId: inTurns };
    if (status && type !== 'active') return { kind: 'idle' };
    const page: unknown = await this.connection
      .request('thread/turns/list', { threadId, limit: 1 }, options)
      .catch(() => undefined);
    const turnId = runningTurnId(isRecord(page) ? page.data : undefined);
    return { kind: 'running', ...(turnId !== undefined && { turnId }) };
  }

  async renewChildren(parents: ReadonlyMap<string, string>): Promise<void> {
    const live = new Set(this.liveChildren().map(({ threadId }) => threadId));
    for (const [threadId, parentThreadId] of parents)
      this.outdatedChildren.set(threadId, {
        parentThreadId,
        running: live.has(threadId),
      });
    await this.renewIdleChildren();
  }

  private renewIdleChildren(): Promise<void> {
    this.renewal = this.renewal.then(async () => {
      for (const [threadId] of [...this.outdatedChildren].reverse())
        await this.renewChild(threadId);
    });
    return this.renewal;
  }

  private hasWorkBelow(threadId: string): boolean {
    return this.liveChildren().some(({ parentThreadId }) => {
      let above: string | undefined = parentThreadId;
      while (above !== undefined && above !== threadId)
        above = this.outdatedChildren.get(above)?.parentThreadId;
      return above === threadId;
    });
  }

  private async renewChild(threadId: string): Promise<void> {
    const options = this.disposed ? null : this.backgroundRequest();
    if (
      !options ||
      this.outdatedChildren.get(threadId)?.running !== false ||
      !this.ownsThread(threadId) ||
      this.hasWorkBelow(threadId)
    )
      return;
    for (const method of ['thread/archive', 'thread/unarchive'] as const)
      await this.connection.request(method, { threadId }, options).then(
        () => this.outdatedChildren.delete(threadId),
        () => undefined,
      );
  }

  async interruptChildren(only?: readonly string[]): Promise<void> {
    await this.stopChildThreads(only);
  }

  private stopChildThreads(only?: readonly string[]): Promise<boolean> {
    const stopping =
      only ?? this.connection.subagentThreadsOf(this, this.threadId);
    for (const threadId of stopping) this.stoppedChildren.add(threadId);
    return this.disposed
      ? Promise.resolve(false)
      : this.childStop.stop(stopping);
  }

  private async interruptChild({
    threadId,
    turnId,
  }: CodexTurnTarget): Promise<CodexStopAnswer> {
    const options = this.disposed ? null : this.backgroundRequest();
    if (!options) return 'refused';
    try {
      await this.connection.request(
        'turn/interrupt',
        { threadId, turnId },
        { ...options, timeoutMs: CHILD_REQUEST_TIMEOUT_MS },
      );
      return 'asked';
    } catch (error) {
      if (isCodexThreadGone(error, threadId)) return 'gone';
      return error instanceof CodexAppServerRequestTimeoutError
        ? 'asked'
        : 'refused';
    }
  }

  private guardChildren(method: string, params: Record<string, unknown>): void {
    if (method !== 'turn/started' && method !== 'turn/completed') return;
    const threadId = readString(params, 'threadId');
    const turnId = readString(readRecord(params, 'turn'), 'id');
    if (!threadId || !turnId) return;
    const outdated = this.outdatedChildren.get(threadId);
    if (method === 'turn/completed') {
      this.childStop.ended(threadId);
      if (outdated) outdated.running = false;
      if (this.outdatedChildren.size > 0) void this.renewIdleChildren();
      return;
    }
    const parentThreadId = this.liveChildren().find(
      (child) => child.threadId === threadId,
    )?.parentThreadId;
    const stopped =
      this.stoppedChildren.has(threadId) ||
      (parentThreadId !== undefined &&
        this.stoppedChildren.has(parentThreadId));
    if (stopped) this.stoppedChildren.add(threadId);
    if (!stopped && outdated?.running !== false) return;
    void this.stopChildThreads([threadId]);
  }

  private childHostFor(
    threadId: string | undefined,
  ): CodexChildHost | undefined {
    return threadId !== undefined && threadId !== this.threadId
      ? (this.childHost ?? undefined)
      : undefined;
  }

  private completeRequest(requestId: JsonRpcId): boolean {
    const owner = this.successor
      ? this.successor.completeRequest(requestId)
      : false;
    return (
      owner || this.connection.completePendingServerRequest(this, requestId)
    );
  }

  async readChildThread(threadId: string): Promise<unknown> {
    const options = this.disposed ? null : this.backgroundRequest();
    if (!options) return null;
    const response: unknown = await this.connection.request(
      'thread/read',
      { threadId, includeTurns: false },
      options,
    );
    return isRecord(response) ? response.thread : null;
  }

  backgroundWork(): CodexThreadBackgroundWork | null {
    if (this.disposed) return null;
    const { epoch, work, reconciling } = this.backgroundWorkRegistry.snapshot();
    return {
      epoch,
      liveTaskCount: work.length,
      tasks: work.flatMap((each): CodexLeftTask[] => {
        if (each.kind === 'child')
          return [
            {
              taskId: each.id,
              kind: 'agent',
              ...(each.toolUseId && { toolUseId: each.toolUseId }),
            },
          ];
        return each.foreground
          ? []
          : [{ taskId: each.id, kind: 'command', toolUseId: each.itemId }];
      }),
      reconciling:
        reconciling || this.connection.isThreadCancelling(this.threadId),
    };
  }

  subscribeBackgroundWork(listener: () => void): () => void {
    return this.backgroundWorkRegistry.subscribe(() => listener());
  }

  usageLimitResetsAt(): number | undefined {
    return this.oneAccount ? this.connection.usageLimitResetsAt() : undefined;
  }

  appServerProcess(): number | undefined {
    return this.disposed ? undefined : this.connection.liveProcessNumber();
  }

  private backgroundRequest(): {
    owner: RuntimeThreadHandle;
    timeoutMs: number;
    idleNeutral: true;
    beforeSend: (processNumber: number) => void;
  } | null {
    const process = this.appServerProcess();
    if (process === undefined) return null;
    return {
      owner: this,
      timeoutMs: 10_000,
      idleNeutral: true,
      beforeSend: (processNumber) => {
        if (processNumber !== process)
          throw new Error('The app-server that ran the thread is gone.');
      },
    };
  }

  async reconcileBackgroundWork(): Promise<boolean> {
    const options = this.disposed ? null : this.backgroundRequest();
    if (!options) return false;
    const registry = this.backgroundWorkRegistry;
    const token = registry.beginReconciliation(this.threadId);
    try {
      const records = await readAllCodexBackgroundTerminalPages(
        (params) =>
          this.connection.request(
            'thread/backgroundTerminals/list',
            params,
            options,
          ),
        this.threadId,
      );
      return registry.commitTerminalPages(token, records);
    } catch {
      registry.failReconciliation(token);
      return false;
    }
  }

  async cleanBackgroundWork(): Promise<boolean> {
    const options = this.disposed ? null : this.backgroundRequest();
    if (!options) return false;
    const threadIds = new Set([
      this.threadId,
      ...this.backgroundWorkRegistry
        .snapshot()
        .work.map(({ threadId }) => threadId)
        .filter((threadId) => this.ownsThread(threadId)),
    ]);
    const stopped = await this.stopChildThreads();
    const cleaned = await Promise.all(
      [...threadIds].map((threadId) =>
        this.connection
          .request('thread/backgroundTerminals/clean', { threadId }, options)
          .then(
            () => true,
            (error: unknown) =>
              threadId !== this.threadId && isCodexThreadGone(error, threadId),
          ),
      ),
    );
    return stopped && cleaned.every(Boolean);
  }

  release(): void {
    this.dispose();
  }

  sharesAppServerWith(other: CodexThreadHandle): boolean {
    return (
      other instanceof RuntimeThreadHandle &&
      other.connection === this.connection
    );
  }

  canRunNextTurn(): boolean {
    if (
      this.appServerProcess() === undefined ||
      this.activeTurn ||
      this.connection.rootThreadOwnerOf(this.threadId) !== this
    )
      return false;
    try {
      this.connection.assertThreadNotStopping(this.threadId);
      return true;
    } catch {
      return false;
    }
  }

  async leaveThread(): Promise<void> {
    if (this.appServerProcess() !== undefined) await this.requestUnsubscribe();
  }

  private requestUnsubscribe(): Promise<void> {
    if (this.connection.isThreadCancelling(this.threadId)) {
      return Promise.resolve();
    }
    return this.connection
      .request(
        'thread/unsubscribe',
        { threadId: this.threadId },
        { owner: this, timeoutMs: 5_000 },
      )
      .then(
        () => undefined,
        () => undefined,
      );
  }

  private async endWrites(): Promise<void> {
    if (!this.writes) return;
    const options = this.backgroundRequest() ?? undefined;
    await this.writes.end(
      options && {
        threadId: this.threadId,
        list: (params): Promise<unknown> =>
          this.connection.request(
            'thread/backgroundTerminals/list',
            params,
            options,
          ),
      },
    );
  }

  private dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    void this.writes?.end();
    this.childStop.close();
    this.backgroundWorkRegistry.retireEpoch();
    this.abortHostToolCalls();
    this.activeTurn?.hostToolController?.abort();
    this.connection.unregisterThread(this.threadId, this);
    this.pool.release(this.connection, this);
    this.onDispose();
  }
}

class AdminOwner implements CodexAppServerConnectionOwner {
  private activeOperations = 0;
  private readonly mcpStartupStates = new Map<
    string,
    Map<
      string,
      {
        status: 'starting' | 'ready' | 'failed' | 'cancelled';
        error?: string;
      }
    >
  >();
  private readonly accountUpdatedListeners = new Set<
    (notification: AccountUpdatedNotification) => void
  >();
  private readonly rateLimitsUpdatedListeners = new Set<
    (notification: AccountRateLimitsUpdatedNotification) => void
  >();

  hasActiveTurn = (): boolean => false;
  hasInFlightOperation = (): boolean => this.activeOperations > 0;
  getActiveTurnInterruptTarget = (): null => null;
  cancelPendingTurnStart = (): void => {};
  rejectActiveTurn = (): void => {};
  markProcessSuspended = (): void => {};
  markProcessFailed = (): void => {};
  handleConnectionNotification = (
    method: string,
    notification: Record<string, unknown>,
  ): void => {
    const params = readRecord(notification, 'params');
    if (!params) return;
    if (method === 'mcpServer/startupStatus/updated') {
      const threadId = readString(params, 'threadId');
      const name = readString(params, 'name');
      const status = readString(params, 'status');
      if (
        threadId &&
        name &&
        (status === 'starting' ||
          status === 'ready' ||
          status === 'failed' ||
          status === 'cancelled')
      ) {
        const states =
          this.mcpStartupStates.get(threadId) ??
          new Map<
            string,
            {
              status: 'starting' | 'ready' | 'failed' | 'cancelled';
              error?: string;
            }
          >();
        const error =
          readString(params, 'error') ??
          readString(params, 'failureReason') ??
          undefined;
        states.set(name, error ? { status, error } : { status });
        this.mcpStartupStates.set(threadId, states);
      }
      return;
    }
    if (method === 'account/updated' && isAccountUpdatedNotification(params)) {
      const account = {
        ...params,
        reason: parseAccountUpdateReason(params.reason),
      };
      for (const listener of Array.from(this.accountUpdatedListeners)) {
        listener(account);
      }
      return;
    }
    if (method === 'account/rateLimits/updated') {
      const rateLimits = readRecord(params, 'rateLimits');
      if (!rateLimits) return;
      const individualLimit = readRecord(rateLimits, 'individualLimit');
      const normalized = {
        ...params,
        rateLimits: {
          ...rateLimits,
          individualLimit: individualLimit
            ? {
                ...individualLimit,
                unit: parseSpendControlUnit(individualLimit.unit),
              }
            : rateLimits.individualLimit,
        },
      };
      if (!isAccountRateLimitsUpdatedNotification(normalized)) return;
      for (const listener of Array.from(this.rateLimitsUpdatedListeners)) {
        listener(normalized);
      }
    }
  };
  handleRequestUserInput = async (): Promise<void> => {};
  handleDynamicToolCall = async (): Promise<void> => {};
  handleApprovalRequest = async (): Promise<void> => {};
  handleMcpElicitation = async (): Promise<void> => {};

  retainOperation(): () => void {
    this.activeOperations += 1;
    let released = false;
    return (): void => {
      if (released) {
        return;
      }
      released = true;
      this.activeOperations = Math.max(0, this.activeOperations - 1);
    };
  }

  hasRetainedOwnership(): boolean {
    return (
      this.activeOperations > 0 ||
      this.accountUpdatedListeners.size > 0 ||
      this.rateLimitsUpdatedListeners.size > 0
    );
  }

  getMcpStartupState(
    threadId: string,
    serverName: string,
  ):
    | {
        status: 'starting' | 'ready' | 'failed' | 'cancelled';
        error?: string;
      }
    | undefined {
    return this.mcpStartupStates.get(threadId)?.get(serverName);
  }

  clearMcpStartupStates(threadId: string): void {
    this.mcpStartupStates.delete(threadId);
  }

  onAccountUpdated(
    listener: (notification: AccountUpdatedNotification) => void,
  ): () => void {
    this.accountUpdatedListeners.add(listener);
    return (): void => {
      this.accountUpdatedListeners.delete(listener);
    };
  }

  onRateLimitsUpdated(
    listener: (notification: AccountRateLimitsUpdatedNotification) => void,
  ): () => void {
    this.rateLimitsUpdatedListeners.add(listener);
    return (): void => {
      this.rateLimitsUpdatedListeners.delete(listener);
    };
  }
}

class DefaultCodexRuntimeService implements CodexRuntimeService {
  private readonly pool: CodexAppServerPool;
  private readonly authenticationSessions =
    new Set<CodexAuthenticationSession>();
  private readonly releasedIdleThreads = new Map<
    string,
    { profileId: string; releasedAt: number }
  >();
  private readonly handles = new Set<CodexThreadHandle>();
  private readonly profileAnchors = new Map<
    string,
    {
      owner: AdminOwner;
      connection: CodexAppServerConnection;
    }
  >();
  private shutdownPromise: Promise<void> | null = null;
  private mcpSecretBroker: CodexMcpSecretBroker | null;
  private readonly revokedStdioMcpOwners = new Set<string>();
  private readonly bundledModelCatalogLoads = new Map<
    AbortController,
    Promise<unknown>
  >();

  constructor(
    private readonly capabilityStore = new CodexCapabilityStore(
      getCanopyDataDir(),
    ),
    pool: CodexAppServerPool = new CodexAppServerPool(),
    mcpSecretBroker: CodexMcpSecretBroker | undefined,
    private readonly bundledModelCatalogLoader = loadBundledCodexModelCatalog,
    private readonly accountModelCatalogLoader = loadAccountCodexModelCatalog,
    private readonly mcpLauncher: CodexMcpLauncherCommand,
  ) {
    this.pool = pool;
    this.mcpSecretBroker = mcpSecretBroker ?? null;
  }

  registerStdioMcpRoute(
    request: CodexStdioMcpLaunchRequest,
    options?: CodexStdioMcpRegistrationOptions,
  ): Promise<CodexStdioMcpLaunchRoute> {
    if (this.revokedStdioMcpOwners.has(request.ownerId)) {
      return Promise.reject(
        new Error(
          `MCP launch route registration for owner ${request.ownerId} was revoked`,
        ),
      );
    }
    return this.getMcpSecretBroker().registerRoute(request, options);
  }

  revokeStdioMcpRoutes(ownerId: string): Promise<void> {
    this.revokedStdioMcpOwners.add(ownerId);
    return this.mcpSecretBroker?.revokeOwner(ownerId) ?? Promise.resolve();
  }

  revokeStdioMcpRoute(routeId: string): Promise<void> {
    return this.mcpSecretBroker?.revokeRoute(routeId) ?? Promise.resolve();
  }

  getBundledModelCatalog(): Promise<unknown> {
    return this.trackModelCatalogLoad((signal) =>
      this.bundledModelCatalogLoader(signal),
    );
  }

  getAccountModelCatalog(): Promise<unknown> {
    return this.trackModelCatalogLoad((signal) =>
      this.accountModelCatalogLoader(signal),
    );
  }

  private trackModelCatalogLoad(
    start: (signal: AbortSignal) => Promise<unknown>,
  ): Promise<unknown> {
    if (this.shutdownPromise) {
      return Promise.reject(new Error('Codex runtime is shutting down'));
    }
    const controller = new AbortController();
    const load = start(controller.signal);
    this.bundledModelCatalogLoads.set(controller, load);
    void load.then(
      () => this.bundledModelCatalogLoads.delete(controller),
      () => this.bundledModelCatalogLoads.delete(controller),
    );
    return load;
  }

  attachInteractiveClient(
    request: CodexInteractiveClientRequest,
  ): CodexInteractiveTransport {
    const profile = resolveCodexSpawnProfile(
      profileForThreadProvider(request.profile, {
        config: request.threadConfig,
      }),
    );
    const connection = this.pool.acquire({
      profileKey: profile.id,
      extraEnv: profile.environment,
      configArgs: profile.configArgs,
      includeCanopySecrets: profile.includeCanopySecrets,
      environmentPolicy: profile.environmentPolicy,
      ...(profile.commandLifetime && {
        commandLifetime: profile.commandLifetime,
      }),
      owner: request.owner,
      processCallbacks: request.processCallbacks ?? {},
    });
    let released = false;
    const owner = request.owner;
    return {
      isOnlyOwner: (): boolean => connection.isOnlyOwner(owner),
      isInitialized: (): boolean => connection.isInitialized(),
      ingestionLag: (): CodexIngestionLagSnapshot | undefined =>
        connection.ingestionLag(owner),
      harnessUserAgent: (): string | undefined => connection.harnessUserAgent(),
      ensureInitialized: (options): Promise<void> =>
        connection.ensureInitialized(options),
      request: (method, params, options) =>
        method === 'thread/start' ||
        method === 'thread/resume' ||
        method === 'thread/fork'
          ? this.requestIsolatedThread(connection, method, params, {
              owner,
              ...options,
            })
          : connection.request(method, params, { owner, ...options }),
      send: (payload): void => connection.send(payload),
      completePendingServerRequest: (requestId): boolean =>
        connection.completePendingServerRequest(owner, requestId),
      flushPendingServerRequests: (shouldSendReplies): void =>
        connection.flushPendingServerRequestsForOwner(owner, shouldSendReplies),
      rejectPendingRequests: (error): void =>
        connection.rejectPendingRequestsForOwner(owner, error),
      rejectAllPendingRequests: (error): void =>
        connection.rejectAllPendingRequests(error),
      registerRootThread: (threadId): void =>
        connection.registerRootThread(threadId, owner),
      registerSubagentThread: (threadId): void =>
        connection.registerSubagentThread(threadId, owner),
      unregisterThread: (threadId): void =>
        connection.unregisterThread(threadId, owner),
      unsubscribeThreadBestEffort: (threadId, options): void =>
        connection.unsubscribeThreadBestEffort(threadId, options),
      rememberIdleThread: (threadId): void => {
        if (owner.hasActiveTurn()) return;
        this.releasedIdleThreads.delete(threadId);
        this.releasedIdleThreads.set(threadId, {
          profileId: profile.id,
          releasedAt: Date.now(),
        });
        if (this.releasedIdleThreads.size > 1_000) {
          const oldest = this.releasedIdleThreads.keys().next().value;
          if (oldest !== undefined) this.releasedIdleThreads.delete(oldest);
        }
      },
      requiresThreadMaterialization: (threadId): boolean => {
        const idle = this.releasedIdleThreads.get(threadId);
        if (!idle) return false;
        if (Date.now() - idle.releasedAt >= 30 * 60_000) {
          this.releasedIdleThreads.delete(threadId);
          return false;
        }
        return idle.profileId !== profile.id;
      },
      recordLoadedThreadProviderRoute: (threadId, identity): void => {
        if (!released)
          connection.recordLoadedThreadProviderRoute(threadId, identity);
      },
      loadedThreadProviderRoute: (threadId): string | undefined =>
        connection.loadedThreadProviderRoute(threadId),
      markThreadReady: (threadId): void => {
        this.releasedIdleThreads.delete(threadId);
      },
      onAccountUpdated: (listener): (() => void) =>
        connection.onAccountUpdated(owner, listener),
      onRateLimitsUpdated: (listener): (() => void) =>
        connection.onRateLimitsUpdated(owner, listener),
      suspendIdleProcessIfIdle: (): boolean =>
        connection.suspendIdleProcessIfIdle(),
      disposeOwnerActiveTurn: (target): void =>
        connection.disposeOwnerActiveTurn(owner, target),
      interruptTurn: (target): Promise<void> =>
        connection.interruptTurn(owner, target),
      triggerSharedRestart: (error, recoveryTarget, force): void =>
        connection.triggerSharedRestart(owner, error, recoveryTarget, force),
      recycleUnresponsiveProcess: (): boolean =>
        connection.recycleUnresponsiveProcess(owner),
      release: (): void => {
        if (released) return;
        released = true;
        this.pool.release(connection, request.owner);
      },
    };
  }

  async startThread(
    unconfinedRequest: CodexStartThreadRequest,
  ): Promise<CodexThreadHandle> {
    const request = {
      ...unconfinedRequest,
      params: confineCodexThreadSandbox(unconfinedRequest.params),
    };
    const profile = resolveCodexSpawnProfile(
      profileForThreadProvider(request.profile, request.params),
    );
    const { owner: provisionalOwner, connection } =
      this.getProfileAnchor(profile);
    const releaseOperation = provisionalOwner.retainOperation();
    try {
      const published = await this.capabilityStore.publishSelectedRoots(
        request.params.selectedCapabilityRoots ?? [],
      );
      const pin =
        published.rootContentIds.length > 0
          ? await this.capabilityStore.acquireOperationPin(
              published.rootContentIds,
            )
          : null;
      const stopRefreshingPin = this.startPinRefresh(pin?.pinId);
      let createdThreadId: string | undefined;
      let leasePersisted = false;
      let writes: OpenCodexConfinedWrites | null = null;
      try {
        await this.requireAgreed(request);
        const { config, effective } = await this.excludeAmbientMcpServers(
          connection,
          provisionalOwner,
          request.params.cwd,
          flattenCodexThreadConfig(request.params.config, {
            resetMcpServers: true,
          }),
        );
        const opened = await this.openThread(
          connection,
          {
            ...request.params,
            ...modelProviderParamFromThreadConfig(request.params),
            config,
            selectedCapabilityRoots:
              request.params.selectedCapabilityRoots != null
                ? published.roots
                : undefined,
          },
          effective,
          { owner: provisionalOwner },
          request,
        );
        const { response } = opened;
        writes = opened.writes;
        const responseThreadId = response.thread.id;
        createdThreadId = responseThreadId;
        connection.registerRootThread(responseThreadId, provisionalOwner);
        try {
          await waitForCodexMcpServers({
            threadId: responseThreadId,
            serverNames: enabledCodexMcpServerNames(request.params.config),
            request: (params) =>
              connection.request('mcpServerStatus/list', params, {
                owner: provisionalOwner,
              }),
            getStartupState: (serverName) =>
              provisionalOwner.getMcpStartupState(responseThreadId, serverName),
          });
        } finally {
          provisionalOwner.clearMcpStartupStates(responseThreadId);
        }
        await this.persistThreadLease({
          pinId: pin?.pinId,
          threadId: responseThreadId,
          snapshotId: request.capabilitySnapshotId,
          fingerprint: 2,
          rootContentIds: published.rootContentIds,
          kind: request.capabilityLeaseKind ?? 'persisted-chat',
          reasoningRouteFamily: request.reasoningRouteFamily,
          expiresAt: request.capabilityLeaseExpiresAt,
        });
        leasePersisted = true;
        return this.attachThread(
          responseThreadId,
          request.capabilitySnapshotId,
          connection,
          profile,
          request.params.ephemeral === true,
          writes,
        );
      } catch (error) {
        await writes?.end();
        if (createdThreadId) {
          connection.unregisterThread(createdThreadId, provisionalOwner);
          await connection
            .request(
              request.params.ephemeral === true
                ? 'thread/unsubscribe'
                : 'thread/delete',
              { threadId: createdThreadId },
              { owner: provisionalOwner, timeoutMs: 10_000 },
            )
            .catch(() => {});
          if (leasePersisted) {
            await this.capabilityStore
              .releaseLease(createdThreadId)
              .catch(() => {});
          }
        }
        if (pin) {
          await this.capabilityStore
            .releaseOperationPin(pin.pinId)
            .catch(() => {});
        }
        throw error;
      } finally {
        stopRefreshingPin();
      }
    } finally {
      releaseOperation();
    }
  }

  async resumeThread(
    unconfinedRequest: CodexResumeThreadRequest,
  ): Promise<CodexThreadHandle> {
    const request = {
      ...unconfinedRequest,
      params: confineCodexThreadSandbox(unconfinedRequest.params),
    };
    const profile = resolveCodexSpawnProfile(
      profileForThreadProvider(request.profile, request.params),
    );
    if (request.refuseWhileStopping) {
      const { threadId } = request.params;
      const { connection } = this.getProfileAnchor(profile);
      if (connection.isThreadCancelling(threadId))
        await untilAborted(
          connection.whenThreadStopped(threadId),
          request.stopSignal,
        );
      this.getProfileAnchor(profile).connection.assertThreadNotStopping(
        threadId,
      );
    }
    const existingLease = await readResumeLease(
      this.capabilityStore,
      request.params.threadId,
      {
        snapshotId: request.capabilitySnapshotId,
        legacySnapshotId: request.legacyCapabilitySnapshotId,
      },
    );
    if (
      existingLease &&
      existingLease.snapshotId !== request.capabilitySnapshotId
    ) {
      throw new Error(
        `Cannot resume a Codex thread with a different capability snapshot${
          request.capabilitySnapshotMismatchHint
            ? `. ${request.capabilitySnapshotMismatchHint}`
            : ''
        }`,
      );
    }
    const { owner: provisionalOwner, connection } =
      this.getProfileAnchor(profile);
    const armed = request.refuseWhileStopping
      ? connection.guardResumeWhileStopping(
          request.params.threadId,
          request.stopSignal,
        )
      : undefined;
    const releaseOperation = provisionalOwner.retainOperation();
    let resumedThreadId: string | undefined;
    let previousOwner: CodexAppServerConnectionOwner | undefined;
    let writes: OpenCodexConfinedWrites | null = null;
    try {
      await this.requireAgreed(request);
      const readServers = (): ReturnType<
        DefaultCodexRuntimeService['excludeAmbientMcpServers']
      > =>
        this.excludeAmbientMcpServers(
          connection,
          provisionalOwner,
          request.params.cwd,
          flattenCodexThreadConfig(request.params.config),
        );
      const { effective } = await readServers();
      const keeper = connection.rootThreadOwnerOf(request.params.threadId);
      const noted = await this.noteWrites(
        connection,
        provisionalOwner,
        request,
        effective,
      );
      writes = noted.writes;
      const { config } = await readServers();
      const response = await connection.request(
        'thread/resume',
        {
          ...request.params,
          ...modelProviderParamFromThreadConfig(request.params),
          config,
        },
        {
          owner: provisionalOwner,
          resumeGuard: armed?.guard,
          ...noted.sameProcess,
        },
      );
      const responseThreadId = response.thread.id;
      resumedThreadId = responseThreadId;
      if (
        keeper !== provisionalOwner &&
        responseThreadId === request.params.threadId
      )
        previousOwner = keeper;
      if (
        (request.refuseLooserAnswer &&
          isLooserThanAsked(request.params, response)) ||
        (request.refuseOtherProfile &&
          keepsOtherProfile(request.params, response))
      )
        throw new CodexResumeLooserError();
      await this.requireAgreed(request);
      connection.registerRootThread(responseThreadId, provisionalOwner);
      try {
        await waitForCodexMcpServers({
          threadId: responseThreadId,
          serverNames: enabledCodexMcpServerNames(request.params.config),
          request: (params) =>
            connection.request('mcpServerStatus/list', params, {
              owner: provisionalOwner,
            }),
          getStartupState: (serverName) =>
            provisionalOwner.getMcpStartupState(responseThreadId, serverName),
        });
      } finally {
        provisionalOwner.clearMcpStartupStates(responseThreadId);
      }
      if (!existingLease) {
        await this.writeThreadLease({
          threadId: responseThreadId,
          snapshotId: request.capabilitySnapshotId,
          rootContentIds: [],
          kind: request.capabilityLeaseKind ?? 'persisted-chat',
        });
      }
      return this.attachThread(
        responseThreadId,
        request.capabilitySnapshotId,
        connection,
        profile,
        false,
        writes,
      );
    } catch (error) {
      await writes?.end();
      if (
        resumedThreadId &&
        !(error instanceof CodexResumeLooserError) &&
        previousOwner &&
        connection.hasClient(previousOwner) &&
        connection.rootThreadOwnerOf(resumedThreadId) === provisionalOwner
      ) {
        connection.registerRootThread(resumedThreadId, previousOwner);
      } else if (
        resumedThreadId &&
        error instanceof CodexSettingsNotAgreedError
      ) {
        await this.letGo(connection, provisionalOwner, resumedThreadId);
      } else if (resumedThreadId) {
        try {
          await connection
            .request(
              'thread/unsubscribe',
              { threadId: resumedThreadId },
              { owner: provisionalOwner, timeoutMs: 5_000 },
            )
            .catch(() => {});
        } finally {
          connection.unregisterThread(resumedThreadId, provisionalOwner);
        }
      }
      throw error;
    } finally {
      armed?.release();
      releaseOperation();
    }
  }

  async forkThread(
    unconfinedRequest: CodexForkThreadRequest,
  ): Promise<CodexThreadHandle> {
    const request = {
      ...unconfinedRequest,
      params: confineCodexThreadSandbox(unconfinedRequest.params),
    };
    const profile = resolveCodexSpawnProfile(
      profileForThreadProvider(request.profile, request.params),
    );
    const sourceLease = await this.capabilityStore.readLease(
      request.params.threadId,
    );
    const effectiveSnapshotId =
      request.capabilitySnapshotId === 'legacy-canonical' && sourceLease
        ? sourceLease.snapshotId
        : request.capabilitySnapshotId;
    if (sourceLease && sourceLease.snapshotId !== effectiveSnapshotId) {
      throw new Error(
        'Cannot fork a Codex thread with a different capability snapshot',
      );
    }
    const rootContentIds = sourceLease?.rootContentIds ?? [];
    const pin =
      rootContentIds.length > 0
        ? await this.capabilityStore.acquireOperationPin(rootContentIds)
        : null;
    const stopRefreshingPin = this.startPinRefresh(pin?.pinId);
    const { owner: provisionalOwner, connection } =
      this.getProfileAnchor(profile);
    const releaseOperation = provisionalOwner.retainOperation();
    let createdThreadId: string | undefined;
    let leasePersisted = false;
    let writes: OpenCodexConfinedWrites | null = null;
    try {
      await this.requireAgreed(request);
      const readServers = (): ReturnType<
        DefaultCodexRuntimeService['excludeAmbientMcpServers']
      > =>
        this.excludeAmbientMcpServers(
          connection,
          provisionalOwner,
          request.params.cwd,
          flattenCodexThreadConfig(
            omitCodexMcpServersFromThreadConfig(request.params.config),
          ),
        );
      const { effective } = await readServers();
      const noted = await this.noteWrites(
        connection,
        provisionalOwner,
        request,
        effective,
      );
      writes = noted.writes;
      const { config } = await readServers();
      const response = await connection.request(
        'thread/fork',
        {
          ...request.params,
          ...modelProviderParamFromThreadConfig(request.params),
          config,
        },
        {
          owner: provisionalOwner,
          ...noted.sameProcess,
        },
      );
      if (response.thread.id === request.params.threadId) {
        throw new Error('Codex answered a thread fork with its source thread');
      }
      createdThreadId = response.thread.id;
      await this.requireAgreed(request);
      await this.persistThreadLease({
        pinId: pin?.pinId,
        threadId: createdThreadId,
        snapshotId: effectiveSnapshotId,
        fingerprint: forkedLeaseFingerprint(sourceLease),
        rootContentIds,
        kind:
          request.capabilityLeaseKind ?? sourceLease?.kind ?? 'persisted-chat',
        reasoningRouteFamily:
          request.reasoningRouteFamily ?? sourceLease?.reasoningRouteFamily,
        expiresAt: request.capabilityLeaseExpiresAt,
      });
      leasePersisted = true;
      return this.attachThread(
        createdThreadId,
        effectiveSnapshotId,
        connection,
        profile,
        false,
        writes,
      );
    } catch (error) {
      await writes?.end();
      if (createdThreadId && error instanceof CodexSettingsNotAgreedError)
        await this.letGoOfFork(
          connection,
          provisionalOwner,
          createdThreadId,
          error,
          request,
        );
      else if (createdThreadId) {
        connection.unregisterThread(createdThreadId, provisionalOwner);
        await connection
          .request(
            'thread/delete',
            { threadId: createdThreadId },
            { owner: provisionalOwner, timeoutMs: 10_000 },
          )
          .catch(() => {});
        if (leasePersisted) {
          await this.capabilityStore
            .releaseLease(createdThreadId)
            .catch(() => {});
        }
      }
      if (pin) {
        await this.capabilityStore
          .releaseOperationPin(pin.pinId)
          .catch(() => {});
      }
      throw error;
    } finally {
      stopRefreshingPin();
      releaseOperation();
    }
  }

  async materializeThread(
    request: CodexMaterializeThreadRequest,
  ): Promise<CodexThreadHandle> {
    const handle = await this.startThread(request);
    if (request.items.length === 0) return handle;
    try {
      await handle.injectItems(request.items);
      return handle;
    } catch (error) {
      await handle.delete().catch(() => {});
      throw error;
    }
  }

  async runEphemeralTurn<T>(
    request: CodexEphemeralTurnRequest<T>,
  ): Promise<CodexTurnOutcome<T>> {
    const handle = await this.startThread({
      ...request,
      params: { ...request.params, ephemeral: true },
      capabilityLeaseKind: 'ephemeral',
      capabilityLeaseExpiresAt: new Date(
        Date.now() + 60 * 60_000,
      ).toISOString(),
    });
    try {
      const outcome = await handle.runTurn(request.turn);
      const { structured: ignoredStructured, ...unstructuredOutcome } = outcome;
      void ignoredStructured;
      if (
        unstructuredOutcome.status !== 'completed' ||
        !request.turn.outputSchema
      ) {
        return unstructuredOutcome;
      }
      try {
        return {
          ...unstructuredOutcome,
          structured: request.parseStructured
            ? request.parseStructured(unstructuredOutcome.finalText)
            : parseStructuredFinalText<T>(unstructuredOutcome.finalText),
        };
      } catch (error) {
        return {
          ...unstructuredOutcome,
          status: 'failed',
          error: error instanceof Error ? error.message : String(error),
        };
      }
    } finally {
      await handle.delete().catch(() => {});
    }
  }

  beginAuthentication(): CodexAuthenticationSession {
    if (this.shutdownPromise) throw new Error('Codex runtime is stopping.');
    const session = new CodexAuthenticationSession(
      this.pool.beginAuthentication(),
      () => {
        this.authenticationSessions.delete(session);
      },
    );
    this.authenticationSessions.add(session);
    return session;
  }

  admin(): CodexRuntimeAdmin {
    return {
      request: async <TMethod extends AppServerRequestMethod>(
        method: TMethod,
        params: AppServerRequestParams<TMethod>,
        requestedProfile?: CodexSpawnProfileRequest,
        { beforeSend, onLateResponse }: CodexAdminRequestOptions = {},
      ): Promise<AppServerRequestResponse<TMethod>> => {
        const profile = resolveCodexSpawnProfile(requestedProfile);
        const { owner, connection } = this.getProfileAnchor(profile);
        return connection.request(method, params, {
          owner,
          timeoutMs: 30_000,
          beforeSend,
          ...(onLateResponse ? { softTimeout: { onLateResponse } } : {}),
        });
      },
      onAccountUpdated: (listener, requestedProfile): (() => void) => {
        const profile = resolveCodexSpawnProfile(requestedProfile);
        const { owner } = this.getProfileAnchor(profile);
        return owner.onAccountUpdated(listener);
      },
      onRateLimitsUpdated: (listener, requestedProfile): (() => void) => {
        const profile = resolveCodexSpawnProfile(requestedProfile);
        const { owner } = this.getProfileAnchor(profile);
        return owner.onRateLimitsUpdated(listener);
      },
      updateIdleTimeoutMinutes: (minutes): void => {
        this.pool.updateIdleTimeoutMinutes(minutes);
      },
      suspendIdleWorkersForMemoryPressure: (): number =>
        this.pool.suspendIdleConnectionsForMemoryPressure(),
      suspendWorkersForExternalAuthChange: (): Promise<number> =>
        this.pool.suspendConnectionsForExternalAuthChange(),
      getResourceSnapshots: (): CodexAppServerPoolResourceSnapshot[] =>
        this.pool.getResourceSnapshots(),
    };
  }

  async getCanonicalState(): Promise<{ codexHome: string }> {
    const existing = getObservedCanonicalCodexHome();
    if (existing) {
      return { codexHome: existing };
    }
    const profile = resolveCodexSpawnProfile();
    const { connection } = this.getProfileAnchor(profile);
    await connection.ensureInitialized();
    const codexHome = getObservedCanonicalCodexHome();
    if (!codexHome) {
      throw new Error('Codex app-server did not report its canonical state');
    }
    return { codexHome };
  }

  shutdown(): Promise<void> {
    if (!this.shutdownPromise) {
      this.shutdownPromise = (async (): Promise<void> => {
        const errors: unknown[] = [];
        const catalogLoads: Promise<unknown>[] = [];
        this.bundledModelCatalogLoads.forEach((load, controller) => {
          controller.abort();
          catalogLoads.push(load);
        });
        await Promise.allSettled(catalogLoads);
        const authCleanup = await Promise.allSettled(
          Array.from(this.authenticationSessions, (session) => session.close()),
        );
        for (const result of authCleanup)
          if (result.status === 'rejected') errors.push(result.reason);
        try {
          await (this.mcpSecretBroker?.shutdown() ?? Promise.resolve());
        } catch (error) {
          errors.push(error);
        }
        try {
          await this.pool.shutdown();
        } catch (error) {
          errors.push(error);
        } finally {
          this.handles.clear();
          this.profileAnchors.clear();
          this.releasedIdleThreads.clear();
        }
        if (errors.length === 1) {
          throw errors[0];
        }
        if (errors.length > 1) {
          throw combineShutdownErrors(errors);
        }
      })();
    }
    return this.shutdownPromise;
  }

  private getMcpSecretBroker(): CodexMcpSecretBroker {
    this.mcpSecretBroker ??= new CodexMcpSecretBroker(
      getCodexMcpBrokerRuntimeDir(),
      this.mcpLauncher.command,
      [...this.mcpLauncher.args],
    );
    return this.mcpSecretBroker;
  }

  private getProfileAnchor(profile: CodexResolvedSpawnProfile): {
    owner: AdminOwner;
    connection: CodexAppServerConnection;
  } {
    profile.commandLifetime?.throwIfAborted();
    const existing = this.profileAnchors.get(profile.id);
    if (existing) {
      return existing;
    }
    if (this.profileAnchors.size >= 4) {
      for (const [profileId, candidate] of Array.from(
        this.profileAnchors.entries(),
      )) {
        if (
          !candidate.owner.hasRetainedOwnership() &&
          candidate.connection.canEvictOwner(candidate.owner)
        ) {
          this.pool.release(candidate.connection, candidate.owner);
          this.profileAnchors.delete(profileId);
          break;
        }
      }
    }
    const owner = new AdminOwner();
    const connection = this.pool.acquire({
      profileKey: profile.id,
      extraEnv: profile.environment,
      configArgs: profile.configArgs,
      includeCanopySecrets: profile.includeCanopySecrets,
      environmentPolicy: profile.environmentPolicy,
      ...(profile.commandLifetime && {
        commandLifetime: profile.commandLifetime,
      }),
      owner,
      processCallbacks: {},
    });
    const anchor = { owner, connection };
    this.profileAnchors.set(profile.id, anchor);
    profile.commandLifetime?.addEventListener(
      'abort',
      () => {
        if (this.profileAnchors.get(profile.id) !== anchor) return;
        this.profileAnchors.delete(profile.id);
        this.pool.release(connection, owner);
      },
      { once: true },
    );
    return anchor;
  }

  private async excludeAmbientMcpServers(
    connection: CodexAppServerConnection,
    owner: CodexAppServerConnectionOwner,
    cwd: string | null | undefined,
    config: { [key: string]: JsonValue } | undefined,
    signal?: AbortSignal,
  ): Promise<{
    readonly config: { [key: string]: JsonValue } | undefined;
    readonly effective: unknown;
  }> {
    const response: unknown = await connection.request(
      'config/read',
      cwd ? { cwd } : {},
      { owner, ...(signal ? { signal } : {}) },
    );
    return {
      config: excludeAmbientCodexMcpServers(
        config,
        ambientCodexMcpServerNames(response),
      ),
      effective: readRecord(response, 'config'),
    };
  }

  private async noteWrites(
    connection: CodexAppServerConnection,
    owner: CodexAppServerConnectionOwner,
    {
      params,
      noteConfinedWrites,
    }: Pick<
      CodexResumeThreadRequest | CodexForkThreadRequest,
      'params' | 'noteConfinedWrites'
    >,
    effective: unknown,
    permissions = codexThreadOpening(params, effective).permissions,
  ): Promise<{
    readonly writes: OpenCodexConfinedWrites | null;
    readonly sameProcess: { beforeSend?: (processNumber: number) => void };
  }> {
    const note =
      noteConfinedWrites ?? getCodexRuntimeHostHooks().noteConfinedWrites;
    const folders = note ? confinedWriteFolders(params, permissions) : [];
    if (folders.length === 0) return { writes: null, sameProcess: {} };
    const noted = connection.liveProcessNumber();
    return {
      writes: await openCodexConfinedWrites(note, folders, connection, owner),
      sameProcess: {
        beforeSend: (processNumber) => {
          if (processNumber !== noted)
            throw new Error('Codex was started again. Try again.');
        },
      },
    };
  }

  private requireAgreed({
    params: { cwd },
    checkSettings = getCodexRuntimeHostHooks().checkSettings,
  }: {
    readonly params: { readonly cwd?: string | null };
    readonly checkSettings?: CheckCodexSettings | undefined;
  }): Promise<void> {
    return requireAgreedCodexSettings(checkSettings, cwd);
  }

  private async openThread(
    connection: CodexAppServerConnection,
    asked: AppServerRequestParams<'thread/start'>,
    effective: unknown,
    options: CodexThreadRequestOptions,
    ports: Pick<
      CodexStartThreadRequest,
      'noteConfinedWrites' | 'checkSettings'
    > = {},
  ): Promise<{
    readonly response: AppServerRequestResponse<'thread/start'>;
    readonly writes: OpenCodexConfinedWrites | null;
  }> {
    const { params, permissions } = codexThreadOpening(asked, effective);
    const response = await connection.request('thread/start', params, options);
    const threadId = response.thread.id;
    const { owner, signal } = options;
    let writes: OpenCodexConfinedWrites | null = null;
    try {
      await this.requireAgreed({ ...ports, params });
      if (!permissions) return { response, writes };
      const noted = await this.noteWrites(
        connection,
        owner,
        {
          params: { ...asked, threadId },
          ...(ports.noteConfinedWrites && {
            noteConfinedWrites: ports.noteConfinedWrites,
          }),
        },
        effective,
        permissions,
      );
      writes = noted.writes;
      await connection.request(
        'thread/settings/update',
        { threadId, ...permissions },
        { owner, ...(signal ? { signal } : {}), ...noted.sameProcess },
      );
      signal?.throwIfAborted();
    } catch (error) {
      await writes?.end();
      if (error instanceof CodexSettingsNotAgreedError) {
        await this.letGo(connection, owner, threadId);
        throw error;
      }
      connection.unregisterThread(threadId, owner);
      await connection
        .request(
          params.ephemeral === true ? 'thread/unsubscribe' : 'thread/delete',
          { threadId },
          { owner, timeoutMs: 10_000 },
        )
        .catch(() => {});
      throw error instanceof CodexAppServerJsonRpcError ||
        isCodexAppServerRequestTimeoutError(error)
        ? new CodexThreadPermissionsError(error)
        : error;
    }
    return {
      response: withCodexThreadPermissions(response, asked, permissions),
      writes,
    };
  }

  private async requestIsolatedThread<TMethod extends AppServerRequestMethod>(
    connection: CodexAppServerConnection,
    method: TMethod,
    params: AppServerRequestParams<TMethod>,
    options: CodexThreadRequestOptions,
  ): Promise<AppServerRequestResponse<TMethod>> {
    const fields = readThreadConfigFields(params);
    if (!fields)
      throw new Error(`Codex ${method} was asked for with invalid settings.`);
    await requireAgreedCodexSettings(
      getCodexRuntimeHostHooks().checkSettings,
      fields.cwd,
    );
    const { config, effective } = await this.excludeAmbientMcpServers(
      connection,
      options.owner,
      fields.cwd,
      fields.config,
      options.signal,
    );
    const isolated: AppServerRequestParams<TMethod> = { ...params };
    const start: unknown = isolated;
    if (config !== undefined && isRecord(start))
      Reflect.set(start, 'config', config);
    const asked: string = method;
    if (asked !== 'thread/start') {
      const response = await connection.request(method, isolated, options);
      await this.letGoUnlessAgreed(connection, method, response, options, {
        cwd: fields.cwd,
      });
      return response;
    }
    const { response: opened }: { response: unknown } = await this.openThread(
      connection,
      start as AppServerRequestParams<'thread/start'>,
      effective,
      options,
    );
    return opened as AppServerRequestResponse<TMethod>;
  }

  private async letGoUnlessAgreed(
    connection: CodexAppServerConnection,
    method: AppServerRequestMethod,
    response: unknown,
    { owner }: CodexThreadRequestOptions,
    params: { readonly cwd: string | undefined },
  ): Promise<void> {
    try {
      await requireAgreedCodexSettings(
        getCodexRuntimeHostHooks().checkSettings,
        params.cwd,
      );
    } catch (error) {
      const threadId = readString(readRecord(response, 'thread') ?? {}, 'id');
      if (threadId !== undefined)
        if (
          method === 'thread/fork' &&
          error instanceof CodexSettingsNotAgreedError
        )
          await this.letGoOfFork(connection, owner, threadId, error, {
            params,
          });
        else await this.letGo(connection, owner, threadId);
      throw error;
    }
  }

  private async letGo(
    connection: CodexAppServerConnection,
    owner: CodexAppServerConnectionOwner,
    threadId: string,
  ): Promise<void> {
    const holder = connection.rootThreadOwnerOf(threadId);
    if (!holder || holder === owner || !connection.hasClient(holder))
      await connection
        .request(
          'thread/unsubscribe',
          { threadId },
          { owner, timeoutMs: 10_000 },
        )
        .catch(() => {});
    connection.unregisterThread(threadId, owner);
  }

  private async letGoOfFork(
    connection: CodexAppServerConnection,
    owner: CodexAppServerConnectionOwner,
    threadId: string,
    refused: CodexSettingsNotAgreedError,
    request: Parameters<DefaultCodexRuntimeService['requireAgreed']>[0],
  ): Promise<void> {
    await this.letGo(connection, owner, threadId);
    refused.deleteCopy = async (): Promise<void> => {
      try {
        await this.requireAgreed(request);
        await connection.request(
          'thread/delete',
          { threadId },
          { owner, timeoutMs: 10_000 },
        );
      } catch {}
    };
  }

  private attachThread(
    threadId: string,
    capabilitySnapshotId: string,
    connection: CodexAppServerConnection,
    profile: CodexResolvedSpawnProfile,
    ephemeral = false,
    writes: OpenCodexConfinedWrites | null = null,
  ): CodexThreadHandle {
    const handle = new RuntimeThreadHandle(
      threadId,
      capabilitySnapshotId,
      connection,
      this.pool,
      () => this.handles.delete(handle),
      () => this.capabilityStore.releaseLease(threadId),
      ephemeral,
      profile.oneAccount,
      writes,
    );
    const acquired = this.pool.acquire({
      profileKey: profile.id,
      extraEnv: profile.environment,
      configArgs: profile.configArgs,
      includeCanopySecrets: profile.includeCanopySecrets,
      environmentPolicy: profile.environmentPolicy,
      ...(profile.commandLifetime && {
        commandLifetime: profile.commandLifetime,
      }),
      owner: handle,
      processCallbacks: {},
    });
    if (acquired !== connection) {
      this.pool.release(acquired, handle);
      throw new Error('Codex runtime profile changed while attaching a thread');
    }
    connection.registerRootThread(threadId, handle);
    this.handles.add(handle);
    return handle;
  }

  private startPinRefresh(pinId: string | undefined): () => void {
    if (!pinId) {
      return () => {};
    }
    const timer = setInterval(() => {
      void this.capabilityStore.refreshOperationPin(pinId).catch(() => {});
    }, 20_000);
    timer.unref?.();
    return () => clearInterval(timer);
  }

  private async persistThreadLease(options: {
    pinId?: string;
    threadId: string;
    snapshotId: string;
    fingerprint: CodexCapabilityLeaseFile['fingerprint'];
    rootContentIds: string[];
    kind: CodexCapabilityLeaseFile['kind'];
    reasoningRouteFamily?: string;
    expiresAt?: string;
  }): Promise<void> {
    const now = new Date().toISOString();
    const lease: CodexCapabilityLeaseFile = {
      version: 1,
      threadId: options.threadId,
      snapshotId: options.snapshotId,
      ...(options.fingerprint === undefined
        ? {}
        : { fingerprint: options.fingerprint }),
      rootContentIds: options.rootContentIds,
      kind: options.kind,
      ...(options.reasoningRouteFamily
        ? { reasoningRouteFamily: options.reasoningRouteFamily }
        : {}),
      createdAt: now,
      updatedAt: now,
      ...(options.expiresAt ? { expiresAt: options.expiresAt } : {}),
    };
    if (options.pinId) {
      await this.capabilityStore.promotePinToLease(options.pinId, lease);
    } else {
      await this.capabilityStore.writeLease(lease);
    }
  }

  private async writeThreadLease(options: {
    threadId: string;
    snapshotId: string;
    rootContentIds: string[];
    kind: CodexCapabilityLeaseFile['kind'];
    reasoningRouteFamily?: string;
  }): Promise<void> {
    await this.persistThreadLease({ ...options, fingerprint: 2 });
  }
}

export function createCodexRuntimeService(options: {
  mcpLauncher: CodexMcpLauncherCommand;
  capabilityStore?: CodexCapabilityStore;
  mcpSecretBroker?: CodexMcpSecretBroker;
  bundledModelCatalogLoader?: (signal: AbortSignal) => Promise<unknown>;
  accountModelCatalogLoader?: (signal: AbortSignal) => Promise<unknown>;
}): CodexRuntimeService {
  return new DefaultCodexRuntimeService(
    options.capabilityStore,
    undefined,
    options.mcpSecretBroker,
    options.bundledModelCatalogLoader,
    options.accountModelCatalogLoader,
    options.mcpLauncher,
  );
}
