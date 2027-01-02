import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isAbsolute, parse, relative, sep } from 'node:path';
import {
  APPROVAL_UNAVAILABLE_MESSAGE,
  APPROVAL_UNAVAILABLE_REASON,
} from '@canopy/core-runtime/node/agent/host-requests';
import {
  evaluateApproval,
  projectRunFileRefusal,
} from '@canopy/desktop-shared/lib/approval-engine';
import { evaluateWithSentCommand } from '@canopy/core-runtime/node/agent/approvals';
import {
  safetyDenialMessage,
  safetyNoticeId,
  SAFETY_NOTICE_COMMAND_NOT_SHOWN,
  stableNoticeCommand,
} from '@canopy/core-runtime/node/agent/approvals/safety-notice';
import {
  createApprovalCanonicalizer,
  type CanonicalApprovalCheck,
} from '@canopy/desktop-shared/node/approvals/canonicalize';
import type {
  ApprovalCheck,
  ApprovalMode,
  ApprovalRule,
} from '@canopy/protocol/approval-policy';
import {
  safetyDenyReasonSchema,
  type ApprovalRequestDetails,
  type ApprovalRuleTarget,
  type SafetyDenyReason,
} from '@canopy/protocol/approvals';
import {
  CORE_APPROVAL_PENDING_TEXT_MAX,
  CoreApprovalPendingPresentationSchema,
  CoreApprovalRuleTargetSchema,
  pendingSecretUseOf,
  visiblePath,
  type CoreApprovalPendingDecision,
  type CoreApprovalPendingPresentation,
} from '@canopy/protocol/canopy-core';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import { isDaemonScopedRun } from './agent-claude-scoped-runs';
import {
  createDaemonUnansweredRuns,
  hidingSettingsValues,
  type DaemonChatTurnApprovalPort,
} from './agent-claude-turn-approval-port';
import type { DaemonSecretHiding } from './agent-secret-turn-guard';
import type { DaemonApprovalRuleTiers } from './approvals';

export const DAEMON_CHAT_TURN_APPROVAL_PROMPT_MS = 10 * 60_000;

const ONE_MODE_TRIES_MAX = 5;

export const DAEMON_CHAT_TURN_APPROVAL_SCHEDULE_UNANSWERED =
  'Nobody answered an approval request in this scheduled run, so the tool was not run, and no other request will be shown in this run. Finish now, and say which tools need approval.';

export const DAEMON_CHAT_TURN_APPROVAL_EXPIRED =
  'Nobody answered the approval request in time, so the tool was not run. Continue without it, or ask the user in plain text.';

export const DAEMON_CHAT_TURN_APPROVAL_DENIED = 'The user denied this tool.';

export const DAEMON_CHAT_TURN_APPROVAL_RULE_DENIED =
  'An approval rule denies this tool.';

export const DAEMON_CHAT_TURN_APPROVAL_CHECK_FAILED =
  'The approval check failed, so the tool was not run.';

export const DAEMON_CHAT_TURN_APPROVAL_NOT_SAVED =
  'The answer asked to be remembered, but the rule could not be saved, so the tool was not run.';

export const DAEMON_CHAT_TURN_APPROVAL_TARGET_HIDDEN =
  'This file is outside the worktree or could not be resolved, so the approval request could not show which file it is. The tool was not run. Continue without it.';

export const DAEMON_CHAT_TURN_APPROVAL_OUTSIDE_UNATTENDED =
  'This file is outside the worktree, and nobody is here to allow it. The tool was not run. Continue without it.';

export const DAEMON_CHAT_TURN_APPROVAL_PROTECTED =
  "This file belongs to the app's own settings, so the tool was not run. Continue without it.";

export const DAEMON_CHAT_TURN_APPROVAL_OUTSIDE =
  'A file or folder outside the worktree';

export const DAEMON_CHAT_TURN_APPROVAL_TARGET_CHANGED =
  'What this tool would touch changed while its approval request was open, so the tool was not run. Try again to ask about it as it is now.';

export const DAEMON_CHAT_TURN_APPROVAL_RULE_REMOVED =
  'An approval rule that allowed part of this tool was removed while its approval request was open, so the tool was not run. Try again to ask about it.';

export const DAEMON_CHAT_TURN_APPROVAL_NO_TARGET =
  'This tool call names no file or command as text, so an approval request could not show what it does. The tool was not run. Call it again and name one.';

export const DAEMON_CHAT_TURN_APPROVAL_MULTI_EDIT =
  "An approval request can't show what MultiEdit would change. The tool was not run. Use Edit instead.";

export const DAEMON_CHAT_TURN_APPROVAL_RULES_UNREAD =
  "Some approval rules couldn't be read, so a rule that blocks this may be missing.";

export const DAEMON_CHAT_TURN_APPROVAL_TOOL_ONLY =
  "This request names only the tool. It can't show what the tool will act on.";

export const DAEMON_CHAT_TURN_APPROVAL_DENY_ONCE =
  'The answer asked to be remembered, but it was not saved, so it applies to this call only.';

export const DAEMON_CHAT_TURN_APPROVAL_UNHIDDEN =
  "Saved secrets couldn't be hidden in the approval request, so nobody was asked and the tool was not run. Try again.";

export interface DaemonChatTurnApprovalOrigin {
  readonly kind: 'chatTurn';
  readonly turnRunId: string;
}

export interface DaemonApprovalTurn {
  readonly turnRunId: string;
  readonly signal: AbortSignal;
  readonly messageId?: string;
}

export function chatTurnApprovalOwner(
  origin: DaemonChatTurnApprovalOrigin,
): string {
  return `chatTurn:${origin.turnRunId}`;
}

export interface DaemonChatTurnApprovalOutcome {
  readonly decision: 'allow' | 'deny';
  readonly message?: string;
  readonly stopTurn?: boolean;
  readonly reason?: typeof APPROVAL_UNAVAILABLE_REASON;
}

const SCHEDULE_UNANSWERED: DaemonChatTurnApprovalOutcome = {
  decision: 'deny',
  message: DAEMON_CHAT_TURN_APPROVAL_SCHEDULE_UNANSWERED,
};

const EXPIRED: DaemonChatTurnApprovalOutcome = {
  decision: 'deny',
  message: DAEMON_CHAT_TURN_APPROVAL_EXPIRED,
  reason: APPROVAL_UNAVAILABLE_REASON,
};

export interface DaemonChatTurnApprovalDisplay {
  readonly signal?: AbortSignal;
  readonly onAwaitingUser?: () => void;
  readonly title: string;
  readonly description?: string;
  readonly details: ApprovalRequestDetails;
  readonly suggestedTarget?: ApprovalRuleTarget;
  readonly cardTarget?: ApprovalRuleTarget;
  readonly toolUseId?: string;
  readonly subagentId?: string;
  readonly requestKey?: string;
  readonly promptKey?: string;
  readonly targetHidden?: true;
}

export interface DaemonChatTurnApprovalPolicy {
  readonly mode: () => ApprovalMode;
  readonly protectedPaths: readonly string[];
  readonly protectedFiles: readonly string[];
  readonly exemptPaths: readonly string[];
  readonly grantsInOwnFolder: boolean;
}

export interface DaemonChatTurnApprovalSessionInput {
  readonly port: DaemonChatTurnApprovalPort;
  readonly turn: () => DaemonApprovalTurn | undefined;
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly workspaceRoot: string;
  readonly provider?:
    | 'claude'
    | 'codex'
    | 'copilot'
    | 'cursor'
    | 'opencode'
    | 'antigravity';
  readonly shownProvider?: 'ollama';
  readonly policy?: DaemonChatTurnApprovalPolicy;
  readonly sessionRules: ApprovalRule[];
  readonly waitsForAnswer?: boolean;
  readonly selfAnswered?: (check: ApprovalCheck) => boolean;
  readonly promptOpen?: (toolUseId: string, open: boolean) => void;
  readonly hide?: DaemonSecretHiding;
  readonly newId?: () => string;
  readonly now?: () => Date;
}

export interface DaemonChatTurnApprovalSession {
  check(
    check: ApprovalCheck,
    display: DaemonChatTurnApprovalDisplay,
  ): Promise<DaemonChatTurnApprovalOutcome>;
  deniedUnasked(
    check: ApprovalCheck,
    display: DaemonChatTurnApprovalDisplay,
  ): Promise<DaemonChatTurnApprovalOutcome | undefined>;
  allowsUnasked(check: ApprovalCheck): Promise<boolean>;
  evaluate(check: ApprovalCheck): Promise<'allow' | 'deny' | 'prompt'>;
  setMode(mode: unknown): void;
  reevaluatePendingApprovals(): Promise<void>;
  invalidatePending(): void;
  fileWriteNarrowingInFlight(): boolean;
  dispose(): void;
}

function clamp(text: string): string {
  if (text.length <= CORE_APPROVAL_PENDING_TEXT_MAX) return text;
  let end = CORE_APPROVAL_PENDING_TEXT_MAX - 1;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return `${text.slice(0, end)}\u2026`;
}

export function portableChatTurnApprovalDetails(
  details: ApprovalRequestDetails,
): CoreApprovalPendingPresentation['details'] {
  switch (details.kind) {
    case 'command':
      return {
        kind: 'command',
        command: details.command,
        ...(details.reason !== undefined && { reason: details.reason }),
      };
    case 'file-write':
      return {
        kind: 'file-write',
        ...(details.displayPath !== undefined && {
          displayPath: details.displayPath,
        }),
        ...(details.change !== undefined && { change: details.change }),
        ...(details.itemId !== undefined && { itemId: details.itemId }),
        ...(details.reason !== undefined && { reason: details.reason }),
      };
    case 'tool':
      return {
        kind: 'tool',
        toolName: details.toolName,
        ...(details.displayPath !== undefined && {
          displayPath: details.displayPath,
        }),
        ...(details.inputSummary !== undefined && {
          inputSummary: details.inputSummary,
        }),
        ...(details.reason !== undefined && { reason: details.reason }),
        ...(details.presentation !== undefined && {
          presentation: details.presentation,
        }),
        ...(details.facts !== undefined && { facts: details.facts }),
      };
    case 'agent-secret-use':
      return pendingSecretUseOf(details);
    default:
      return details;
  }
}

const PAIRED_BROWSER_STARTED_TURN = 'A paired browser started this turn.';

const CardTextSchema = CoreApprovalPendingPresentationSchema.pick({
  title: true,
  description: true,
  details: true,
});

type CardText = Pick<
  CoreApprovalPendingPresentation,
  'title' | 'description' | 'details'
>;

export function clampedCard<
  Card extends { title?: unknown; description?: unknown },
>(card: Card): Card {
  const { title, description } = card;
  return {
    ...card,
    ...(typeof title === 'string' && { title: clamp(title) }),
    ...(typeof description === 'string' && { description: clamp(description) }),
  };
}

export function shownCard(
  hide: DaemonChatTurnApprovalSessionInput['hide'],
  card: CardText,
): CardText | undefined {
  const hidden = hide ? hide(card, { mayBeCut: true })?.value : card;
  if (hidden === card) return clampedCard(card);
  return isRecord(hidden)
    ? CardTextSchema.safeParse(clampedCard(hidden)).data
    : undefined;
}

const READ_TOOL_NAMES: ReadonlySet<string> = new Set([
  'Read',
  'NotebookRead',
  'Glob',
  'Grep',
]);

export function isFileRead(check: ApprovalCheck): boolean {
  return check.kind === 'tool' && READ_TOOL_NAMES.has(check.toolName);
}

function namesOnlyTheTool(
  check: ApprovalCheck,
  details: ApprovalRequestDetails,
): boolean {
  return (
    details.kind === 'tool' &&
    !(check.kind === 'tool' && check.toolName === 'Skill') &&
    !details.displayPath &&
    !details.inputSummary &&
    !details.reason &&
    !details.facts?.length
  );
}

const TARGET_TOOL_NAMES: ReadonlySet<string> = new Set([
  'Write',
  'Edit',
  'MultiEdit',
  'NotebookEdit',
  'Bash',
]);

function lacksTarget(check: ApprovalCheck): boolean {
  return check.kind === 'tool' && TARGET_TOOL_NAMES.has(check.toolName);
}

function mayAllowWithoutAsking(check: ApprovalCheck): boolean {
  return (
    check.kind !== 'file-write' &&
    check.kind !== 'command' &&
    !lacksTarget(check) &&
    !isFileRead(check)
  );
}

function isUnpaddedPath(path: string): boolean {
  return path === path.trim();
}

export function isCertainWritePath(path: string): boolean {
  return (
    isAbsolute(path) &&
    isUnpaddedPath(path) &&
    !path
      .split(/[\\/]/)
      .some((segment) => segment === '..' || segment.startsWith('~'))
  );
}

function leadsToOneFile(check: ApprovalCheck): boolean {
  if (check.kind !== 'file-write' && check.kind !== 'tool') return true;
  const { readings = [] } = check;
  return readings.every(
    ({ resolvedPath }) =>
      resolvedPath !== undefined && resolvedPath === readings[0]?.resolvedPath,
  );
}

function cardShowsTarget(
  { check, workspaceRoot }: CanonicalApprovalCheck,
  details: ApprovalRequestDetails,
  isCertain: (path: string) => boolean = isCertainWritePath,
): boolean {
  if (!leadsToOneFile(check)) return false;
  let target: string | undefined;
  if (check.kind === 'file-write')
    target = isCertain(check.path) ? check.resolvedPath : undefined;
  else if (check.kind === 'tool' && isFileRead(check))
    target = isUnpaddedPath(check.readPath ?? '')
      ? check.resolvedReadPath
      : undefined;
  else return true;
  if (target === undefined || workspaceRoot === undefined) return false;
  const inside = relative(workspaceRoot, target);
  if (inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside))
    return false;
  return (
    (details.kind === 'file-write' || details.kind === 'tool') &&
    details.displayPath !== undefined &&
    details.displayPath !== ''
  );
}

function isCertainCodexPath(path: string): boolean {
  return (
    isUnpaddedPath(path) &&
    !path.split(/[\\/]/).some((segment) => segment === '..')
  );
}

export function outsidePlace(path: string, resolved?: string): string {
  const place =
    resolved !== undefined && isCertainCodexPath(path) ? resolved : path;
  return `${DAEMON_CHAT_TURN_APPROVAL_OUTSIDE}: ${visiblePath(place)}`;
}

function isInside(root: string, path: string): boolean {
  const inside = relative(root, path);
  return !(
    inside === '..' ||
    inside.startsWith(`..${sep}`) ||
    isAbsolute(inside)
  );
}

const readsInside = ({
  check,
  workspaceRoot,
}: CanonicalApprovalCheck): boolean =>
  check.kind === 'tool' &&
  check.resolvedReadPath !== undefined &&
  workspaceRoot !== undefined &&
  isInside(workspaceRoot, check.resolvedReadPath);

interface OutsideFile {
  readonly named: string;
  readonly resolved: string;
}

function outsideFileOf({
  check,
  workspaceRoot,
}: CanonicalApprovalCheck): OutsideFile | undefined {
  if (!leadsToOneFile(check)) return undefined;
  let named: string | undefined;
  let resolved: string | undefined;
  if (check.kind === 'file-write' && check.isGrant !== true)
    ({ path: named, resolvedPath: resolved } = check);
  else if (check.kind === 'tool' && isFileRead(check))
    ({ readPath: named, resolvedReadPath: resolved } = check);
  return named !== undefined &&
    resolved !== undefined &&
    workspaceRoot !== undefined &&
    isCertainWritePath(named) &&
    !isInside(workspaceRoot, resolved)
    ? { named, resolved }
    : undefined;
}

function withOutsidePath(
  details: ApprovalRequestDetails,
  { named, resolved }: OutsideFile,
): ApprovalRequestDetails {
  if (details.kind !== 'file-write' && details.kind !== 'tool') return details;
  const leadsTo =
    resolved === named ? [] : [`This path leads to ${visiblePath(resolved)}.`];
  const reason = [details.reason ?? [], leadsTo].flat().join(' ');
  const { inputSummary, ...rest } = { inputSummary: undefined, ...details };
  return {
    ...rest,
    ...(inputSummary !== undefined &&
      inputSummary !== named && { inputSummary }),
    displayPath: visiblePath(named),
    ...(reason !== '' && { reason }),
  };
}

const pathText = (details: object): unknown[] =>
  ['displayPath', 'reason'].map((key): unknown => Reflect.get(details, key));

function isGrantInOwnFolder({
  check,
  workspaceRoot,
}: CanonicalApprovalCheck): boolean {
  if (
    check.kind !== 'file-write' ||
    check.isGrant !== true ||
    workspaceRoot === undefined ||
    !isCertainCodexPath(check.path) ||
    /[{}]/.test(check.path)
  )
    return false;
  const places = [check, ...(check.readings ?? [])].flatMap(
    ({ resolvedPath, resolvedNamePath }) => [resolvedPath, resolvedNamePath],
  );
  return places.every((path) => {
    if (path === undefined) return false;
    const inside = relative(workspaceRoot, path);
    return !(
      inside === '..' ||
      inside.startsWith(`..${sep}`) ||
      isAbsolute(inside)
    );
  });
}

function withDisplayPath(
  { check, workspaceRoot }: CanonicalApprovalCheck,
  details: ApprovalRequestDetails,
): ApprovalRequestDetails {
  if (
    (details.kind !== 'file-write' && details.kind !== 'tool') ||
    details.displayPath !== undefined ||
    workspaceRoot === undefined
  )
    return details;
  const target =
    check.kind === 'file-write'
      ? check.resolvedPath
      : check.kind === 'tool' && isFileRead(check)
        ? check.resolvedReadPath
        : undefined;
  if (target === undefined || !isInside(workspaceRoot, target)) return details;
  const inside = relative(workspaceRoot, target);
  return { ...details, displayPath: inside === '' ? '.' : inside };
}

function portableTarget(
  target: ApprovalRuleTarget | undefined,
  details: ApprovalRequestDetails,
  worktreeId: string,
): CoreApprovalPendingPresentation['suggestedTarget'] {
  if (target === undefined) return undefined;
  return CoreApprovalRuleTargetSchema.safeParse(
    target.kind === 'file-write'
      ? {
          kind: 'file-write',
          rootId: worktreeId,
          relativePattern:
            details.kind === 'file-write'
              ? details.displayPath?.split(sep).join('/')
              : undefined,
        }
      : target,
  ).data;
}

export type DaemonApprovalVerdict =
  | 'allow'
  | 'deny-rule'
  | 'deny-safety'
  | 'prompt';

interface DaemonApprovalContext {
  readonly tiers: DaemonApprovalRuleTiers;
  readonly sessionRules: readonly ApprovalRule[];
  readonly policy?: {
    readonly mode: ApprovalMode;
    readonly protectedFileWritePaths: readonly string[];
    readonly protectedFileExemptPaths: readonly string[];
  };
}

interface DaemonApprovalEvaluation {
  readonly verdict: DaemonApprovalVerdict;
  readonly mode: ApprovalMode;
  readonly asksWhateverIsAllowed?: boolean;
  readonly safetyReason?: SafetyDenyReason;
}

export const evaluateDaemonApproval = (
  canonical: CanonicalApprovalCheck,
  context: DaemonApprovalContext,
): DaemonApprovalVerdict => evaluateDaemonCheck(canonical, context).verdict;

function asksWhateverIsAllowed(
  check: ApprovalCheck,
  context: Parameters<typeof evaluateApproval>[1],
): boolean {
  if (check.kind !== 'file-write' && check.kind !== 'tool') return false;
  const everything: ApprovalRule = {
    id: 'everything',
    behavior: 'allow',
    target:
      check.kind === 'tool'
        ? { kind: 'tool', toolName: check.toolName }
        : {
            kind: 'file-write',
            path: `${parse(check.resolvedPath ?? check.path).root}**`,
          },
    createdAt: '',
    origin: 'settings',
  };
  const { outcome } = evaluateApproval(check, {
    ...context,
    rules: { session: [everything], project: [], global: [] },
  });
  return outcome !== 'allow';
}

function evaluateDaemonCheck(
  { check, workspaceRoot, pathCaseInsensitive }: CanonicalApprovalCheck,
  context: DaemonApprovalContext,
): DaemonApprovalEvaluation {
  const { tiers, policy } = context;
  const readable = tiers.unreadable.length === 0;
  const complete =
    readable &&
    !(
      policy &&
      check.kind === 'file-write' &&
      check.resolvedPath === undefined
    );
  const usable = (rules: readonly ApprovalRule[]): ApprovalRule[] =>
    rules.filter((rule) => complete || rule.behavior === 'deny');
  const rulesContext = {
    mode: policy && readable ? policy.mode : ('ask' as const),
    rules: {
      session: usable(context.sessionRules),
      project: usable(tiers.project),
      global: usable(tiers.global),
    },
    workspaceRoot,
    pathCaseInsensitive,
    ...(policy && {
      protectedFileWritePaths: policy.protectedFileWritePaths,
      protectedFileExemptPaths: policy.protectedFileExemptPaths,
    }),
  };
  const evaluation = evaluateWithSentCommand(
    evaluateApproval,
    check,
    rulesContext,
  );
  const { mode } = rulesContext;
  switch (evaluation.outcome) {
    case 'allow':
      return {
        mode,
        verdict: policy || mayAllowWithoutAsking(check) ? 'allow' : 'prompt',
      };
    case 'deny':
      return evaluation.safety === true
        ? {
            mode,
            verdict: 'deny-safety',
            safetyReason:
              safetyDenyReasonSchema.safeParse(evaluation.safetyReason).data ??
              'unverifiable-command',
          }
        : { mode, verdict: 'deny-rule' };
    default:
      return {
        mode,
        verdict: 'prompt',
        asksWhateverIsAllowed: asksWhateverIsAllowed(check, rulesContext),
      };
  }
}

type OutsideAnswer = 'person' | 'nobody' | 'never';

const namesOnlyATool = ({ behavior, origin, target }: ApprovalRule): boolean =>
  behavior === 'allow' && origin === 'prompt' && target.kind === 'tool';

interface DecidedCheck {
  readonly check: ApprovalCheck;
  readonly canonical: CanonicalApprovalCheck;
  readonly unreadable: DaemonApprovalRuleTiers['unreadable'];
}

interface AllowedCheck extends DecidedCheck {
  readonly by: 'rule' | 'person';
}

interface DecidedNow extends DaemonApprovalEvaluation {
  readonly canonical: CanonicalApprovalCheck;
  readonly unreadable: DaemonApprovalRuleTiers['unreadable'];
}

const safetyRefusal = ({ safetyReason }: DecidedNow): string =>
  safetyDenialMessage(safetyReason ?? 'unverifiable-command');

export function createDaemonChatTurnApprovalSession(
  input: DaemonChatTurnApprovalSessionInput,
): DaemonChatTurnApprovalSession {
  const { port, policy } = input;
  const isCertainPath =
    policy && input.provider === 'codex'
      ? isCertainCodexPath
      : isCertainWritePath;
  const newId = input.newId ?? randomUUID;
  const promptMs = port.promptMs ?? DAEMON_CHAT_TURN_APPROVAL_PROMPT_MS;
  const canonicalizer = createApprovalCanonicalizer(
    input.workspaceRoot,
    () => Promise.resolve([...(policy?.protectedPaths ?? [])]),
    undefined,
    undefined,
    undefined,
    {
      fileWrite: () => [...(policy?.protectedFiles ?? [])],
      writeOnly: () => [],
    },
  );
  const open = new Set<AbortController>();
  let disposed = false;
  let withdrawals = 0;
  const deadlines = new Map<string, number>();
  const allowed = new Map<string, AllowedCheck[]>();
  let lastRunId: string | undefined;
  let asksDespiteAllowRules = false;
  let scheduled: Promise<boolean> | undefined;
  const unansweredRuns = port.unansweredRuns ?? createDaemonUnansweredRuns();
  const releasable = new Set<{
    readonly check: ApprovalCheck;
    readonly release: () => void;
  }>();
  let promptQueue: Promise<unknown> = Promise.resolve();
  let queuedPrompts = 0;

  const currentTurn = (): DaemonApprovalTurn | undefined => {
    const turn = input.turn();
    if (turn && turn.turnRunId !== lastRunId) {
      lastRunId = turn.turnRunId;
      asksDespiteAllowRules = isDaemonScopedRun(turn.turnRunId);
      input.sessionRules.length = 0;
      deadlines.clear();
      allowed.clear();
      scheduled = undefined;
    }
    return turn?.signal.aborted ? undefined : turn;
  };

  const runsSchedule = ({
    messageId,
  }: DaemonApprovalTurn): Promise<boolean> => {
    if (messageId === undefined || !port.runsSchedule)
      return Promise.resolve(false);
    scheduled ??= port.runsSchedule(
      {
        workspaceId: input.projectId,
        worktreeId: input.worktreeId,
        chatId: input.chatId,
      },
      messageId,
    );
    return scheduled;
  };

  const remainingMs = (toolUseId: string | undefined): number => {
    if (toolUseId === undefined) return promptMs;
    const at = deadlines.get(toolUseId);
    if (at !== undefined) return Math.ceil(at - performance.now());
    deadlines.set(toolUseId, performance.now() + promptMs);
    return promptMs;
  };

  const withdrawAll = (): void => {
    withdrawals += 1;
    for (const controller of open) controller.abort();
    open.clear();
  };

  async function whenItsTurnComes(
    turn: DaemonApprovalTurn,
    {
      signal: own,
      toolUseId,
      requestKey = toolUseId,
      promptKey = toolUseId,
    }: DaemonChatTurnApprovalDisplay,
    askNow: () => Promise<DaemonChatTurnApprovalOutcome>,
  ): Promise<DaemonChatTurnApprovalOutcome> {
    const withdrawn = new AbortController();
    open.add(withdrawn);
    const signal = AbortSignal.any([
      withdrawn.signal,
      turn.signal,
      ...(own ? [own] : []),
    ]);
    const ended = new Promise<DaemonChatTurnApprovalOutcome>((resolve) => {
      const end = (): void =>
        resolve({
          decision: 'deny',
          message: DAEMON_CHAT_TURN_APPROVAL_CHECK_FAILED,
        });
      if (signal.aborted) end();
      else signal.addEventListener('abort', end, { once: true });
    });
    let waits = queuedPrompts > 0 && promptKey !== undefined;
    if (waits && promptKey !== undefined) input.promptOpen?.(promptKey, true);
    const stopWaiting = (): void => {
      if (waits && promptKey !== undefined)
        input.promptOpen?.(promptKey, false);
      waits = false;
    };
    const ahead = promptQueue;
    const joinedAt = performance.now();
    const asked = ahead.then(() => {
      stopWaiting();
      const deadline =
        requestKey === undefined ? undefined : deadlines.get(requestKey);
      if (requestKey !== undefined && deadline !== undefined)
        deadlines.set(requestKey, deadline + performance.now() - joinedAt);
      return signal.aborted ? ended : askNow();
    });
    const outcome = Promise.race([asked, ended]).finally(() => {
      stopWaiting();
      open.delete(withdrawn);
    });
    queuedPrompts += 1;
    promptQueue = ahead
      .then(() => outcome)
      .catch(() => undefined)
      .finally(() => {
        queuedPrompts -= 1;
      });
    return outcome;
  }

  const chat = {
    projectId: input.projectId,
    worktreeId: input.worktreeId,
    chatId: input.chatId,
  };

  const hidingNow = (
    turn: DaemonApprovalTurn,
  ): Promise<DaemonSecretHiding | undefined> =>
    hidingSettingsValues(port, chat, turn.signal, input.hide);

  const chatSessionRules = async (): Promise<readonly ApprovalRule[]> => {
    const stored = (await port.chatRules?.read(chat)) ?? [];
    return [...input.sessionRules, ...stored];
  };

  async function remember(
    { behavior, scope, target }: CoreApprovalPendingDecision,
    suggested: ApprovalRuleTarget | undefined,
    offered: CoreApprovalPendingPresentation['suggestedTarget'],
  ): Promise<'kept' | 'once' | 'failed'> {
    if (
      scope === 'once' ||
      suggested === undefined ||
      offered === undefined ||
      !isDeepStrictEqual(target, offered)
    )
      return 'once';
    const rule: ApprovalRule = {
      id: newId(),
      behavior,
      target: suggested,
      createdAt: (input.now?.() ?? new Date()).toISOString(),
      origin: 'prompt',
    };
    if (scope === 'session') {
      if (!port.chatRules || behavior === 'deny') input.sessionRules.push(rule);
      try {
        await port.chatRules?.save(chat, rule);
        return 'kept';
      } catch {
        return 'failed';
      }
    }
    try {
      await port.saveRule(scope, input.projectId, rule);
      return 'kept';
    } catch {
      return 'failed';
    }
  }

  const allowedFor = (toolUseId: string | undefined): readonly AllowedCheck[] =>
    toolUseId === undefined ? [] : (allowed.get(toolUseId) ?? []);

  const keepAllowed = (
    toolUseId: string | undefined,
    decided: AllowedCheck,
  ): void => {
    if (toolUseId !== undefined)
      allowed.set(toolUseId, [...allowedFor(toolUseId), decided]);
  };

  async function decideNow(
    check: ApprovalCheck,
    rules: Promise<DaemonApprovalRuleTiers> = port.readRules(input.projectId),
  ): Promise<DecidedNow> {
    for (;;) {
      const mode = policy?.mode();
      const [canonical, tiers, protectedFileWritePaths] = await Promise.all([
        canonicalizer.canonicalizeCheck(check),
        rules,
        policy ? canonicalizer.canonicalProtectedFileWritePaths() : [],
      ]);
      const chatRules = await chatSessionRules();
      if (policy?.mode() !== mode) continue;
      const readsOutside =
        policy !== undefined && isFileRead(check) && !readsInside(canonical);
      const kept = (stored: readonly ApprovalRule[]): readonly ApprovalRule[] =>
        stored.filter(
          (rule) =>
            !(asksDespiteAllowRules && rule.behavior === 'allow') &&
            !(readsOutside && namesOnlyATool(rule)),
        );
      const trees =
        policy?.grantsInOwnFolder === true && isGrantInOwnFolder(canonical)
          ? policy.protectedPaths
          : [];
      const evaluation = evaluateDaemonCheck(canonical, {
        tiers: {
          ...tiers,
          project: kept(tiers.project),
          global: kept(tiers.global),
        },
        sessionRules: kept(chatRules),
        ...(policy &&
          mode !== undefined && {
            policy: {
              mode,
              protectedFileWritePaths: protectedFileWritePaths.filter(
                (path) => !trees.includes(path),
              ),
              protectedFileExemptPaths: policy.exemptPaths,
            },
          }),
      });
      const unnamed =
        input.provider !== 'codex' &&
        mode !== 'full-access' &&
        canonical.check.kind === 'file-write' &&
        !isCertainWritePath(canonical.check.path);
      return {
        ...evaluation,
        canonical,
        unreadable: tiers.unreadable,
        ...(evaluation.verdict === 'allow' &&
          unnamed && { verdict: 'prompt' as const }),
      };
    }
  }

  async function decideInOneMode(
    decided: readonly AllowedCheck[],
  ): Promise<readonly DecidedNow[] | undefined> {
    for (let tries = 0; tries < ONE_MODE_TRIES_MAX; tries += 1) {
      const mode = policy?.mode();
      const rules = port.readRules(input.projectId);
      const current = await Promise.all(
        decided.map(({ check }) => decideNow(check, rules)),
      );
      if (policy?.mode() === mode) return current;
    }
    return undefined;
  }

  async function refusedNow(
    decided: readonly AllowedCheck[],
  ): Promise<string | undefined> {
    const current = await decideInOneMode(decided);
    if (!current) return DAEMON_CHAT_TURN_APPROVAL_CHECK_FAILED;
    for (const [index, before] of decided.entries()) {
      const now = current[index];
      if (!now || !isDeepStrictEqual(now.canonical, before.canonical))
        return DAEMON_CHAT_TURN_APPROVAL_TARGET_CHANGED;
      const { verdict, unreadable } = now;
      if (verdict === 'deny-rule') return DAEMON_CHAT_TURN_APPROVAL_RULE_DENIED;
      if (verdict === 'deny-safety') return safetyRefusal(now);
      if (unreadable.some((each) => !before.unreadable.includes(each)))
        return DAEMON_CHAT_TURN_APPROVAL_CHECK_FAILED;
      if (before.by === 'rule' && verdict !== 'allow')
        return DAEMON_CHAT_TURN_APPROVAL_RULE_REMOVED;
    }
    return undefined;
  }

  async function ask(
    turn: DaemonApprovalTurn,
    decided: DecidedCheck,
    display: DaemonChatTurnApprovalDisplay,
    hide: DaemonSecretHiding | undefined,
  ): Promise<DaemonChatTurnApprovalOutcome> {
    const { check } = decided;
    const answeredCheck: AllowedCheck = { ...decided, by: 'person' };
    const outside = asksOutside(turn)
      ? outsideFileOf(decided.canonical)
      : undefined;
    const details = outside
      ? withOutsidePath(display.details, outside)
      : policy
        ? withDisplayPath(decided.canonical, display.details)
        : display.details;
    const description = [
      ...(decided.unreadable.length > 0
        ? [DAEMON_CHAT_TURN_APPROVAL_RULES_UNREAD]
        : []),
      ...(namesOnlyTheTool(check, details)
        ? [DAEMON_CHAT_TURN_APPROVAL_TOOL_ONLY]
        : []),
      ...(display.description !== undefined ? [display.description] : []),
    ].join(' ');
    const card = shownCard(hide, {
      title: display.title,
      ...(description !== '' && { description }),
      details: portableChatTurnApprovalDetails(details),
    });
    if (!card)
      return { decision: 'deny', message: DAEMON_CHAT_TURN_APPROVAL_UNHIDDEN };
    if (
      outside &&
      !isDeepStrictEqual(pathText(card.details), pathText(details))
    )
      return {
        decision: 'deny',
        message: DAEMON_CHAT_TURN_APPROVAL_TARGET_HIDDEN,
      };
    const toolUseId = display.toolUseId;
    const requestKey = display.requestKey ?? toolUseId;
    const controller = new AbortController();
    open.add(controller);
    const opened = withdrawals;
    const onAbort = (): void => controller.abort();
    const signals = [turn.signal, ...(display.signal ? [display.signal] : [])];
    for (const signal of signals) {
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) controller.abort();
    }
    const cut = (): boolean =>
      disposed ||
      withdrawals !== opened ||
      signals.some(({ aborted }) => aborted);
    const entry = {
      check,
      released: false,
      release: (): void => {
        entry.released = true;
        controller.abort();
      },
    };
    if (policy) releasable.add(entry);
    const suggested =
      !outside &&
      leadsToOneFile(decided.canonical.check) &&
      (policy || mayAllowWithoutAsking(check))
        ? display.suggestedTarget
        : undefined;
    const target = portableTarget(
      suggested && (display.cardTarget ?? suggested),
      details,
      input.worktreeId,
    );
    const rule = [target, suggested];
    const offered =
      !hide || isDeepStrictEqual(hide(rule)?.value, rule) ? target : undefined;
    const { promptKey = toolUseId } = display;
    let promptOpen = promptKey !== undefined;
    if (promptKey !== undefined) input.promptOpen?.(promptKey, true);
    const closePrompt = (): void => {
      if (promptOpen && promptKey !== undefined)
        input.promptOpen?.(promptKey, false);
      promptOpen = false;
    };
    try {
      const waitsOnSchedule =
        input.waitsForAnswer === true && (await runsSchedule(turn));
      if (waitsOnSchedule && unansweredRuns.has(turn.turnRunId))
        return SCHEDULE_UNANSWERED;
      const timeoutMs =
        input.waitsForAnswer && !waitsOnSchedule
          ? null
          : remainingMs(requestKey);
      if (timeoutMs !== null && timeoutMs <= 0) return EXPIRED;
      display.onAwaitingUser?.();
      const asked = port.open(
        {
          requestId: newId(),
          sessionKey: chatTurnApprovalOwner({
            kind: 'chatTurn',
            turnRunId: turn.turnRunId,
          }),
          timeoutMs,
          delivery: 'wait',
          presentation: {
            surface: 'chat',
            provider: input.shownProvider ?? input.provider ?? 'claude',
            ...card,
            ...(asksDespiteAllowRules && {
              description: clamp(
                [PAIRED_BROWSER_STARTED_TURN, card.description]
                  .filter(Boolean)
                  .join(' '),
              ),
            }),
            ...(offered !== undefined && { suggestedTarget: offered }),
            ...(toolUseId !== undefined && { toolUseId }),
            ...(display.subagentId !== undefined && {
              subagentId: display.subagentId,
            }),
            projectId: input.projectId,
            worktreeId: input.worktreeId,
            chatId: input.chatId,
          },
        },
        controller.signal,
      );
      const settlement = await asked.catch((error: unknown) => {
        if (entry.released) return null;
        throw error;
      });
      closePrompt();
      if (
        settlement === null ||
        (entry.released &&
          settlement.state !== 'allowed' &&
          settlement.state !== 'denied')
      ) {
        const byMode: AllowedCheck = { ...decided, by: 'rule' };
        const refusal = cut()
          ? DAEMON_CHAT_TURN_APPROVAL_CHECK_FAILED
          : await refusedNow([...allowedFor(requestKey), byMode]);
        if (refusal !== undefined || cut())
          return {
            decision: 'deny',
            message: refusal ?? DAEMON_CHAT_TURN_APPROVAL_CHECK_FAILED,
          };
        keepAllowed(requestKey, byMode);
        return { decision: 'allow' };
      }
      const answered =
        !cut() &&
        (settlement.state === 'allowed' || settlement.state === 'denied')
          ? settlement.decision
          : undefined;
      const kept = answered && (await remember(answered, suggested, offered));
      const refused =
        settlement.state === 'allowed' && kept !== 'failed'
          ? await refusedNow([...allowedFor(requestKey), answeredCheck])
          : undefined;
      if (cut())
        return {
          decision: 'deny',
          message: DAEMON_CHAT_TURN_APPROVAL_CHECK_FAILED,
        };
      switch (settlement.state) {
        case 'allowed':
          if (kept === 'failed')
            return {
              decision: 'deny',
              message: DAEMON_CHAT_TURN_APPROVAL_NOT_SAVED,
            };
          if (refused !== undefined)
            return { decision: 'deny', message: refused };
          keepAllowed(requestKey, answeredCheck);
          return { decision: 'allow' };
        case 'denied':
          return {
            decision: 'deny',
            message: [
              settlement.decision?.message ??
                (settlement.by === 'policy'
                  ? DAEMON_CHAT_TURN_APPROVAL_RULE_DENIED
                  : DAEMON_CHAT_TURN_APPROVAL_DENIED),
              ...(answered && answered.scope !== 'once' && kept !== 'kept'
                ? [DAEMON_CHAT_TURN_APPROVAL_DENY_ONCE]
                : []),
            ].join(' '),
            ...(settlement.decision?.stopTurn === true && { stopTurn: true }),
          };
        case 'expired':
          if (requestKey !== undefined) deadlines.set(requestKey, -Infinity);
          if (!waitsOnSchedule) return EXPIRED;
          unansweredRuns.add(turn.turnRunId);
          return SCHEDULE_UNANSWERED;
        case 'failed':
          return {
            decision: 'deny',
            message:
              projectRunFileRefusal(decided.canonical.check, {
                ...decided.canonical,
                mode: policy?.mode() ?? 'ask',
              }) ?? APPROVAL_UNAVAILABLE_MESSAGE,
            reason: APPROVAL_UNAVAILABLE_REASON,
          };
        default:
          return {
            decision: 'deny',
            message: DAEMON_CHAT_TURN_APPROVAL_CHECK_FAILED,
          };
      }
    } finally {
      closePrompt();
      for (const signal of signals)
        signal.removeEventListener('abort', onAbort);
      open.delete(controller);
      releasable.delete(entry);
    }
  }

  async function noteSafetyDenial(
    turn: DaemonApprovalTurn,
    { mode, safetyReason: reason }: DecidedNow,
    check: ApprovalCheck,
    { toolUseId, subagentId }: DaemonChatTurnApprovalDisplay,
  ): Promise<void> {
    const { messageId } = turn;
    if (
      !port.saveSafetyNotice ||
      messageId === undefined ||
      !reason ||
      mode === 'full-access' ||
      check.kind !== 'command'
    )
      return;
    const id = safetyNoticeId({
      ...chat,
      turn: messageId,
      toolUseId: toolUseId ?? newId(),
      ...(subagentId !== undefined && { subagentId }),
    });
    const hide = await hidingNow(turn);
    const hidden = hide ? hide(check.command)?.value : check.command;
    const timestamp = (input.now?.() ?? new Date()).getTime();
    await port
      .saveSafetyNotice(chat, {
        id,
        role: 'system',
        timestamp,
        blocks: [
          {
            type: 'approval_safety_denied_info',
            receiptId: id,
            timestamp,
            reason,
            command:
              typeof hidden === 'string'
                ? stableNoticeCommand(hidden)
                : SAFETY_NOTICE_COMMAND_NOT_SHOWN,
            mode,
            turnUserMessageId: messageId,
            ...(toolUseId !== undefined && { toolUseId }),
            ...(subagentId !== undefined && { subagentId }),
          },
        ],
      })
      .catch(() => undefined);
  }

  const asksOutside = (turn: DaemonApprovalTurn): boolean =>
    policy !== undefined &&
    input.provider !== 'codex' &&
    turn.messageId !== undefined &&
    port.startedByPerson !== undefined;

  async function outsideAnswerIn(
    turn: DaemonApprovalTurn,
    { verdict, canonical }: DecidedNow,
  ): Promise<OutsideAnswer> {
    if (
      verdict !== 'prompt' ||
      !asksOutside(turn) ||
      turn.messageId === undefined ||
      !outsideFileOf(canonical)
    )
      return 'never';
    const { projectId: workspaceId, worktreeId, chatId } = chat;
    const started = await port
      .startedByPerson?.({ workspaceId, worktreeId, chatId }, turn.messageId)
      .catch(() => false);
    return started ? 'person' : 'nobody';
  }

  function denialOf(
    now: DecidedNow,
    check: ApprovalCheck,
    display: DaemonChatTurnApprovalDisplay,
    outside: OutsideAnswer = 'never',
  ): DaemonChatTurnApprovalOutcome | undefined {
    const { verdict, canonical } = now;
    if (verdict === 'allow') return undefined;
    if (verdict === 'deny-rule')
      return {
        decision: 'deny',
        message: DAEMON_CHAT_TURN_APPROVAL_RULE_DENIED,
      };
    if (verdict === 'deny-safety')
      return { decision: 'deny', message: safetyRefusal(now) };
    if (display.targetHidden === true)
      return {
        decision: 'deny',
        message: DAEMON_CHAT_TURN_APPROVAL_TARGET_HIDDEN,
      };
    if (lacksTarget(check))
      return {
        decision: 'deny',
        message:
          check.kind === 'tool' && check.toolName === 'MultiEdit'
            ? DAEMON_CHAT_TURN_APPROVAL_MULTI_EDIT
            : DAEMON_CHAT_TURN_APPROVAL_NO_TARGET,
      };
    if (outside !== 'never') {
      if (now.asksWhateverIsAllowed)
        return {
          decision: 'deny',
          message: DAEMON_CHAT_TURN_APPROVAL_PROTECTED,
        };
      return outside === 'person'
        ? undefined
        : {
            decision: 'deny',
            message: DAEMON_CHAT_TURN_APPROVAL_OUTSIDE_UNATTENDED,
          };
    }
    const shown = policy
      ? cardShowsTarget(
          canonical,
          withDisplayPath(canonical, display.details),
          isCertainPath,
        )
      : cardShowsTarget(canonical, display.details);
    return shown
      ? undefined
      : {
          decision: 'deny',
          message: DAEMON_CHAT_TURN_APPROVAL_TARGET_HIDDEN,
        };
  }

  async function decide(
    turn: DaemonApprovalTurn,
    check: ApprovalCheck,
    display: DaemonChatTurnApprovalDisplay,
    started: number,
    askPerson: (
      decided: DecidedCheck,
    ) => Promise<DaemonChatTurnApprovalOutcome>,
  ): Promise<DaemonChatTurnApprovalOutcome> {
    const now = await decideNow(check);
    const { verdict, canonical, unreadable } = now;
    const outside = await outsideAnswerIn(turn, now);
    if (
      withdrawals !== started ||
      turn.signal.aborted ||
      display.signal?.aborted
    )
      return {
        decision: 'deny',
        message: DAEMON_CHAT_TURN_APPROVAL_CHECK_FAILED,
      };
    const decided = { check, canonical, unreadable };
    if (verdict === 'allow') {
      const requestKey = display.requestKey ?? display.toolUseId;
      const byRule: AllowedCheck = { ...decided, by: 'rule' };
      const earlier = allowedFor(requestKey);
      const refusal =
        earlier.length > 0 ? await refusedNow([...earlier, byRule]) : undefined;
      if (
        refusal !== undefined ||
        withdrawals !== started ||
        turn.signal.aborted ||
        display.signal?.aborted
      )
        return {
          decision: 'deny',
          message: refusal ?? DAEMON_CHAT_TURN_APPROVAL_CHECK_FAILED,
        };
      keepAllowed(requestKey, byRule);
      return { decision: 'allow' };
    }
    if (verdict === 'deny-safety')
      await noteSafetyDenial(turn, now, check, display);
    return denialOf(now, check, display, outside) ?? askPerson(decided);
  }

  return {
    async check(check, display) {
      if (input.selfAnswered?.(check) === true) return { decision: 'allow' };
      const turn = currentTurn();
      if (!turn || disposed || display.signal?.aborted === true)
        return {
          decision: 'deny',
          message: DAEMON_CHAT_TURN_APPROVAL_CHECK_FAILED,
        };
      const started = withdrawals;
      try {
        return await decide(turn, check, display, started, (first) => {
          if (!policy && !port.settingsValues)
            return ask(turn, first, display, input.hide);
          const askAgain = async (): Promise<DaemonChatTurnApprovalOutcome> => {
            const hide = await hidingNow(turn);
            return decide(turn, check, display, started, (decided) =>
              ask(turn, decided, display, hide),
            );
          };
          if (!policy) return askAgain();
          return whenItsTurnComes(turn, display, askAgain);
        });
      } catch {
        return {
          decision: 'deny',
          message: DAEMON_CHAT_TURN_APPROVAL_CHECK_FAILED,
        };
      }
    },
    async deniedUnasked(check, display) {
      const turn = currentTurn();
      const failed: DaemonChatTurnApprovalOutcome = {
        decision: 'deny',
        message: DAEMON_CHAT_TURN_APPROVAL_CHECK_FAILED,
      };
      if (!turn || disposed || display.signal?.aborted === true) return failed;
      try {
        const now = await decideNow(check);
        if (now.verdict === 'deny-safety')
          await noteSafetyDenial(turn, now, check, display);
        return denialOf(now, check, display);
      } catch {
        return failed;
      }
    },
    allowsUnasked: async (check) => {
      if (!currentTurn() || disposed) return false;
      const started = withdrawals;
      const allowed = await decideNow(check).then(
        ({ verdict }) => verdict === 'allow',
        () => false,
      );
      return allowed && started === withdrawals && !disposed;
    },
    evaluate: async (check) => {
      if (!currentTurn() || disposed) return 'deny';
      try {
        const { verdict } = await decideNow(check);
        return verdict === 'allow' || verdict === 'prompt' ? verdict : 'deny';
      } catch {
        return 'deny';
      }
    },
    setMode: () => undefined,
    reevaluatePendingApprovals: async (): Promise<void> => {
      for (const entry of [...releasable]) {
        const now = await decideNow(entry.check).catch(() => undefined);
        if (now?.verdict === 'allow' && releasable.has(entry)) entry.release();
      }
    },
    invalidatePending: withdrawAll,
    fileWriteNarrowingInFlight: () => false,
    dispose: () => {
      disposed = true;
      withdrawAll();
    },
  };
}
