import type { DaemonHelperHost } from './agent-helper-runs';
import type { DaemonTurnCapabilities } from './agent-turn-capabilities';
import type { DaemonChatToolReloads } from './agent-turn-tool-reload';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  isServedTurnSurface,
  runsBotsInWorker,
} from '@canopy/core-runtime/node/agent/worker-turn-surface';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import type { AgentHostProcesses } from '@canopy/core-runtime/node/agent/process-pid-files';
import { isCopilotModel } from '@canopy/execution-engine/lib/copilot-models';
import { isCursorModel } from '@canopy/execution-engine/lib/cursor-models';
import type { ApprovalMode } from '@canopy/protocol/approval-policy';
import type { PreferencesData } from '@canopy/protocol/preferences';
import type {
  CanopyAgentCustodyMode,
  WorkerAgentHarness,
  WorkerAgentTurnRunParams,
  WorkerAgentTurnScope,
} from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { isAntigravityModel } from '@canopy/protocol/models';
import type { DaemonAntigravityTurnInputs } from './agent-antigravity-turns';
import type { DaemonTurnStarterReader } from './agent-claude-bot-tools';
import type { DaemonChatTurnApprovalPort } from './agent-claude-turn-approval-port';
import type { DaemonCopilotTurnInputs } from './agent-copilot-turn-entry';
import type { DaemonCursorTurnOptions } from './agent-cursor-turn-harness';
import type { DaemonCanopyTurnRoutes } from './canopy-tool-server';
import type { DaemonClaudeTurnHarnessOptions } from './agent-claude-turn-harness';
import type { DaemonTurnGatewayRequirement } from './agent-gateway-requirement';
import type { DaemonTurnEnvironmentReader } from './agent-turn-environment';
import type {
  DaemonProviderTurnHarness,
  TurnContinuations,
} from './agent-host-in-process';
import type { DaemonOpenCodeTurnInputs } from './agent-opencode-turn-entry';
import { namesReadableOwner } from './chat-work-context';
import { isOpenCodeModelId } from './opencode-runtime-probe';
import type { DaemonProjectToolCheck } from './project-turn-tools';

declare const __CANOPY_COMPILED_RUNTIME__: boolean | undefined;

export type DaemonProviderHarness = Exclude<
  WorkerAgentHarness,
  'claude' | 'codex'
>;

export interface DaemonProviderTurnInputs {
  readonly gatewayRequired?: DaemonTurnGatewayRequirement;
  readonly cursorFeedback?: DaemonHelperHost['cursorFeedback'];
  readonly directCursorTurn?: (
    scope: WorkerAgentTurnScope,
    messageId: string,
  ) => Promise<boolean>;
  readonly cursorFolders?: DaemonTurnCapabilities['cursor'];
  readonly cursorMcpServers?: DaemonTurnCapabilities['mcpServers'];
  readonly turnEnvironment?: DaemonTurnEnvironmentReader;
  readonly approvals: DaemonChatTurnApprovalPort;
  readonly turnStarter: DaemonTurnStarterReader;
  readonly checkProjectTool?: DaemonProjectToolCheck;
  readonly routes?: DaemonCanopyTurnRoutes;
  readonly storedMode?: (
    scope: WorkerAgentTurnScope,
  ) => Promise<ApprovalMode | undefined>;
  readonly readPreferences?: () => Promise<PreferencesData> | undefined;
  readonly getRepository?: () => ChatStateV2Repository | undefined;
  readonly hasSettingsVariables?: (workspaceId: string) => Promise<boolean>;
  readonly unfilteredEnvironment?: () => Readonly<
    Record<string, string | undefined>
  >;
  readonly cursorBots?: DaemonCursorTurnOptions['bots'];
  readonly secrets?: DaemonCursorTurnOptions['secrets'];
  readonly antigravity?: DaemonAntigravityTurnInputs;
  readonly opencode?: DaemonOpenCodeTurnInputs;
  readonly copilot?: DaemonCopilotTurnInputs;
}

export interface DaemonProviderTurnContext extends DaemonProviderTurnInputs {
  readonly dataRoot: string;
  readonly secureDataRoot?: string;
  readonly os: PlatformOperatingSystem;
  readonly environment: Readonly<Record<string, string>>;
  readonly agentCustody?: CanopyAgentCustodyMode;
  readonly processes?: AgentHostProcesses;
  readonly claude?: DaemonClaudeTurnHarnessOptions;
  readonly turnRefused: (reason: string) => Error;
  readonly continuations?: TurnContinuations;
  readonly toolReloads?: Pick<
    DaemonChatToolReloads,
    'acknowledge' | 'delivered' | 'wrap'
  >;
  readonly resolveCwd: (
    scope: WorkerAgentTurnScope,
    cwdRootId: string,
  ) => Promise<string | null>;
}

export interface DaemonProviderTurnEntry {
  readonly runsAssistantChats?: true;
  readonly requiresPersonalAccount?: true;
  readonly runsBots?: true;
  readonly fixedBotTools?: true;
  readonly takesLeasedRoutes?: true;
  readonly loadsMoreTools?: true;
  ownsModel(model: string): boolean;
  load(context: DaemonProviderTurnContext): Promise<DaemonProviderTurnHarness>;
}

type Registry = Partial<Record<DaemonProviderHarness, DaemonProviderTurnEntry>>;

export const DAEMON_CURSOR_TURNS: DaemonProviderTurnEntry = {
  runsBots: true,
  fixedBotTools: true,
  requiresPersonalAccount: true,
  ownsModel: isCursorModel,
  load: async (context) =>
    (await import('./agent-cursor-turn-harness')).loadDaemonCursorTurnHarness(
      context,
    ),
};

const PROVIDER_TURNS: Registry = {
  cursor: DAEMON_CURSOR_TURNS,
  copilot: {
    requiresPersonalAccount: true,
    runsBots: true,
    loadsMoreTools: true,
    ownsModel: isCopilotModel,
    load: async (context) =>
      (await import('./agent-copilot-turn-entry')).createDaemonCopilotTurns(
        context,
      ),
  },
  antigravity: {
    loadsMoreTools: true,
    ownsModel: isAntigravityModel,
    load: async ({ claude, antigravity, toolReloads }) => {
      if (!claude || !antigravity)
        throw new Error('Google turns are not composed on this daemon.');
      const { createDaemonAntigravityTurnHarness } =
        await import('./agent-antigravity-turns');
      return createDaemonAntigravityTurnHarness(claude, {
        ...antigravity,
        ...(toolReloads && { toolReloads }),
      });
    },
  },
  opencode: {
    requiresPersonalAccount: true,
    runsBots: true,
    takesLeasedRoutes: true,
    loadsMoreTools: true,
    ownsModel: isOpenCodeModelId,
    load: async (context) =>
      (await import('./agent-opencode-turn-entry')).createDaemonOpenCodeTurns(
        context,
      ),
  },
};

let registry: Registry = PROVIDER_TURNS;

export function installDaemonProviderTurnsForTest(entries: Registry): {
  restore(): void;
} {
  if (
    typeof __CANOPY_COMPILED_RUNTIME__ !== 'undefined' &&
    __CANOPY_COMPILED_RUNTIME__
  )
    throw new Error('A compiled daemon takes no test provider.');
  registry = entries;
  return {
    restore: () => {
      if (registry === entries) registry = PROVIDER_TURNS;
    },
  };
}

function entryOf(harness: unknown): DaemonProviderTurnEntry | undefined {
  return typeof harness === 'string' &&
    Object.prototype.hasOwnProperty.call(registry, harness)
    ? registry[harness as DaemonProviderHarness]
    : undefined;
}

export function isDaemonProviderHarness(
  harness: unknown,
): harness is DaemonProviderHarness {
  return entryOf(harness) !== undefined;
}

export function providerRunsAssistantChats(harness: unknown): boolean {
  return entryOf(harness)?.runsAssistantChats === true;
}

export function daemonRunsHarness(harness: unknown): boolean {
  return (
    harness === 'claude' ||
    harness === 'codex' ||
    isDaemonProviderHarness(harness)
  );
}

export function withDaemonProviderModels<T extends string>(
  resolve: (model: string) => T | undefined,
): (model: string) => T | DaemonProviderHarness | undefined {
  return (model) =>
    resolve(model) ??
    Object.keys(registry)
      .filter(isDaemonProviderHarness)
      .find((harness) => entryOf(harness)?.ownsModel(model));
}

export const daemonProviderOfModel = withDaemonProviderModels(
  (): undefined => undefined,
);

export type DaemonProviderTurnRefusal =
  | 'harness'
  | 'model'
  | 'surface'
  | 'owner'
  | 'billing';

export function daemonProviderTurnRefusal(
  params: WorkerAgentTurnRunParams,
): DaemonProviderTurnRefusal | null {
  const { launch, model, providerId } = params;
  if (!launch || launch.claude !== undefined || launch.codex !== null)
    return 'harness';
  const { billing, routing } = launch;
  const entry = entryOf(providerId);
  const leased =
    entry?.takesLeasedRoutes === true &&
    (routing?.route === 'ai_credits' || routing?.route === 'model_gateway');
  if (model === null || (entry?.ownsModel(model) === true) === leased)
    return 'model';
  if (
    !isServedTurnSurface(params.scope, launch.surface) ||
    (launch.surface === 'app_advisor'
      ? entryOf(providerId)?.runsBots !== true || !runsBotsInWorker(providerId)
      : launch.surface !== 'worktree' &&
        !providerRunsAssistantChats(providerId))
  )
    return 'surface';
  if (!namesReadableOwner(launch.executionContext)) return 'owner';
  return (!leased &&
    routing !== undefined &&
    routing.route !== 'native_subscription') ||
    billing.routes.length !== 0 ||
    billing.accountProxy === 'proxy' ||
    billing.requiredAccountProxyConnectionId !== null
    ? 'billing'
    : null;
}

export const DAEMON_PROVIDER_TURN_REFUSED_MESSAGE =
  "This chat's agent can't run this message, so nothing was sent.";

function lazyProviderHarness(
  entry: DaemonProviderTurnEntry,
  context: DaemonProviderTurnContext,
): DaemonProviderTurnHarness {
  const accountRefusal = async (
    params: WorkerAgentTurnRunParams,
  ): Promise<string | null> => {
    if (!entry.requiresPersonalAccount) return null;
    if (
      entry.takesLeasedRoutes &&
      params.launch?.routing?.route === 'model_gateway'
    )
      return null;
    const required = await context.gatewayRequired?.(
      params.scope.workspaceId,
      params.launch?.executionContext ?? null,
    );
    if (required === false) return null;
    return required === true
      ? "This work must use a model gateway. This agent only supports a personal account here, so your message wasn't sent."
      : "The model gateway setting couldn't be read, so your message wasn't sent.";
  };
  let loading: Promise<DaemonProviderTurnHarness> | undefined;
  let closed = false;
  const load = (): Promise<DaemonProviderTurnHarness> => {
    if (closed) return Promise.reject(new Error('The agent host is stopping.'));
    if (loading) return loading;
    const started = entry.load(context);
    loading = started;
    started.catch(() => {
      if (loading === started) loading = undefined;
    });
    return started;
  };
  return {
    ...(entry.runsBots &&
      !entry.fixedBotTools && {
        loadsTools: ({ scope }: WorkerAgentTurnRunParams): boolean =>
          isBotProjectId(scope.workspaceId),
      }),
    refusal: (params) => {
      const refusal = daemonProviderTurnRefusal(params);
      return refusal && `${DAEMON_PROVIDER_TURN_REFUSED_MESSAGE} (${refusal})`;
    },
    prepare: async (params, signal) => {
      const reason = await accountRefusal(params);
      if (reason) return reason;
      const harness = await load();
      return (
        harness.refusal?.(params) ??
        (await harness.prepare?.(params, signal)) ??
        null
      );
    },
    run: async (input) => {
      const reason = await accountRefusal(input.params);
      if (reason) throw context.turnRefused(reason);
      return (await load()).run(input);
    },
    close: async () => {
      closed = true;
      await (await loading?.catch(() => undefined))?.close?.();
    },
  };
}

export function createDaemonProviderHarnesses(
  context: DaemonProviderTurnContext,
): Readonly<Record<string, DaemonProviderTurnHarness>> {
  const harnessOf = (
    entry: DaemonProviderTurnEntry,
  ): DaemonProviderTurnHarness => {
    const harness = lazyProviderHarness(entry, context);
    if (!entry.loadsMoreTools || !context.toolReloads) return harness;
    const wrapped = context.toolReloads.wrap(harness);
    return { ...harness, run: (input) => wrapped.run(input) };
  };
  return Object.fromEntries(
    Object.entries(registry).map(([harness, entry]) => [
      harness,
      harnessOf(entry),
    ]),
  );
}
