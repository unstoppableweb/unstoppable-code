import { randomUUID } from 'node:crypto';
import type { CursorToolApprovalSession } from '@canopy/desktop-shared/node/cursor/tool-approval';
import {
  spawnProviderProcessDirect,
  type ProviderProcess,
  type ProviderProcessRequest,
  type ProviderProcessSpawner,
} from '@canopy/execution-engine/node/provider-process/spawn';
import type { DaemonAgentHarnessOutcome } from '@canopy/execution-engine/node/agent-host/daemon-host/server';
import type {
  ApprovalCheck,
  ApprovalMode,
} from '@canopy/protocol/approval-policy';
import {
  WORKER_AGENT_TURN_PAYLOAD_MAX_BYTES,
  type WorkerAgentTurnRunParams,
  type WorkerAgentTurnScope,
} from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { startsAsTyped } from './chat-turn-starter';
import type { DaemonAcpHarness } from './agent-acp-turn-admission';
import {
  bindClaudeBotTools,
  ordinaryTurnStarter,
  type DaemonBotToolCheck,
  type DaemonTurnStarterReader,
  type HeldBotTurn,
} from './agent-claude-bot-tools';
import type { DaemonChatTurnApprovalPort } from './agent-claude-turn-approval-port';
import type { DaemonSecretHiding } from './agent-secret-turn-guard';
import {
  createDaemonChatTurnApprovalSession,
  DAEMON_CHAT_TURN_APPROVAL_PROMPT_MS,
  type DaemonChatTurnApprovalSession,
} from './agent-claude-turn-approvals';
import { recordClaudeTurnProcess } from './agent-process-records';
import {
  createDaemonClaudeTurnMode,
  type DaemonClaudeTurnMode,
} from './agent-turn-approval-mode';
import { daemonTurnApprovalPolicy } from './agent-turn-approval-policy';
import {
  projectTurnGate,
  type DaemonProjectToolCheck,
  type ProjectTurnGate,
} from './project-turn-tools';

export function acpTurnText(params: WorkerAgentTurnRunParams): string {
  return (
    params.launch?.prompt.blocks
      .flatMap((block) => (block.type === 'text' ? [block.text] : []))
      .join('\n\n') ?? ''
  );
}

export function fitsAcpFrame(payload: unknown): boolean {
  try {
    return (
      Buffer.byteLength(JSON.stringify(payload) ?? 'null') <=
      WORKER_AGENT_TURN_PAYLOAD_MAX_BYTES
    );
  } catch {
    return false;
  }
}

export interface DaemonAcpApprovals {
  readonly session: Pick<DaemonChatTurnApprovalSession, 'check'> &
    Pick<CursorToolApprovalSession, 'botModeToolRefusal'>;
  readonly mode: DaemonClaudeTurnMode;
  readonly limit?: ProjectTurnGate;
  allowsUnasked(check: ApprovalCheck): Promise<boolean>;
  setMode(mode: ApprovalMode): Promise<void>;
  dispose(): void;
}

export interface DaemonAcpBot {
  readonly held: HeldBotTurn;
  readonly check?: DaemonBotToolCheck;
  readonly question?: string;
}

export const ACP_APPROVAL_PROMPT_MS = 60_000;

function botToolRefusal(
  { scope }: WorkerAgentTurnRunParams,
  bot: DaemonAcpBot | undefined,
  cwd: string,
  signal: AbortSignal,
  limit: ProjectTurnGate | undefined,
): CursorToolApprovalSession['botModeToolRefusal'] {
  if (!isBotProjectId(scope.workspaceId))
    return (toolName, toolInput, toolUseId) =>
      limit?.({
        toolName,
        toolInput,
        cwd,
        ...(toolUseId !== undefined && { toolUseId }),
      }) ?? null;
  const refusal = bindClaudeBotTools(
    scope,
    bot?.check,
    signal,
    () => true,
    () => bot?.question,
    undefined,
    'desktop',
    () => bot?.held,
  );
  const chat = {
    projectId: scope.workspaceId,
    worktreeId: scope.worktreeId,
    chatId: scope.chatId,
    chatTurn: true,
    cwd,
  };
  return async (tool, input, toolUseId) =>
    refusal(
      { ...chat, ...(toolUseId !== undefined && { toolUseId }) },
      tool,
      input,
    );
}

export async function openDaemonAcpApprovals(options: {
  readonly provider: DaemonAcpHarness;
  readonly port: DaemonChatTurnApprovalPort;
  readonly storedMode: (
    scope: WorkerAgentTurnScope,
  ) => Promise<ApprovalMode | undefined>;
  readonly dataRoot: string;
  readonly params: WorkerAgentTurnRunParams;
  readonly cwd: string;
  readonly signal: AbortSignal;
  readonly bot?: DaemonAcpBot;
  readonly hide?: DaemonSecretHiding;
  readonly turnStarter?: DaemonTurnStarterReader;
  readonly checkProjectTool?: DaemonProjectToolCheck;
}): Promise<DaemonAcpApprovals> {
  const { params, cwd, signal, hide } = options;
  const { workspaceId, worktreeId, chatId } = params.scope;
  const mode = createDaemonClaudeTurnMode({
    readStored: () => options.storedMode(params.scope),
    admitted: params.launch?.approval.mode,
    restricted: params.launch?.mode.planMode === true,
  });
  await mode.start();
  const messageId = params.launch?.prompt.messageId ?? params.turnId;
  const limit = projectTurnGate(
    options.checkProjectTool,
    ordinaryTurnStarter(
      { approvals: options.port, turnStarter: options.turnStarter },
      params.scope,
      messageId,
    ),
    params.scope,
    messageId,
    () => mode.current(),
  );
  const session = createDaemonChatTurnApprovalSession({
    port: {
      ...options.port,
      promptMs: Math.min(
        options.port.promptMs ?? DAEMON_CHAT_TURN_APPROVAL_PROMPT_MS,
        ACP_APPROVAL_PROMPT_MS,
      ),
    },
    turn: () => ({
      turnRunId: params.turnRunId,
      signal,
      ...(params.launch && { messageId: params.launch.prompt.messageId }),
    }),
    projectId: workspaceId,
    worktreeId,
    chatId,
    workspaceRoot: cwd,
    provider: options.provider,
    policy: daemonTurnApprovalPolicy({
      dataRoot: options.dataRoot,
      workspaceId,
      cwd,
      mode: () => mode.current(),
    }),
    sessionRules: [],
    ...(hide && { hide }),
    selfAnswered: (check) =>
      check.kind === 'mcp' &&
      options.bot?.question === `mcp__${check.server}__${check.tool}`,
  });
  return {
    session: {
      check: (check, display) =>
        session.check(check, {
          ...display,
          signal: display.signal
            ? AbortSignal.any([signal, display.signal])
            : signal,
        }),
      botModeToolRefusal: botToolRefusal(
        params,
        options.bot,
        cwd,
        signal,
        limit,
      ),
    },
    mode,
    ...(limit && { limit }),
    allowsUnasked: (check) => session.allowsUnasked(check),
    setMode: async (next) => {
      await mode.change(next);
      await session.reevaluatePendingApprovals();
    },
    dispose: () => session.dispose(),
  };
}

export async function startedByAnyoneElse(
  read: DaemonTurnStarterReader,
  { scope, turnId }: WorkerAgentTurnRunParams,
): Promise<boolean> {
  const starter = await read(scope, turnId).catch(() => 'unknown' as const);
  return !startsAsTyped(starter);
}

export function acpProcessSpawner(
  folder: string,
  spawn: ProviderProcessSpawner = spawnProviderProcessDirect,
): ProviderProcessSpawner {
  return (request: ProviderProcessRequest): ProviderProcess => {
    const child = spawn(request);
    let exitCode: number | null = null;
    let signalCode: NodeJS.Signals | null = null;
    child.once('exit', (code, killedBy) => {
      exitCode = code;
      signalCode = killedBy;
    });
    recordClaudeTurnProcess(
      {
        pid: child.pid,
        spawnfile: request.command,
        get exitCode() {
          return exitCode;
        },
        get signalCode() {
          return signalCode;
        },
        kill: () => {
          void child.stop({ graceMs: 0 });
          return true;
        },
        once: (event, listener) => child.once(event, () => listener()),
      },
      folder,
    );
    return child;
  };
}

export const acpProcessOwner = (
  provider: DaemonAcpHarness,
): { readonly kind: 'turn'; readonly id: string } => ({
  kind: 'turn',
  id: `daemon-${provider}:${randomUUID()}`,
});

export const acpCancelledResult = {
  type: 'result',
  subtype: 'cancelled',
  is_error: false,
  result: 'Turn cancelled',
} as const;

export function acpOutcome(
  signal: AbortSignal,
  isCancelled: boolean,
  isError: boolean,
): DaemonAgentHarnessOutcome {
  if (signal.aborted || isCancelled) return 'cancelled';
  return isError ? 'failed' : 'completed';
}
