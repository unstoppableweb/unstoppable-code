import { codexTurnOutcomeError } from '../../codex-runtime/transport-errors';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import {
  AGENT_START_UNCONFIRMED,
  BOT_TOOLS_MISSING,
  codexParentDelegation,
  codexSessionShape,
  hostedCodexTurnRefusal,
} from '@canopy/core-runtime/node/agent/daemon-host-protocol';
import {
  WORKER_AGENT_TURN_PAYLOAD_MAX_BYTES,
  type WorkerAgentTurnRunParams,
  type WorkerAgentTurnScope,
} from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { openCodexOnceAgreed } from '../../codex-runtime/settings-check';
import type {
  CodexTurnToolAnswer,
  OpenCodexTurnApprovals,
} from '@canopy/core-runtime/node/agent/approvals/codex-approval-requests';
import { keepsNoProviderSession } from '@canopy/core-runtime/node/agent/worker-turn-surface';
import { DAEMON_PLAN_UNHIDDEN } from '@canopy/core-runtime/node/agent/secrets';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import { isThinkingLevel, type ThinkingLevel } from '@canopy/protocol/thinking';
import {
  buildCodexPlanModeDeveloperInstructions,
  DEFAULT_MODE_DEVELOPER_INSTRUCTIONS,
  extractProposedPlan,
} from '../../../codex-plan-mode';
import {
  codexServiceTierForSpeed,
  mapThinkingToReasoningEffort,
} from '../../../lib/codex-model-config';
import { applyCodexMultiAgentConfig } from '../../../lib/codex-multi-agent';
import {
  CODEX_NATIVE_REASONING_ROUTE_FAMILY,
  resolveGatewayModelEntry,
} from '../../../lib/gateway-model-availability';
import { codexNativeMemoryThreadConfig } from '../../lib/native-memory';
import { isCodexThreadWriterConflictError } from '../../codex-runtime';
import { isCodexThreadMissing } from '../../codex-runtime/missing-thread';
import { CodexResumeLooserError } from '../../codex-runtime/resume-permissions';
import type { CodexRuntimeService } from '../../codex-runtime/runtime-service';
import {
  projectCodexTurnEvent,
  type CodexRuntimeEvent,
} from '../../codex-runtime/thread-handle';
import {
  adoptCodexThread,
  codexThreadOrigin,
  loadCodexThreadHistory,
  type CodexThreadHistory,
  type CodexThreadOrigin,
} from './codex-thread-history';
import { createCodexTurnContextWindows } from './codex-turn-context-window';
import { isOllamaModel } from '../../../model-catalog';
import {
  codexLeasedProvider,
  codexOwnKeyProvider,
  codexLocalProvider,
  codexRouteFamily,
  type CodexGatewayCatalogs,
  type CodexLocalTurn,
  type CodexTurnLease,
  type CodexTurnLeaseHold,
} from './codex-turn-lease';
import {
  DAEMON_TURN_PAYER_LOST_MESSAGE,
  DaemonAgentTurnRefusedError,
  TURN_START_GIVEN_UP,
  type DaemonAgentHarnessOutcome,
  type DaemonAgentTurnHarness,
} from './server';
import { agentStartFailure } from './turn-start-failure';
import {
  PARENT_DELEGATION_CAPABILITY_SNAPSHOT_ID,
  parentDynamicTools,
  parentToolPolicy,
} from './parent-tools';
import {
  joinCodexToolPolicies,
  openCodexHostTools,
  type CodexTurnHostTools,
} from './codex-host-tools';
import {
  codexSuggestionTurn,
  createCodexPromptSuggestionFollows,
  type CodexPromptSuggestionPorts,
} from './codex-prompt-suggestion';
import type {
  DaemonCodexBackgroundClaim,
  DaemonCodexBackgroundWorkHost,
  DaemonCodexOpenedThread,
  ReadDaemonCodexLeftWork,
} from './codex-background-work';
import { codexQuickTurn } from './codex-quick-turn';
import {
  codexTurnProfile,
  readCodexSignIn,
  unknownCodexSignIn,
} from './codex-turn-profile';
import type { CollaborationMode } from '../../codex-runtime/generated/CollaborationMode';
import type { CodexThreadHandle } from '../../codex-runtime/thread-handle';
import type { SelectedCapabilityRoot } from '../../codex-runtime/generated/v2/SelectedCapabilityRoot';
import {
  confirmCodexPersistentEffort,
  type CodexPersistentConfirmation,
} from './codex-persistent-effort';
import {
  createCodexTurnRequests,
  type CodexTurnRequests,
} from './codex-turn-requests';
import {
  createCodexChildSession,
  type CodexChildEndReason,
  type CodexChildSession,
  type CodexChildWatch,
  type EmitCodexChildFrame,
  type KnownCodexChildren,
} from './codex-child-session';
import { TURN_CONTINUES } from './continuing-turn';
import {
  codexTurnMcpServers,
  turnMcpContentIds,
  type TurnMcpServers,
} from './turn-mcp-servers';
import {
  NO_CODEX_TURN_SECRETS,
  type OpenCodexTurnSecrets,
  type CodexCommandSecrets,
} from './codex-turn-secrets';
import { questionAnswers } from './turn-questions';
import {
  codexTurnToolPolicy,
  codexTurnToolSpecs,
  codexTurnToolsTurn,
  DAEMON_CODEX_TURN_TOOLS_MESSAGE,
  snapshotWithTools,
  type CodexTurnTools,
  type OpenCodexTurnTools,
} from './codex-turn-tools';

export const DAEMON_CODEX_TURN_REFUSED_MESSAGE =
  'The daemon agent host serves only Codex worktree turns in the narrow shape.';

export const DAEMON_CODEX_TURN_LOOSER_MESSAGE =
  "Codex didn't apply this chat's approval mode, so your message wasn't sent. Send it again.";

export const DAEMON_CODEX_TURN_SPEED_MESSAGE =
  "Ultra fast can't be used with credits or an AI gateway. Choose Regular or Fast, then send your message again.";

export const DAEMON_CODEX_TURN_CAPABILITIES_MESSAGE =
  "This chat's skills and plugins weren't ready, so your message wasn't sent. Send it again.";

export interface CodexPlanProposal {
  readonly scope: WorkerAgentTurnScope;
  readonly turnRunId: string;
  readonly plan: string;
}

export interface CodexTurnHarnessOptions {
  readonly reloads?: boolean;
  readonly runtime: () => CodexRuntimeService;
  readonly history?: CodexThreadHistory;
  readonly thinkingLevels?: (
    model: string,
  ) => readonly ThinkingLevel[] | undefined;
  readonly environment: Readonly<Record<string, string>>;
  readonly projectEnvironment?: (
    params: WorkerAgentTurnRunParams,
    signal: AbortSignal,
  ) => Promise<Record<string, string>>;
  readonly resolveCwd: (
    scope: WorkerAgentTurnScope,
    cwdRootId: string,
  ) => Promise<string | null>;
  readonly threadCapabilitySnapshot?: (
    threadId: string,
  ) => Promise<string | null>;
  readonly capabilityRoots?: (
    turnRunId: string,
  ) => readonly SelectedCapabilityRoot[] | undefined;
  readonly mcpServers?: (turnRunId: string) => TurnMcpServers | undefined;
  readonly leftOut?: (turnRunId: string) => string | undefined;
  readonly threadCapabilityRoots?: (
    threadId: string,
  ) => Promise<readonly string[]>;
  readonly askForSettings?: (turn: {
    readonly scope: WorkerAgentTurnScope;
    readonly messageId: string;
    readonly folder: string;
    readonly files: readonly string[];
    readonly signal: AbortSignal;
    readonly onWait: () => void;
  }) => Promise<boolean>;
  readonly tellNotSent?: (turn: {
    readonly scope: WorkerAgentTurnScope;
    readonly messageId: string;
  }) => void;
  readonly hostTools?: (
    turn: Pick<WorkerAgentTurnRunParams, 'turnRunId' | 'scope' | 'launch'> & {
      readonly cwd: string;
      readonly waits: boolean;
      readonly requestUserAnswers?: ReturnType<typeof questionAnswers>;
      readonly approveTool?: CodexTurnRequests['approveTool'];
    },
    signal: AbortSignal,
  ) => Promise<CodexTurnHostTools | null>;
  readonly suggestions?: CodexPromptSuggestionPorts;
  readonly tools?: OpenCodexTurnTools;
  readonly approvals?: OpenCodexTurnApprovals;
  readonly childFrames?: EmitCodexChildFrame;
  readonly childWatch?: (
    turn: Pick<WorkerAgentTurnRunParams, 'scope' | 'launch'>,
    ownSignIn: boolean,
  ) => CodexChildWatch;
  readonly childWatchMs?: number;
  readonly onChildrenEnded?: (
    scope: WorkerAgentTurnScope,
    reason: CodexChildEndReason,
  ) => void;
  readonly proposePlan?: (proposal: CodexPlanProposal) => Promise<void>;
  readonly secrets?: OpenCodexTurnSecrets;
  readonly trackLate?: (late: Promise<void>) => void;
  readonly backgroundWork?: DaemonCodexBackgroundWorkHost;
  readonly stoppedByPerson?: (params: WorkerAgentTurnRunParams) => boolean;
  readonly leftWork?: (
    params: WorkerAgentTurnRunParams,
    opened: DaemonCodexOpenedThread,
  ) => ReturnType<ReadDaemonCodexLeftWork>;
  readonly lease?: (turnRunId: string) => CodexTurnLease | undefined;
  readonly holdLease?: (turnRunId: string) => CodexTurnLeaseHold | undefined;
  readonly localTurn?: (turnRunId: string) => CodexLocalTurn | undefined;
  readonly gatewayCatalogs?: Pick<CodexGatewayCatalogs, 'pathFor'>;
  readonly threadRouteFamily?: (threadId: string) => Promise<string | null>;
}

export async function verifiedCwd(path: string | null): Promise<string | null> {
  if (!path || !isAbsolute(path)) return null;
  const stat = await lstat(path).catch(() => undefined);
  if (!stat?.isDirectory()) return null;
  return (await realpath(path).catch(() => undefined)) === path ? path : null;
}

function fits(payload: unknown): boolean {
  try {
    return (
      Buffer.byteLength(JSON.stringify(payload) ?? 'null') <=
      WORKER_AGENT_TURN_PAYLOAD_MAX_BYTES
    );
  } catch {
    return false;
  }
}

function proposedPlanOf(item: unknown): string | undefined {
  return isRecord(item) &&
    item.type === 'agentMessage' &&
    typeof item.text === 'string'
    ? extractProposedPlan(item.text)
    : undefined;
}

const NO_CAPABILITIES_SNAPSHOT_ID = createHash('sha256')
  .update(JSON.stringify({ roots: [], mcpServers: {}, dynamicTools: [] }))
  .digest('hex');

function snapshotWithHostTools(base: string, digest: string | null): string {
  return digest === null
    ? base
    : createHash('sha256')
        .update(JSON.stringify([base, { hostTools: digest }]))
        .digest('hex');
}

function snapshotWith(
  base: string,
  rootIds: readonly string[],
  mcpIds: readonly string[],
): string {
  if (rootIds.length === 0 && mcpIds.length === 0) return base;
  return createHash('sha256')
    .update(
      JSON.stringify([base, rootIds, ...(mcpIds.length > 0 ? [mcpIds] : [])]),
    )
    .digest('hex');
}

const uniqueSorted = (ids: readonly string[]): string[] =>
  [...new Set(ids)].sort();

interface Held {
  readonly threadIds: string[];
  following?: Promise<void>;
  settleLate?: boolean;
  handle: CodexThreadHandle | null;
  prior?: DaemonCodexBackgroundClaim;
  opening?: string;
  unsentOpening?: string;
  pressed?: boolean;
  stopped?: boolean;
  readLeft?: ReadDaemonCodexLeftWork;
  hadStarterTools?: boolean;
  requests?: CodexTurnRequests;
  pendingApprovals?: Awaited<ReturnType<OpenCodexTurnApprovals>>;
  tools?: CodexTurnTools;
  lease?: CodexTurnLeaseHold;
  children?: CodexChildSession | undefined;
  persistent?: CodexPersistentConfirmation;
  commands?: CodexCommandSecrets;
  hideError?: (error: unknown) => Error;
}

function hiddenCommandError(
  error: unknown,
  hideText: (text: string | undefined) => string | undefined,
  hideValue: (value: unknown) => unknown,
  depth = 0,
): Error {
  const fallback = new DaemonAgentTurnRefusedError(
    'The turn using saved secrets stopped. Send your message again.',
  );
  if (depth > 5) return fallback;
  if (typeof error === 'string') {
    const text = hideText(error);
    return text === undefined ? fallback : new Error(text);
  }
  if (!(error instanceof Error)) return fallback;
  const message = hideText(error.message);
  if (message === undefined) return fallback;
  const safe = new Error(message);
  Object.setPrototypeOf(safe, Reflect.getPrototypeOf(error));
  safe.name = hideText(error.name) ?? 'Error';
  const stack = hideText(error.stack);
  if (stack !== undefined) safe.stack = stack;
  for (const key of Object.getOwnPropertyNames(error)) {
    if (key === 'name' || key === 'message' || key === 'stack') continue;
    const name = hideText(key);
    if (name === undefined || name !== key) continue;
    const field: unknown = Object.getOwnPropertyDescriptor(error, key)?.value;
    const redact = (item: unknown): unknown =>
      item instanceof Error
        ? hiddenCommandError(item, hideText, hideValue, depth + 1)
        : hideValue(item);
    const value = Array.isArray(field) ? field.map(redact) : redact(field);
    if (value !== undefined)
      Object.defineProperty(safe, key, {
        value,
        enumerable: Object.prototype.propertyIsEnumerable.call(error, key),
      });
  }
  return safe;
}

interface ThreadPayer {
  readonly route: string;
  readonly workContext: string;
  readonly leaseId: string | null;
  readonly account: string | null | undefined;
  readonly signIn: string | undefined;
}

export const DAEMON_CODEX_SUBAGENT_AT_WORK_MESSAGE =
  'A subagent is still working in this chat, so your message wasn’t sent. Wait for it to finish or stop it, then send your message again.';

const THREAD_PAYERS_MAX = 1_024;

function payerChanged(
  last: ThreadPayer | undefined,
  now: ThreadPayer,
  wasHeld: boolean,
): boolean {
  return (
    last !== undefined &&
    (last.route !== now.route ||
      last.workContext !== now.workContext ||
      last.account !== now.account ||
      (wasHeld && last.leaseId !== now.leaseId))
  );
}

export function createCodexTurnHarness(
  options: CodexTurnHarnessOptions,
): DaemonAgentTurnHarness {
  const claimed = new Set<string>();
  const lastPayers = new Map<string, ThreadPayer>();
  const notePayer = (threadId: string, payer: ThreadPayer): void => {
    lastPayers.delete(threadId);
    lastPayers.set(threadId, payer);
    for (const oldest of lastPayers.keys()) {
      if (lastPayers.size <= THREAD_PAYERS_MAX) break;
      lastPayers.delete(oldest);
    }
  };
  const lastChildren = new Map<string, KnownCodexChildren>();
  const noteChildren = (
    threadId: string,
    children: KnownCodexChildren,
  ): void => {
    lastChildren.delete(threadId);
    if (children.parents.size > 0) lastChildren.set(threadId, children);
    for (const oldest of lastChildren.keys()) {
      if (lastChildren.size <= THREAD_PAYERS_MAX) break;
      lastChildren.delete(oldest);
    }
  };
  const contextWindows = createCodexTurnContextWindows(options.runtime);
  const follows = createCodexPromptSuggestionFollows();
  const claim = (threadId: string, held: Held): boolean => {
    if (claimed.has(threadId)) return false;
    claimed.add(threadId);
    held.threadIds.push(threadId);
    return true;
  };
  const readPress = (held: Held, params: WorkerAgentTurnRunParams): boolean => {
    if (options.stoppedByPerson?.(params)) held.pressed = true;
    return held.pressed === true;
  };
  const letGo = async (
    scope: WorkerAgentTurnScope,
    held: Held,
  ): Promise<void> => {
    const { handle, prior, opening, lease, children, readLeft } = held;
    held.lease = undefined;
    if (options.backgroundWork)
      return options.backgroundWork
        .settle(scope, handle, prior, opening, lease, children, readLeft)
        .catch(() => {
          lease?.release();
          children?.dispose();
        });
    await handle?.unsubscribe().catch(() => undefined);
    lease?.release();
    children?.dispose();
  };
  const mayRunCommand = (
    handle: CodexThreadHandle,
    prior: DaemonCodexBackgroundClaim | undefined,
  ): boolean => {
    if (!options.backgroundWork) return false;
    const work = handle.backgroundWork?.();
    return (
      (prior?.entries.length ?? 0) > 0 ||
      (!!work && (work.reconciling || work.liveTaskCount > 0))
    );
  };
  const turns = {
    async run(
      {
        params,
        session,
        signal,
        emit: send,
        accepted,
        sessionEvents,
        bindSteering,
        delegation,
        waits,
      }: Parameters<DaemonAgentTurnHarness['run']>[0],
      held: Held,
    ): Promise<DaemonAgentHarnessOutcome> {
      const { launch, model } = params;
      if (
        hostedCodexTurnRefusal(params, options.reloads) !== null ||
        !launch ||
        !model ||
        !codexSessionShape(launch.session) ||
        session.providerSessionId !== launch.session.providerSessionId
      )
        return 'failed';
      const source = launch.session.providerSessionId;
      const unsaved = keepsNoProviderSession(params.scope);
      if (unsaved && (source !== null || codexThreadOrigin(launch.session)))
        return 'failed';
      const route = launch.routing?.route ?? 'native_subscription';
      const billed = route !== 'native_subscription';
      const onOwnKey = !billed && launch.routing?.userCredential === true;
      const leased = billed || onOwnKey;
      const local = isOllamaModel(model);
      const subagents = launch.codex;
      const localTurn = local
        ? options.localTurn?.(params.turnRunId)
        : undefined;
      const lease = leased ? options.lease?.(params.turnRunId) : undefined;
      const ownKey = onOwnKey ? codexOwnKeyProvider(lease, model) : null;
      const provider = local
        ? codexLocalProvider(localTurn)
        : billed && lease
          ? codexLeasedProvider(route, lease, model)
          : ownKey;
      if (local && leased)
        throw new DaemonAgentTurnRefusedError(DAEMON_TURN_PAYER_LOST_MESSAGE);
      if (leased || local) {
        if (!provider)
          throw new DaemonAgentTurnRefusedError(DAEMON_TURN_PAYER_LOST_MESSAGE);
        if (
          billed &&
          route !== 'account_proxy' &&
          launch.model.speed === 'ultrafast'
        )
          throw new DaemonAgentTurnRefusedError(
            DAEMON_CODEX_TURN_SPEED_MESSAGE,
          );
        held.lease = options.holdLease?.(params.turnRunId);
        if (!held.lease)
          throw new DaemonAgentTurnRefusedError(DAEMON_TURN_PAYER_LOST_MESSAGE);
        held.lease.onLost?.(() => held.children?.losePayer());
      }
      const threadModel = provider?.model ?? model;
      const gateway = billed && route !== 'account_proxy';
      const chat = {
        projectId: params.scope.workspaceId,
        worktreeId: params.scope.worktreeId,
        chatId: params.scope.chatId,
      };
      await follows.end({ threadId: source, chat });
      const wanted = options.suggestions?.wanted(params.turnRunId) === true;
      if (source !== null && !claim(source, held)) return 'failed';
      let opened: DaemonCodexOpenedThread = {
        account: null,
        asksNothing: false,
      };
      const { leftWork } = options;
      if (leftWork)
        held.readLeft = async (): ReturnType<ReadDaemonCodexLeftWork> => {
          const left = await leftWork(params, opened);
          return held.hadStarterTools || held.stopped
            ? { ...left, settings: null }
            : left;
        };
      held.prior = options.backgroundWork?.claim(params.scope, source);
      const cwd = await verifiedCwd(
        await options
          .resolveCwd(params.scope, launch.cwdRootId)
          .catch(() => null),
      );
      if (!cwd || signal.aborted) return 'failed';
      const secrets =
        options.secrets?.({ scope: params.scope, cwd }) ??
        NO_CODEX_TURN_SECRETS;
      const show = (
        payload: Readonly<Record<string, unknown>>,
        terminal: boolean,
      ): void => {
        const events = secrets.events(payload);
        const shown =
          terminal && events.length === 0 ? [{ type: payload.type }] : events;
        shown.forEach((each, index) => {
          const last = terminal && index === shown.length - 1;
          if (last || fits(each))
            emit({ kind: 'transcript', terminal: last, payload: each });
        });
      };
      const project = await options.projectEnvironment?.(params, signal);
      if (signal.aborted) return 'failed';
      const catalog = gateway
        ? await options.gatewayCatalogs?.pathFor(model, threadModel)
        : undefined;
      const ownSignIn = !leased && !local;
      const environment = { ...options.environment, ...project };
      const account =
        ownSignIn || ownKey?.usesSignIn
          ? await readCodexSignIn(environment)
          : undefined;
      if (signal.aborted) return 'failed';
      const last = source === null ? undefined : lastPayers.get(source);
      const worksOn = (held.prior?.entries.length ?? 0) > 0;
      const signIn =
        account === null
          ? ((worksOn && last?.account === null ? last.signIn : undefined) ??
            unknownCodexSignIn())
          : account;
      const payer: ThreadPayer = {
        route: local ? 'ollama' : onOwnKey ? 'own_key' : route,
        workContext: launch.executionContext ?? 'personal',
        leaseId: lease?.leaseId ?? localTurn?.leaseId ?? null,
        account,
        signIn,
      };
      const profile = codexTurnProfile(environment, catalog, signIn);
      const persistent = launch.model.thinkingLevel === 'persistent';
      if (persistent)
        held.persistent = await confirmCodexPersistentEffort(
          options.runtime(),
          { model, native: ownSignIn, profile, signal },
        );
      const { history } = options;
      const routeFamily = codexRouteFamily(
        local ? 'ollama' : route,
        threadModel,
      );
      const recordedFamily =
        source === null
          ? null
          : await (
              options.threadRouteFamily?.(source) ?? Promise.resolve(null)
            ).catch(() => null);
      const replacing = (threadId: string): CodexThreadOrigin => ({
        kind: 'route_change',
        threadId,
        targetRouteFamily: routeFamily,
        ...(recordedFamily !== null && { sourceRouteFamily: recordedFamily }),
      });
      const roots = options.capabilityRoots
        ? options.capabilityRoots(params.turnRunId)
        : [];
      if (!roots)
        throw new DaemonAgentTurnRefusedError(
          DAEMON_CODEX_TURN_CAPABILITIES_MESSAGE,
        );
      const offered = await options.hostTools?.(
        {
          turnRunId: params.turnRunId,
          scope: params.scope,
          launch,
          cwd,
          waits: waits !== undefined,
          ...(waits && {
            requestUserAnswers: questionAnswers(waits, secrets.hide),
          }),
          approveTool: (call, callSignal): Promise<CodexTurnToolAnswer> =>
            held.requests?.approveTool(call, callSignal) ?? Promise.resolve({}),
        },
        signal,
      );
      if (
        !offered &&
        !signal.aborted &&
        isBotProjectId(params.scope.workspaceId)
      )
        throw new DaemonAgentTurnRefusedError(BOT_TOOLS_MISSING);
      const hostTools = offered ? openCodexHostTools(offered) : null;
      if ((offered && !hostTools) || signal.aborted) return 'failed';
      const hostToolsDigest = hostTools?.digest ?? null;
      const rootIds = uniqueSorted(roots.map(({ id }) => id));
      const planMode = launch.mode.planMode === true;
      const mcp = planMode ? undefined : options.mcpServers?.(params.turnRunId);
      const mcpIds = mcp ? turnMcpContentIds(mcp) : [];
      let toolMode = launch.approval.mode;
      const tools =
        waits && options.tools && !hostTools
          ? await options
              .tools(
                codexTurnToolsTurn(
                  {
                    turnRunId: params.turnRunId,
                    scope: params.scope,
                    cwd,
                    model,
                    approvalMode: () => toolMode,
                    stop: () => {
                      held.requests?.stop();
                    },
                    signal,
                    waits,
                    hide: secrets.hide,
                  },
                  launch,
                ),
              )
              .catch((error: unknown) => {
                if (error instanceof DaemonAgentTurnRefusedError) throw error;
                return undefined;
              })
          : null;
      if (tools === undefined)
        throw new DaemonAgentTurnRefusedError(DAEMON_CODEX_TURN_TOOLS_MESSAGE);
      if (tools) held.tools = tools;
      const protection = tools?.protection;
      const hideValue = (value: unknown): unknown => {
        const hidden = secrets.hide(value);
        return (hidden && protection ? protection.hide(hidden.value) : hidden)
          ?.value;
      };
      const hideText = (text: string | undefined): string | undefined => {
        if (!text) return text;
        const safe = hideValue(text);
        return typeof safe === 'string' ? safe : undefined;
      };
      const emit: typeof send = (frame) => {
        if (!protection || frame.kind !== 'transcript') return send(frame);
        for (const payload of protection.events(frame.payload)) {
          if (!isRecord(payload)) continue;
          const terminal =
            payload.type === 'turn.completed' || payload.type === 'turn.failed';
          if (terminal || fits(payload))
            send({ kind: 'transcript', terminal, payload });
        }
      };
      if (signal.aborted) return 'failed';
      const toolSpecs = codexTurnToolSpecs(tools, { model, gateway });
      const plainSnapshotId = snapshotWithTools(
        snapshotWith(
          snapshotWithHostTools(NO_CAPABILITIES_SNAPSHOT_ID, hostToolsDigest),
          rootIds,
          mcpIds,
        ),
        toolSpecs,
      );
      const delegatingSnapshotId = snapshotWithTools(
        snapshotWith(
          snapshotWithHostTools(
            PARENT_DELEGATION_CAPABILITY_SNAPSHOT_ID,
            hostToolsDigest,
          ),
          rootIds,
          mcpIds,
        ),
        toolSpecs,
      );
      const recordedSnapshot =
        source === null
          ? null
          : await (
              options.threadCapabilitySnapshot?.(source) ??
              Promise.resolve(null)
            ).catch(() => null);
      const recordedRoots =
        source === null
          ? []
          : uniqueSorted(
              await (
                options.threadCapabilityRoots?.(source) ?? Promise.resolve([])
              ).catch(() => []),
            );
      const otherCapabilities =
        JSON.stringify(recordedRoots) !== JSON.stringify(rootIds) ||
        (recordedSnapshot !== plainSnapshotId &&
          recordedSnapshot !== delegatingSnapshotId &&
          (recordedSnapshot !== null ||
            rootIds.length > 0 ||
            mcpIds.length > 0 ||
            hostTools !== null ||
            protection !== undefined));
      const replaced =
        source !== null &&
        (otherCapabilities ||
          (recordedFamily ?? CODEX_NATIVE_REASONING_ROUTE_FAMILY) !==
            routeFamily);
      const resumed = replaced ? null : source;
      const itemsOf = async (
        from: CodexThreadOrigin,
      ): ReturnType<typeof loadCodexThreadHistory> =>
        history
          ? loadCodexThreadHistory(
              from,
              { scope: params.scope, messageId: launch.prompt.messageId },
              history,
            )
          : null;
      let origin =
        replaced && source !== null
          ? replacing(source)
          : codexThreadOrigin(launch.session);
      const items = origin && (await itemsOf(origin));
      if (origin && !items) return 'history_unavailable';
      if (signal.aborted) return 'failed';
      const halt = new AbortController();
      const turnSignal = AbortSignal.any([signal, halt.signal]);
      let haltedBy: string | undefined;
      let over = false;
      const refuseHalted = (): void => {
        if (haltedBy !== undefined)
          throw new DaemonAgentTurnRefusedError(haltedBy);
      };
      const approvals =
        waits && (!planMode || toolSpecs.length > 0) && options.approvals
          ? await options
              .approvals({
                turnRunId: params.turnRunId,
                messageId: launch.prompt.messageId,
                scope: params.scope,
                cwd,
                mode: launch.approval.mode,
                signal: turnSignal,
                stop: (message) => {
                  if (over || turnSignal.aborted) return;
                  haltedBy = message;
                  halt.abort();
                  void held.children?.stop();
                },
              })
              .catch(() => null)
          : null;
      if (approvals) held.pendingApprovals = approvals;
      const fullAccess =
        launch.approval.mode === 'full-access' &&
        !planMode &&
        (await approvals?.maySkipRequests?.()) === true;
      opened = { account: account ?? null, asksNothing: fullAccess };
      signal.throwIfAborted();
      refuseHalted();
      const delegating =
        resumed === null || recordedSnapshot === delegatingSnapshotId;
      const parentTools =
        delegating && delegation && codexParentDelegation(launch)
          ? await delegation.open(signal).catch(() => null)
          : null;
      const delegationTools = parentTools
        ? parentDynamicTools(parentTools.tools)
        : null;
      if (signal.aborted) return 'failed';
      held.hadStarterTools = delegationTools !== null || mcpIds.length > 0;
      const newThreadSnapshotId =
        delegationTools !== null ? delegatingSnapshotId : plainSnapshotId;
      const capabilitySnapshotId =
        resumed !== null && delegating
          ? delegatingSnapshotId
          : newThreadSnapshotId;
      const instructions = [
        launch.instructions.systemPromptAppend,
        delegationTools ? (parentTools?.guidance ?? null) : null,
        tools?.guidance ?? null,
        offered?.instructions,
        options.leftOut?.(params.turnRunId),
      ].filter((text): text is string => !!text);
      const withInstructions = (
        texts: readonly string[],
      ): { developerInstructions?: string } =>
        texts.length > 0 ? { developerInstructions: texts.join('\n\n') } : {};
      const { globalInstructionsBlock } = launch.instructions;
      const { speed, thinkingLevel } = launch.model;
      if (
        thinkingLevel !== null &&
        !persistent &&
        !isThinkingLevel(thinkingLevel)
      )
        return 'failed';
      const contextWindow = gateway
        ? undefined
        : await contextWindows.configFor(
            model,
            launch.model.contextWindow,
            signal,
            route === 'account_proxy'
              ? (lease?.codexProxyWindow ?? null)
              : undefined,
          );
      if (signal.aborted) return 'failed';
      const commands =
        fullAccess &&
        !local &&
        !hostTools &&
        !isBotProjectId(chat.projectId) &&
        launch.surface === 'worktree' &&
        (launch.executionContext === null ||
          launch.executionContext === 'personal')
          ? await secrets
              .commands?.({
                turnRunId: params.turnRunId,
                messageId: launch.prompt.messageId,
                signal: turnSignal,
              })
              .catch(() => {
                throw new DaemonAgentTurnRefusedError(
                  'This chat’s saved secrets couldn’t be read. Send your message again.',
                );
              })
          : null;
      if (commands) {
        held.commands = commands;
        held.hideError = (error): Error =>
          hiddenCommandError(error, hideText, hideValue);
        const withdrawn = (): void => {
          if (over || turnSignal.aborted) return;
          haltedBy =
            'Access to saved secrets changed. Send your message again.';
          halt.abort();
        };
        commands.signal.addEventListener('abort', withdrawn, { once: true });
        if (commands.signal.aborted) withdrawn();
        refuseHalted();
      }
      turnSignal.throwIfAborted();
      const thread: Parameters<CodexRuntimeService['startThread']>[0] = {
        params: {
          cwd,
          model: threadModel,
          serviceTier: codexServiceTierForSpeed(
            local ? 'standard' : (speed ?? 'standard'),
          ),
          approvalPolicy: fullAccess
            ? 'never'
            : {
                granular: {
                  sandbox_approval: true,
                  rules: true,
                  skill_approval: true,
                  request_permissions: true,
                  mcp_elicitations: true,
                },
              },
          approvalsReviewer: 'user',
          sandbox: fullAccess ? 'danger-full-access' : 'read-only',
          ...withInstructions(instructions),
          config: {
            ...provider?.config,
            ...contextWindow,
            ...applyCodexMultiAgentConfig(
              {},
              {
                enabled: subagents?.multiAgentEnabled === true,
                ...(subagents?.multiAgentEnabled === true && {
                  maxConcurrentSubagents:
                    typeof subagents.maxConcurrentSubagents === 'number'
                      ? subagents.maxConcurrentSubagents
                      : null,
                }),
              },
            ),
            'features.goals': false,
            mcp_servers: mcp ? codexTurnMcpServers(mcp) : {},
            ...codexNativeMemoryThreadConfig(false),
          },
        },
        capabilitySnapshotId,
        capabilityLeaseKind: unsaved ? 'ephemeral' : 'persisted-chat',
        profile: commands
          ? {
              ...profile,
              secretVersionFingerprint: randomUUID(),
              commandSecrets: {
                signal: commands.signal,
                read: () => {
                  commands.signal.throwIfAborted();
                  return commands.env;
                },
              },
            }
          : profile,
      };
      const fresh: typeof thread = {
        ...thread,
        capabilitySnapshotId: newThreadSnapshotId,
        reasoningRouteFamily: routeFamily,
        params: {
          ...thread.params,
          ...withInstructions([
            ...(globalInstructionsBlock ? [globalInstructionsBlock] : []),
            ...instructions,
          ]),
          dynamicTools: [
            ...(hostTools?.specs ?? []),
            ...(delegationTools ?? []),
            ...toolSpecs,
          ],
          selectedCapabilityRoots: [...roots],
          experimentalRawEvents: false,
          ...(unsaved && { ephemeral: true }),
        },
      };
      const opening = createHash('sha256')
        .update(
          JSON.stringify([
            thread,
            delegationTools,
            ...(hostToolsDigest === null ? [] : [hostToolsDigest]),
            thinkingLevel !== null,
            payer.route,
            payer.leaseId,
            payer.workContext,
          ]),
        )
        .digest('hex');
      const kept =
        held.prior && resumed !== null
          ? (options.backgroundWork?.reuse(params.scope, held.prior, opening) ??
            null)
          : null;
      if (kept) {
        held.handle = kept;
        held.unsentOpening = opening;
      }
      const newPayer =
        resumed !== null &&
        payerChanged(
          lastPayers.get(resumed),
          payer,
          (held.prior?.entries.length ?? 0) > 0,
        );
      const movesForSecrets =
        commands !== null &&
        resumed !== null &&
        lastPayers.has(resumed) &&
        !newPayer;
      const refuseBesideSubagent = async (
        of: Parameters<DaemonCodexBackgroundWorkHost['subagentAtWork']>[0],
      ): Promise<void> => {
        if (
          movesForSecrets &&
          (await options.backgroundWork?.subagentAtWork(of))
        )
          throw new DaemonAgentTurnRefusedError(
            DAEMON_CODEX_SUBAGENT_AT_WORK_MESSAGE,
          );
      };
      if (held.prior) await refuseBesideSubagent(held.prior);
      if (signal.aborted) return 'failed';
      if (!kept && held.prior) await options.backgroundWork?.leave(held.prior);
      let hasWaited = false;
      const onceAgreed = <T>(open: () => Promise<T>): Promise<T> =>
        openCodexOnceAgreed(open, async ({ message, folder, files }) => {
          const isAgreed = await options.askForSettings?.({
            scope: params.scope,
            messageId: launch.prompt.messageId,
            folder,
            files,
            signal: turnSignal,
            onWait: () => {
              hasWaited = true;
              accepted();
            },
          });
          refuseHalted();
          turnSignal.throwIfAborted();
          if (!isAgreed) throw new DaemonAgentTurnRefusedError(message);
          return true;
        });
      const tellWhy = (message: string): void => {
        if (!hasWaited) return;
        options.tellNotSent?.({
          scope: params.scope,
          messageId: launch.prompt.messageId,
        });
        if (!signal.aborted)
          emit({
            kind: 'transcript',
            terminal: true,
            payload: { type: 'turn.failed', error: { message } },
          });
      };
      const sayWhy = (error: unknown): never => {
        tellWhy(
          error instanceof DaemonAgentTurnRefusedError
            ? error.message
            : agentStartFailure(params, error),
        );
        throw error;
      };
      const historyLost = (): 'history_unavailable' => {
        tellWhy(agentStartFailure(params));
        return 'history_unavailable';
      };
      const openThread = async (): Promise<
        CodexThreadHandle | 'never_codex' | 'writer_held' | null
      > =>
        resumed === null
          ? items
            ? await onceAgreed(() =>
                options.runtime().materializeThread({ ...fresh, items }),
              )
            : await onceAgreed(() => options.runtime().startThread(fresh))
          : (kept ??
            (await onceAgreed(() =>
              options.runtime().resumeThread({
                ...thread,
                params: { ...thread.params, threadId: resumed },
                refuseWhileStopping: true,
                stopSignal: signal,
                refuseLooserAnswer: true,
              }),
            ).catch(async (error: unknown) => {
              if (error instanceof CodexResumeLooserError)
                throw new DaemonAgentTurnRefusedError(
                  DAEMON_CODEX_TURN_LOOSER_MESSAGE,
                );
              if (isCodexThreadMissing(error, resumed))
                return (await history?.guessedThread?.mayReplace(
                  params.scope,
                  resumed,
                ))
                  ? ('never_codex' as const)
                  : null;
              if (
                history &&
                isCodexThreadWriterConflictError(error) &&
                (movesForSecrets || newPayer)
              )
                return 'writer_held' as const;
              throw error;
            })));
      let handle = await openThread().catch(sayWhy);
      if (handle === 'writer_held' || handle === 'never_codex') {
        if (resumed === null || signal.aborted) return 'failed';
        origin = replacing(resumed);
        const carried = await itemsOf(origin);
        if (!carried) return historyLost();
        if (handle === 'writer_held')
          await refuseBesideSubagent(params.scope).catch(sayWhy);
        if (signal.aborted) return 'failed';
        handle = await onceAgreed(() =>
          options.runtime().materializeThread({ ...fresh, items: carried }),
        ).catch(sayWhy);
      }
      if (handle === null) return 'session_missing';
      const open = handle;
      const { threadId } = open;
      notePayer(threadId, payer);
      if (!origin) held.handle = open;
      if (
        (origin || source === null
          ? !claim(threadId, held)
          : threadId !== source) ||
        signal.aborted
      ) {
        if (origin) await open.delete().catch(() => undefined);
        return 'failed';
      }
      if (
        origin &&
        history &&
        !(await adoptCodexThread(origin, params.scope, open, history))
      )
        return historyLost();
      held.handle = open;
      if (resumed !== null && !origin)
        await history?.guessedThread
          ?.settled(params.scope, resumed)
          .catch(() => undefined);
      if (signal.aborted) return 'failed';
      let turnId: string | undefined;
      let taken = false;
      let sent = false;
      const kin = held.prior?.entries.find(
        ({ handle: kept }) => kept.threadId === threadId,
      );
      const known = lastChildren.get(threadId);
      const childSession =
        kin?.children ??
        createCodexChildSession({
          rootThreadId: threadId,
          ...(known && { known }),
          ...(options.approvals && { approvals: options.approvals }),
          ...(options.childFrames && { emitBetweenTurns: options.childFrames }),
          ...(options.childWatchMs !== undefined && {
            watchMs: options.childWatchMs,
          }),
          ...(options.onChildrenEnded && { onEnded: options.onChildrenEnded }),
          onDispose: (last) => noteChildren(threadId, last),
        });
      held.children = childSession;
      childSession.attach(open, kin?.handle);
      const { children } = childSession;
      const stopWithTurn = (): void => {
        childSession.end();
        if (signal.reason !== TURN_CONTINUES) void childSession.stop();
      };
      signal.addEventListener('abort', stopWithTurn, { once: true });
      await childSession.renew(opening);
      const watch =
        subagents?.multiAgentEnabled === true
          ? options.childWatch?.(params, ownSignIn)
          : undefined;
      const requests = createCodexTurnRequests({
        threadId,
        turnId: () => turnId,
        children,
        planMode,
        signal: turnSignal,
        approvals,
        ...(waits && { waits }),
        ...(protection && { protection }),
        hide: secrets.hide,
        emit: (frame) => {
          if (frame.kind === 'transcript' && isRecord(frame.payload))
            show(frame.payload, false);
        },
        interrupt: async () => {
          await Promise.all([open.interrupt(), childSession.stop()]);
        },
      });
      held.requests = requests;
      held.pendingApprovals = undefined;
      await approvals?.confirmTurn?.();
      if (signal.aborted) return 'failed';
      refuseHalted();
      let messagePlan: string | undefined;
      const mayShowPlan = (plan: string | undefined): boolean =>
        !plan ||
        !planMode ||
        !waits ||
        typeof secrets.hide(plan)?.value === 'string';
      let liveMode = launch.approval.mode;
      let modeChanged = false;
      bindSteering?.({
        setApprovalMode: async (mode) => {
          if (signal.aborted) throw new Error('No live turn.');
          if (mode !== launch.approval.mode) {
            modeChanged = true;
            held.unsentOpening = undefined;
          }
          requests.setMode(mode);
          childSession.setMode(mode);
          toolMode = mode;
          if (liveMode === 'full-access' && mode !== 'full-access') {
            if (commands) commands.close();
            if (!taken) halt.abort();
            await open.interrupt();
          }
          liveMode = mode;
        },
        target: () => ({ sessionId: threadId, ...(turnId && { turnId }) }),
        steer: ({ text, attemptId, target }) =>
          open.submitSteeringInput(text, attemptId, target?.turnId ?? turnId),
      });
      const onEvent = ({ method, params: body }: CodexRuntimeEvent): void => {
        childSession.observe({ method, params: body });
        if (body.threadId !== threadId) {
          requests.observe({ method, params: body });
          return;
        }
        const eventTurn: unknown =
          body.turnId ?? Reflect.get(Object(body.turn), 'id');
        if (
          turnId !== undefined &&
          typeof eventTurn === 'string' &&
          eventTurn !== turnId
        ) {
          childSession.observeLate({ method, params: body });
          return;
        }
        requests.observe({ method, params: body });
        if (!taken && method === 'turn/started') {
          taken = true;
          accepted();
          childSession.begin({
            scope: params.scope,
            turnRunId: params.turnRunId,
            messageId: launch.prompt.messageId,
            cwd,
            mode: liveMode,
            planMode,
            local,
            waits,
            ...(watch && { watch }),
            secrets,
            emit: (payload) => {
              if (fits(payload))
                emit({ kind: 'transcript', terminal: false, payload });
            },
          });
          emit({
            kind: 'transcript',
            terminal: false,
            payload: { type: 'thread.started', thread_id: threadId },
          });
          const id: unknown = Reflect.get(Object(body.turn), 'id');
          turnId = typeof id === 'string' && id.length > 0 ? id : undefined;
          const caps = { steer: true, withdraw: false, interrupt: false };
          if (turnId)
            emit({
              kind: 'steering',
              provider: 'codex',
              generation: turnId,
              ...caps,
            });
        }
        if (!taken) return;
        if (method === 'item/completed')
          messagePlan ??= proposedPlanOf(body.item);
        const payload = projectCodexTurnEvent(
          { method, params: body },
          open.usageLimitResetsAt?.(),
        );
        if (!payload) return;
        const terminal =
          payload.type === 'turn.completed' || payload.type === 'turn.failed';
        if (terminal && over) return;
        if (payload.type === 'turn.completed' && !mayShowPlan(messagePlan))
          haltedBy ??= DAEMON_PLAN_UNHIDDEN;
        if (terminal && haltedBy !== undefined) return;
        over ||= terminal;
        show(payload, terminal);
      };
      const quick = codexQuickTurn(
        params,
        launch,
        ownSignIn &&
          !origin &&
          source !== null &&
          !mayRunCommand(open, held.prior),
      );
      const turnThinking = launch.model.quick?.thinkingLevel ?? thinkingLevel;
      const effortModel = quick.model ?? model;
      const effort = isThinkingLevel(turnThinking)
        ? mapThinkingToReasoningEffort(
            turnThinking,
            effortModel,
            false,
            (gateway
              ? resolveGatewayModelEntry(model)?.supportedThinkingLevels
              : undefined) ?? options.thinkingLevels?.(effortModel),
          )
        : persistent
          ? 'persistent'
          : undefined;
      const collaborationMode = ((): CollaborationMode | undefined => {
        const settings = {
          model: quick.model ?? threadModel,
          reasoning_effort: effort ?? null,
        };
        if (planMode)
          return {
            mode: 'plan',
            settings: {
              ...settings,
              developer_instructions: [
                ...instructions,
                ...(tools?.planGuidance ? [tools.planGuidance] : []),
                buildCodexPlanModeDeveloperInstructions(
                  launch.mode.codexProposalMode ?? 'optional',
                ),
                ...(offered?.planModeInstructions
                  ? [offered.planModeInstructions]
                  : []),
              ].join('\n\n'),
            },
          };
        return source === null
          ? undefined
          : {
              mode: 'default',
              settings: {
                ...settings,
                developer_instructions: DEFAULT_MODE_DEVELOPER_INSTRUCTIONS,
              },
            };
      })();
      const delegationPolicy =
        delegationTools && delegation
          ? parentToolPolicy(delegationTools, delegation)
          : null;
      const hostToolPolicy =
        tools && toolSpecs.length > 0
          ? codexTurnToolPolicy({
              tools,
              specs: toolSpecs,
              delegation: delegationPolicy,
              cwd,
              allow: (call, callSignal) => requests.allowTool(call, callSignal),
              isChild: (call) => children.runs(call.threadId, call.turnId),
            })
          : joinCodexToolPolicies(hostTools?.policy ?? null, delegationPolicy);
      const outcome = await open.runTurn({
        input: [
          ...(offered?.inputPrefix ? [offered.inputPrefix] : []),
          ...launch.prompt.blocks.flatMap((block) =>
            block.type === 'text' ? [block.text] : [],
          ),
        ].map((text) => ({ type: 'text' as const, text, text_elements: [] })),
        approvalsReviewer: 'user',
        ...(effort !== undefined && { effort }),
        ...(collaborationMode && { collaborationMode }),
        ...(quick.serviceTierForTurn && {
          serviceTierForTurn: quick.serviceTierForTurn,
        }),
        onEvent,
        signal: turnSignal,
        ...(held.persistent && {
          beforeSend: held.persistent.assertCurrent,
        }),
        onSent: () => {
          sent = true;
          held.unsentOpening = undefined;
        },
        nativeApprovalPolicy: requests.nativeApprovalPolicy,
        mcpElicitationPolicy: requests.mcpElicitationPolicy,
        ...(requests.userInputPolicy && {
          userInputPolicy: requests.userInputPolicy,
        }),
        ...(hostToolPolicy && { hostToolPolicy }),
      });
      signal.removeEventListener('abort', stopWithTurn);
      over = true;
      const pressed = readPress(held, params);
      if (
        taken &&
        !commands &&
        !modeChanged &&
        outcome.status === 'interrupted' &&
        ((signal.aborted && pressed) ||
          requests.stoppedByPerson() ||
          childSession.stoppedByPerson())
      ) {
        held.stopped = true;
        held.opening = opening;
      }
      if (signal.reason === TURN_START_GIVEN_UP) await open.stopped?.();
      if (outcome.transportFailure) {
        const error = codexTurnOutcomeError(
          outcome,
          'Codex lost its connection.',
        );
        sessionEvents?.broken(held.hideError ? held.hideError(error) : error);
      }
      childSession.end();
      requests.end();
      tools?.close();
      if (
        outcome.status === 'completed' &&
        !mayShowPlan(messagePlan ?? outcome.proposedPlanText)
      )
        haltedBy ??= DAEMON_PLAN_UNHIDDEN;
      if (!signal.aborted && taken && haltedBy !== undefined)
        emit({
          kind: 'transcript',
          terminal: true,
          payload: {
            type: 'turn.failed',
            threadId,
            ...(turnId !== undefined && { turnId }),
            error: { message: haltedBy },
          },
        });
      if (!signal.aborted) refuseHalted();
      if (
        (requests.stoppedByPerson() || childSession.stoppedByPerson()) &&
        outcome.status === 'interrupted'
      )
        return 'cancelled';
      if (sent && !taken && !signal.aborted)
        throw new DaemonAgentTurnRefusedError(AGENT_START_UNCONFIRMED);
      const completed = taken && outcome.status === 'completed';
      const plan = hideText(
        messagePlan ?? outcome.proposedPlanText ?? undefined,
      );
      if (completed && waits && plan)
        await options
          .proposePlan?.({
            scope: params.scope,
            turnRunId: params.turnRunId,
            plan,
          })
          .catch(() => undefined);
      if (completed && !commands) held.opening = opening;
      const suggestions = options.suggestions;
      const sample = open.sample?.bind(open);
      const sampled = codexSuggestionTurn({
        wanted,
        taken,
        status: outcome.status,
        startedTurnId: turnId,
        outcomeTurnId: outcome.turnId,
        signal,
      });
      if (!commands && suggestions && sample && sampled !== null) {
        const settleNow = mayRunCommand(open, held.prior);
        held.settleLate = !settleNow;
        held.following = follows.follow({
          threadId,
          chat,
          turnId: sampled,
          turnUserMessageId: launch.prompt.messageId,
          sample: (expectedTurnId, cut) =>
            sample({ expectedTurnId, signal: cut }),
          offer: (suggestion) => {
            const text = hideText(suggestion.text);
            if (text) suggestions.offer({ ...suggestion, text });
          },
          release: () =>
            settleNow ? Promise.resolve() : letGo(params.scope, held),
          signal,
          ...(suggestions.limitMs !== undefined && {
            limitMs: suggestions.limitMs,
          }),
        });
      }
      return completed ? 'completed' : 'failed';
    },
  };
  return {
    refusal: (params) => {
      const refusal =
        hostedCodexTurnRefusal(params, options.reloads) ??
        (!options.history &&
        params.launch &&
        codexThreadOrigin(params.launch.session)
          ? 'session'
          : null);
      return refusal && `${DAEMON_CODEX_TURN_REFUSED_MESSAGE} (${refusal})`;
    },
    async run(input) {
      const held: Held = { threadIds: [], handle: null };
      options.stoppedByPerson?.(input.params);
      try {
        return await turns.run(input, held);
      } catch (error) {
        if (!held.hideError) throw error;
        throw held.hideError(error);
      } finally {
        if (held.commands) {
          held.commands.close();
          held.handle?.release?.();
          held.handle = null;
          held.children?.dispose();
          held.children = undefined;
        }
        held.pendingApprovals?.dispose();
        held.requests?.end();
        held.persistent?.release();
        held.tools?.close();
        if (held.unsentOpening !== undefined && readPress(held, input.params)) {
          held.stopped = true;
          held.opening = held.unsentOpening;
        }
        if (!held.settleLate) await letGo(input.params.scope, held);
        const { threadIds, following } = held;
        const free = (): void => {
          for (const threadId of threadIds) claimed.delete(threadId);
        };
        if (threadIds.length > 0 && following)
          options.trackLate?.(following.then(free));
        else free();
      }
    },
  };
}
