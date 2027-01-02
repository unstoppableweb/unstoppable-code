import { noteDaemonSecretApprovals } from './agent-secret-turn-tools';
import { randomUUID } from 'node:crypto';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  BOT_MODE_CHECK_FAILED_MESSAGE,
  CODEX_COMMAND_APPROVAL_METHOD,
  CODEX_FILE_CHANGE_APPROVAL_METHOD,
  CODEX_MCP_APPROVAL_METHOD,
  CODEX_PERMISSIONS_APPROVAL_METHOD,
  CODEX_READ_GRANT_PREFIX,
  CODEX_TOOL_CALL_METHOD,
  codexBotModeOp,
  codexCommandApprovalAsk,
  codexFileChangeApprovalAsk,
  codexMcpApprovalAsk,
  codexPermissionsApprovalAsk,
  codexToolCallApprovalAsk,
  type CodexApprovalAsk,
  type CodexPermissionsAsk,
  type CodexTurnApprovalAnswer,
  type CodexTurnApprovalRequest,
  type CodexTurnApprovalSession,
  type CodexTurnApprovalTurn,
} from '@canopy/core-runtime/node/agent/approvals/codex-approval-requests';
import { suggestedCommandPattern } from '@canopy/desktop-shared/lib/approval-engine';
import { createApprovalCanonicalizer } from '@canopy/desktop-shared/node/approvals/canonicalize';
import {
  APPROVAL_MODES,
  type ApprovalMode,
} from '@canopy/protocol/approval-policy';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import type { WorkerAgentTurnScope } from '@canopy/protocol/canopy-core';
import type { DaemonTurnStarterReader } from './agent-claude-bot-tools';
import {
  type DaemonTurnStarter,
  mayUseChatTools,
  startsAsTyped,
} from './chat-turn-starter';
import { checksRulesInFullAccess } from './chat-host-workflow-scopes';
import {
  projectTurnGate,
  type DaemonProjectToolCheck,
} from './project-turn-tools';
import type { DaemonSecretHiding } from './agent-secret-turn-guard';
import type { DaemonChatTurnApprovalPort } from './agent-claude-turn-approval-port';
import { allRulesAllow } from './approvals';
import type { DaemonBotTurnReader } from './bots-turn-origins';
import {
  daemonTurnPrompt,
  noteDaemonTurnRanWithoutAsking,
} from './chat-turn-prompt-facts';
import {
  createDaemonChatTurnApprovalSession,
  DAEMON_CHAT_TURN_APPROVAL_UNHIDDEN,
  outsidePlace,
  type DaemonChatTurnApprovalDisplay,
} from './agent-claude-turn-approvals';
import { claudeTurnApprovalMode } from './agent-turn-approval-mode';
import { daemonTurnApprovalPolicy } from './agent-turn-approval-policy';
import {
  DAEMON_BOT_LEFT_AUTOPILOT,
  DAEMON_CODEX_OUTSIDE_EVENT_HELD,
} from './turn-tool-reloads';

function askOf(
  request: CodexTurnApprovalRequest,
): CodexApprovalAsk | CodexPermissionsAsk | null {
  switch (request.method) {
    case CODEX_COMMAND_APPROVAL_METHOD:
      return codexCommandApprovalAsk(request.params, suggestedCommandPattern);
    case CODEX_FILE_CHANGE_APPROVAL_METHOD:
      return codexFileChangeApprovalAsk(request.params, request.item);
    case CODEX_PERMISSIONS_APPROVAL_METHOD:
      return codexPermissionsApprovalAsk(request.params);
    case CODEX_MCP_APPROVAL_METHOD:
      return codexMcpApprovalAsk(request.params);
    case CODEX_TOOL_CALL_METHOD:
      return codexToolCallApprovalAsk(request.params);
    default:
      return null;
  }
}

type Check = CodexApprovalAsk['requirements'][number]['check'];

export const DAEMON_CODEX_COMMAND_OUTSIDE =
  'This command runs in a folder outside the worktree.';

function commandFolder(check: Check, root: string): string | undefined {
  if (check.kind !== 'command' || check.cwd === undefined) return undefined;
  const inside = relative(root, resolve(root, check.cwd));
  if (inside === '') return undefined;
  return inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)
    ? DAEMON_CODEX_COMMAND_OUTSIDE
    : `This command runs in ${inside.split(sep).join('/')}.`;
}

function readPathOf(check: Check): string | undefined {
  return check.kind === 'tool' &&
    check.toolName.startsWith(CODEX_READ_GRANT_PREFIX)
    ? check.toolName.slice(CODEX_READ_GRANT_PREFIX.length)
    : undefined;
}

interface ReadPlace {
  readonly shown: string;
  readonly inside: boolean;
}

function readCard(
  place: ReadPlace | undefined,
  { details, suggestedTarget }: DaemonChatTurnApprovalDisplay,
): Partial<DaemonChatTurnApprovalDisplay> {
  if (place === undefined || details.kind !== 'tool') return {};
  const { shown, inside } = place;
  return {
    details: { ...details, inputSummary: shown },
    suggestedTarget: inside ? suggestedTarget : undefined,
    cardTarget: inside
      ? { kind: 'tool', toolName: `${CODEX_READ_GRANT_PREFIX}${shown}` }
      : undefined,
  };
}

function knownMode(mode: unknown): ApprovalMode {
  return APPROVAL_MODES.find((known) => known === mode) ?? 'ask';
}

export interface DaemonCodexBotMode {
  readonly botGoesOn?: (
    scope: WorkerAgentTurnScope,
    messageId: string,
  ) => Promise<boolean>;
  readonly onBotModeSaved?: (listener: () => void) => () => void;
}

export function openDaemonCodexTurnApprovals(
  options: DaemonCodexBotMode & {
    readonly port: DaemonChatTurnApprovalPort;
    readonly turnStarter: DaemonTurnStarterReader;
    readonly checkProjectTool?: DaemonProjectToolCheck;
    readonly onToolCheckError?: (error: unknown) => void;
    readonly dataRoot: string;
    readonly botTurn?: DaemonBotTurnReader;
    readonly storedMode?: (
      scope: WorkerAgentTurnScope,
    ) => Promise<ApprovalMode | undefined>;
    readonly shownProvider?: 'ollama';
    readonly hide?: DaemonSecretHiding;
  },
  turn: CodexTurnApprovalTurn,
): CodexTurnApprovalSession {
  const { port, turnStarter, dataRoot, shownProvider, hide } = options;
  const { workspaceId, worktreeId, chatId } = turn.scope;
  const bot = isBotProjectId(workspaceId);
  let admitted = knownMode(turn.mode);
  let mode = bot ? 'ask' : admitted;
  let reads = 0;
  const readMode = async (): Promise<void> => {
    if (!bot) return;
    reads += 1;
    const own = reads;
    const stored = await Promise.resolve(
      options.storedMode?.(turn.scope),
    ).catch((): undefined => undefined);
    mode = claudeTurnApprovalMode({
      stored,
      admitted: own === reads ? admitted : mode,
      restricted: false,
    });
  };
  const session = createDaemonChatTurnApprovalSession({
    port,
    turn: () => ({
      turnRunId: turn.turnRunId,
      signal: turn.signal,
      messageId: turn.messageId,
    }),
    projectId: workspaceId,
    worktreeId,
    chatId,
    workspaceRoot: turn.cwd,
    provider: 'codex',
    waitsForAnswer: bot,
    ...(hide && { hide }),
    ...(shownProvider && { shownProvider }),
    policy: daemonTurnApprovalPolicy({
      dataRoot,
      workspaceId,
      cwd: turn.cwd,
      mode: () => mode,
    }),
    sessionRules: [],
  });
  const forget =
    !bot && !shownProvider
      ? noteDaemonSecretApprovals(
          { projectId: workspaceId, worktreeId, chatId },
          { session, mode: () => mode, agentName: 'Codex' },
        )
      : undefined;
  const mayAsk = async (): Promise<boolean> => {
    if (!bot) return (await starterAllows()) || (await appChecksRequests());
    const held = await options
      .botTurn?.(turn.scope, turn.messageId)
      .catch(() => undefined);
    return held !== undefined && held.unknown !== true && (await botGoesOn());
  };
  const botGoesOn = async (): Promise<boolean> =>
    (await options
      .botGoesOn?.(turn.scope, turn.messageId)
      .catch(() => false)) === true;
  const confirmTurn = async (): Promise<void> => {
    if (!bot) {
      if ((await starterOf()) === 'outside_event_held')
        turn.stop?.(DAEMON_CODEX_OUTSIDE_EVENT_HELD);
      return;
    }
    if (!(await botGoesOn())) turn.stop?.(DAEMON_BOT_LEFT_AUTOPILOT);
  };
  const unlisten = bot
    ? options.onBotModeSaved?.(() => void confirmTurn())
    : undefined;
  const starterOf = (): Promise<DaemonTurnStarter> =>
    turnStarter(turn.scope, turn.messageId).catch(
      (): DaemonTurnStarter => 'unknown',
    );
  const starterAllows = async (): Promise<boolean> => {
    const starter = await starterOf();
    return mayUseChatTools(starter) || startsAsTyped(starter);
  };
  const gate = projectTurnGate(
    options.checkProjectTool,
    starterOf,
    turn.scope,
    turn.messageId,
    () => mode,
  );
  const appChecksRequests = async (): Promise<boolean> =>
    gate !== undefined &&
    daemonTurnPrompt(turn.turnRunId)?.requestsCheckedByApp === true &&
    ['bot', 'unknown'].includes(await starterOf());
  const botRefusal = async (
    { method, injectedTool, params }: CodexTurnApprovalRequest,
    { call, requirements }: CodexApprovalAsk,
    signal: AbortSignal,
  ): Promise<string | null> => {
    if (!gate || (await starterAllows())) return null;
    const { tool, input } =
      method === CODEX_TOOL_CALL_METHOD &&
      injectedTool !== undefined &&
      call.kind === 'checks'
        ? { tool: injectedTool, input: params.arguments ?? {} }
        : codexBotModeOp(
            call,
            requirements.map(({ check }) => check),
          );
    return gate({
      toolName: tool,
      toolInput: input,
      toolUseId: `codex:${randomUUID()}`,
      cwd: turn.cwd,
      signal,
    }).catch((error: unknown) => {
      if (!signal.aborted) options.onToolCheckError?.(error);
      return BOT_MODE_CHECK_FAILED_MESSAGE;
    });
  };
  const needsNoPerson = (): boolean =>
    checksRulesInFullAccess(workspaceId) &&
    turn.mode === 'full-access' &&
    mode === 'full-access';
  const paths = createApprovalCanonicalizer(turn.cwd, () =>
    Promise.resolve([]),
  );
  const readPlace = async (check: Check): Promise<ReadPlace | undefined> => {
    const path = readPathOf(check);
    if (path === undefined) return undefined;
    const { check: read, workspaceRoot } = await paths.canonicalizeCheck({
      kind: 'tool',
      toolName: 'Read',
      readPath: path,
    });
    const resolved = read.kind === 'tool' ? read.resolvedReadPath : undefined;
    const outside = { shown: outsidePlace(path, resolved), inside: false };
    if (
      resolved === undefined ||
      workspaceRoot === undefined ||
      path.split(/[\\/]/).includes('..')
    )
      return outside;
    const inside = relative(workspaceRoot, resolved);
    if (inside === '') return { shown: '.', inside: true };
    return inside === '..' ||
      inside.startsWith(`..${sep}`) ||
      isAbsolute(inside)
      ? outside
      : { shown: inside.split(sep).join('/'), inside: true };
  };
  const hidesPlace = async (check: Check): Promise<boolean> => {
    const path = readPathOf(check);
    if (path === undefined || (await readPlace(check))?.inside === true)
      return false;
    const { check: read } = await paths.canonicalizeCheck({
      kind: 'tool',
      toolName: 'Read',
      readPath: path,
    });
    const resolved = read.kind === 'tool' ? read.resolvedReadPath : undefined;
    return (
      resolved === undefined ||
      [path, resolved].some((place) => place !== place.trim()) ||
      /[\p{Cf}\p{Cs}]/u.test(`${path}${resolved}`) ||
      (path.split(/[\\/]/).includes('..') &&
        !(isAbsolute(path) && resolve(path) === resolved))
    );
  };
  return {
    maySkipRequests: async () => {
      if (!port.chatRules || daemonTurnPrompt(turn.turnRunId)?.asksFirst)
        return false;
      const [chat, tiers] = await Promise.all([
        port.chatRules.read({ projectId: workspaceId, worktreeId, chatId }),
        port.readRules(workspaceId),
      ]);
      const allowed = allRulesAllow(chat, tiers);
      if (allowed) noteDaemonTurnRanWithoutAsking(turn.turnRunId);
      return allowed;
    },
    answer: async (request, signal) => {
      if (request.method === CODEX_TOOL_CALL_METHOD && request.secretTool)
        return { allowed: !!forget && (await starterAllows()) };
      const ask = askOf(request);
      if (!ask) return { allowed: false };
      if (!(await mayAsk())) {
        if (!needsNoPerson()) return { allowed: false };
        for (const { check } of ask.requirements)
          if (!(await session.allowsUnasked(check))) return { allowed: false };
        return {
          allowed: needsNoPerson(),
          ...('permissions' in ask && { permissions: ask.permissions }),
        };
      }
      await readMode();
      const said = (message?: string): { readonly message?: string } =>
        request.method === CODEX_TOOL_CALL_METHOD && message !== undefined
          ? { message }
          : {};
      const running = signal
        ? AbortSignal.any([turn.signal, signal])
        : turn.signal;
      const refusedByBot =
        async (): Promise<CodexTurnApprovalAnswer | null> => {
          const refusal = await botRefusal(request, ask, running);
          if (running.aborted) return { allowed: false };
          return refusal === null ? null : { allowed: false, ...said(refusal) };
        };
      const limited = await refusedByBot();
      if (limited) return limited;
      const readPlaces = (): Promise<(ReadPlace | undefined)[]> =>
        Promise.all(ask.requirements.map(({ check }) => readPlace(check)));
      const places = await readPlaces();
      const requestKey = randomUUID();
      const hiddenPlaces = (): Promise<boolean[]> =>
        Promise.all(ask.requirements.map(({ check }) => hidesPlace(check)));
      const hidden = await hiddenPlaces();
      const checks = ask.requirements.map(({ check, display }, index) => {
        const description = commandFolder(check, turn.cwd);
        return {
          check,
          display: {
            ...display,
            ...readCard(places[index], display),
            requestKey,
            ...(request.subagentId !== undefined && {
              subagentId: request.subagentId,
            }),
            ...(description !== undefined && { description }),
            ...(hidden[index] === true && { targetHidden: true as const }),
            ...(signal && { signal }),
          },
        };
      });
      for (const { check, display } of checks) {
        const denial = await session.deniedUnasked(check, display);
        if (denial) return { allowed: false, ...said(denial.message) };
      }
      for (const { check, display } of checks) {
        const outcome = await session.check(check, display);
        const refusalTakesNoReason = request.method !== CODEX_TOOL_CALL_METHOD;
        if (
          outcome.message === DAEMON_CHAT_TURN_APPROVAL_UNHIDDEN &&
          refusalTakesNoReason
        )
          turn.stop?.(outcome.message);
        if (outcome.decision !== 'allow')
          return {
            allowed: false,
            ...(outcome.stopTurn === true && { stopTurn: true as const }),
            ...said(outcome.message),
          };
      }
      if (!isDeepStrictEqual(await readPlaces(), places) || !(await mayAsk()))
        return { allowed: false };
      if (!isDeepStrictEqual(await hiddenPlaces(), hidden))
        return { allowed: false };
      const limitedSince = await refusedByBot();
      if (limitedSince) return limitedSince;
      return {
        allowed: true,
        ...('permissions' in ask && { permissions: ask.permissions }),
      };
    },
    approveTool: async ({ toolName, input, toolUseId }, signal) => {
      if (!bot || !(await mayAsk())) return {};
      await readMode();
      const outcome = await session.check(
        { kind: 'tool', toolName },
        {
          title: `Use ${toolName}?`,
          details: {
            kind: 'tool',
            toolName,
            inputSummary: JSON.stringify(input) ?? '',
          },
          suggestedTarget: { kind: 'tool', toolName },
          toolUseId,
          signal,
        },
      );
      if (outcome.decision !== 'allow')
        return {
          ...(outcome.message !== undefined && { message: outcome.message }),
          ...(outcome.stopTurn === true && { stopTurn: true as const }),
        };
      return (await mayAsk()) ? { mode } : {};
    },
    setMode: (next) => {
      admitted = knownMode(next);
      mode = bot
        ? claudeTurnApprovalMode({ stored: mode, admitted, restricted: false })
        : admitted;
      void readMode().then(() => session.reevaluatePendingApprovals());
    },
    confirmTurn,
    dispose: () => {
      unlisten?.();
      forget?.();
      session.dispose();
    },
  };
}
